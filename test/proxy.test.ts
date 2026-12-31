import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { ActiveRequestRegistry, maskedKeyLabel } from "../src/active-requests.js";
import { buildApp } from "../src/app.js";
import { resetAudit } from "../src/audit.js";
import { createAnthropicStreamTransform } from "../src/anthropic.js";
import { DEFAULT_SETTINGS, POLLINATIONS_STEALTH_MODEL, POLLINATIONS_STEALTH_PROVIDER } from "../src/constants.js";
import { clearConversations, flushConversationWrites, getConversation as getConversationFromModule, listConversations, recordConversation } from "../src/conversations.js";
import { ErrorLog } from "../src/error-log.js";
import { exportTempRoot, HuggingFaceExporter } from "../src/hf-export.js";
import { HubClient } from "../src/hfnode.js";
import { KeyConcurrencyError, KeyLeaseManager } from "../src/key-pool.js";
import { KeyUsageTracker, resolveKeyLimits } from "../src/key-usage.js";
import { loadPlugins, PluginRegistry } from "../src/plugins.js";
import { createResponsesStreamTransform } from "../src/responses.js";
import { isKeyAuthFailure, providerBaseUrl } from "../src/providers.js";
import { DEFAULT_PROMPT_REWRITES, DEFAULT_PROMPT_REWRITE_TEXT, PROMPT_REWRITE_SENTENCE } from "../src/prompt-rewrites.js";
import { SettingsStore, validateSettings } from "../src/settings.js";
import type { Settings } from "../src/types.js";
import { loadTlsOptions } from "../src/tls.js";

let temporaryDirectory = "";
before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "relay-proxy-test-"));
  process.env.AI_PROXY_ERROR_LOG = join(temporaryDirectory, "errors.log");
  process.env.AI_PROXY_CONVERSATIONS_FILE = join(temporaryDirectory, "conversations.jsonl");
  process.env.AI_PROXY_KEY_USAGE = join(temporaryDirectory, "key-usage.json");
  // Keep Hugging Face token discovery away from the developer's real token files.
  delete process.env.HF_TOKEN;
  delete process.env.HF_TOKEN_PATH;
  delete process.env.HF_ENDPOINT;
  process.env.HF_HOME = join(temporaryDirectory, "hf-home");
});
after(async () => {
  await flushConversationWrites();
  await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function configuration(): Settings {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.server.proxyApiKey = "test-proxy-key";
  settings.providers.unorouter.enabled = true;
  settings.providers.unorouter.apiKey = "unorouter-secret";
  settings.providers.pollinations.enabled = true;
  settings.providers.pollinations.apiKey = "pollinations-secret";
  settings.models.demo = [
    { provider: "unorouter", model: "upstream-one", enabled: true },
    { provider: "pollinations", model: "upstream-two", enabled: true }
  ];
  return settings;
}

function storeFor(settings = configuration()): SettingsStore {
  return new SettingsStore(settings, join(temporaryDirectory, `${crypto.randomUUID()}.json`));
}

const authorization = { authorization: "Bearer test-proxy-key" };

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition was not met in time");
}

function chatBody(stream = false) {
  return {
    model: "demo",
    messages: [{ role: "user", content: "Hello" }],
    stream
  };
}

test("custom providers can be added with masked key pools and used in routes", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false });
  const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1,
    providers: { "custom-ai": { enabled: true, baseUrl: "https://example.com/v1", authHeader: "Bearer", apiKeyChanges: { add: ["custom-private-key"] } } },
    models: { custom: [{ provider: "custom-ai", model: "upstream-custom", enabled: true }] }
  } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().providers["custom-ai"].apiKeyCount, 1);
  assert.equal(response.body.includes("custom-private-key"), false);
  assert.equal(store.get().providers["custom-ai"].apiKey, "custom-private-key");
  const invalid = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    providers: { "bad-provider": { enabled: true, baseUrl: "not-a-url", authHeader: "Bearer" } }
  } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(Object.hasOwn(store.get().providers, "bad-provider"), false);
  await app.close();
});

test("public model aliases are listed and translated to upstream IDs", async () => {
  const settings = configuration();
  settings.models = { "gemini-3.2": [{ provider: "unorouter", model: "gemini-3.2-2-2-2-2", enabled: true }] };
  let sentModel = "";
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    sentModel = JSON.parse(String(init?.body)).model;
    return new Response("{}", { headers: { "content-type": "application/json" } });
  } });
  const listed = await app.inject({ method: "GET", url: "/v1/models", headers: authorization });
  assert.deepEqual(listed.json().data.map((model: { id: string }) => model.id), ["gemini-3.2"]);
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), model: "gemini-3.2" } });
  assert.equal(response.statusCode, 200);
  assert.equal(sentModel, "gemini-3.2-2-2-2-2");
  await app.close();
});

test("HTTPS is optional and incomplete or unreadable TLS configuration fails closed", async () => {
  assert.equal(await loadTlsOptions({}, join(temporaryDirectory, "no-tls.json")), undefined);
  await assert.rejects(loadTlsOptions({ AI_PROXY_TLS_CERT: "certificate.pem" }), /both AI_PROXY_TLS_CERT/);
  await assert.rejects(loadTlsOptions({ AI_PROXY_TLS_CERT: "missing-certificate.pem", AI_PROXY_TLS_KEY: "missing-key.pem" }), /Unable to read/);
});

test("Anthropic providers translate OpenAI requests and responses both ways", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  let captured: { url: string; headers: Headers; body: Record<string, any> } | undefined;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input, init) => {
    captured = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    return new Response(JSON.stringify({
      id: "msg_123", type: "message", role: "assistant", model: "claude-test",
      content: [{ type: "text", text: "Hello from Claude" }],
      stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 4 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude",
    messages: [{ role: "system", content: "Be concise" }, { role: "user", content: "Hello" }],
    max_tokens: 100
  } });
  assert.equal(response.statusCode, 200);
  assert.equal(captured?.url, "https://api.anthropic.com/v1/messages");
  assert.equal(captured?.headers.get("x-api-key"), "anthropic-secret");
  assert.equal(captured?.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(captured?.headers.get("authorization"), null);
  assert.equal(captured?.body.system, "Be concise");
  assert.deepEqual(captured?.body.messages, [{ role: "user", content: [{ type: "text", text: "Hello" }] }]);
  assert.equal(captured?.body.max_tokens, 100);
  const translated = response.json();
  assert.equal(translated.object, "chat.completion");
  assert.equal(translated.choices[0].message.content, "Hello from Claude");
  assert.equal(translated.choices[0].finish_reason, "stop");
  assert.deepEqual(translated.usage, { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
  await app.close();
});

test("Anthropic SSE streams are translated into OpenAI chunks", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi there" } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }]
  ].map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => new Response(events, {
    status: 200, headers: { "content-type": "text/event-stream" }
  }) });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Hi" }], stream: true
  } });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] || "", /text\/event-stream/);
  assert.match(response.body, /"content":"Hi there"/);
  assert.match(response.body, /"finish_reason":"stop"/);
  assert.match(response.body, /data: \[DONE\]/);
  await app.close();
});

test("Anthropic providers are excluded from incompatible endpoints", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => { calls += 1; return new Response("{}"); } });
  for (const endpoint of ["responses", "embeddings"]) {
    const response = await app.inject({ method: "POST", url: `/v1/${endpoint}`, headers: authorization, payload: { ...chatBody(), model: "claude" } });
    assert.equal(response.statusCode, 503);
  }
  assert.equal(calls, 0);
  await app.close();
});

test("Responses providers can accept translated Chat Completions requests", async () => {
  const settings = configuration();
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  const captured: { url: string; body: Record<string, any> }[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input, init) => {
    captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      id: "resp_1", object: "response", created_at: 123, status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Translated hello" }] }],
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "demo",
    messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hi" }],
    max_tokens: 50
  } });
  assert.equal(response.statusCode, 200);
  assert.match(captured[0].url, /\/v1\/responses$/);
  assert.equal(captured[0].body.instructions, "Be brief");
  assert.deepEqual(captured[0].body.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }]);
  assert.equal(captured[0].body.max_output_tokens, 50);
  const translated = response.json();
  assert.equal(translated.object, "chat.completion");
  assert.equal(translated.choices[0].message.content, "Translated hello");
  assert.equal(translated.choices[0].finish_reason, "stop");
  assert.equal(translated.usage.total_tokens, 7);
  await app.close();
});

test("Responses SSE streams are translated into OpenAI chat chunks", async () => {
  const settings = configuration();
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  const events = [
    { type: "response.created", response: {} },
    { type: "response.output_text.delta", delta: "Streamed hello" },
    { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => new Response(events, {
    status: 200, headers: { "content-type": "text/event-stream" }
  }) });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(true) } });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /"content":"Streamed hello"/);
  assert.match(response.body, /"finish_reason":"stop"/);
  assert.match(response.body, /data: \[DONE\]/);
  await app.close();
});

test("admin settings require authentication and never expose keys", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const rejected = await app.inject({ method: "GET", url: "/admin/settings" });
  assert.equal(rejected.statusCode, 401);

  const response = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.includes("unorouter-secret"), false);
  assert.equal(response.body.includes("pollinations-secret"), false);
  assert.equal(response.body.includes("test-proxy-key"), false);
  assert.equal(response.json().providers.unorouter.hasApiKey, true);
  await app.close();
});

test("chat requests fail over in route order and translate model names", async () => {
  const calls: Array<{ url: string; body: { model: string } }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(input), body });
    if (calls.length === 1) return new Response(JSON.stringify({ error: { message: "Slow down" } }), { status: 429 });
    return new Response(JSON.stringify({ id: "chat-1", object: "chat.completion", choices: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const app = await buildApp(storeFor(), { logger: false, fetchImpl });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.body.model), ["upstream-one", "upstream-two"]);
  assert.match(calls[0].url, /api\.unorouter\.com\/v1\/chat\/completions$/);
  assert.match(calls[1].url, /gen\.pollinations\.ai\/v1\/chat\/completions$/);
  assert.equal(response.headers["x-ai-proxy-provider"], "pollinations");
  await app.close();
});

test("transient upstream failures retry up to three times", async () => {
  for (const status of [408, 429, 503]) {
    const settings = configuration();
    settings.models.demo = [settings.models.demo[0]];
    let calls = 0;
    const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
      calls += 1;
      return new Response("{}", { status: calls < 3 ? status : 200 });
    } });
    try {
      const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
      assert.equal(response.statusCode, 200);
      assert.equal(calls, 3);
    } finally { await app.close(); }
  }
});

test("provider timeouts retry and can recover", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.server.timeoutMs = 1000;
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    calls += 1;
    if (calls > 1) return new Response("{}", { status: 200 });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  } });
  try {
    const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 200);
    assert.equal(calls, 2);
  } finally { await app.close(); }
});

test("network retries stop after three attempts", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    throw new Error("Connection reset");
  } });
  try {
    const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 502);
    assert.equal(calls, 3);
    assert.equal(response.json().error.attempts.length, 3);
  } finally { await app.close(); }
});

test("rejected credentials are not retried in later rounds", async () => {
  const calls: string[] = [];
  const app = await buildApp(storeFor(), { logger: false, fetchImpl: async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response("{}", { status: url.includes("unorouter") ? 401 : 503 });
  } });
  try {
    const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 502);
    assert.equal(calls.filter(url => url.includes("unorouter")).length, 1);
    assert.equal(calls.filter(url => url.includes("pollinations")).length, 3);
  } finally { await app.close(); }
});

test("invalid requests do not fan out to fallback providers", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "Bad messages" } }), { status: 400 });
  };
  const app = await buildApp(storeFor(), { logger: false, fetchImpl });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 400);
  assert.equal(calls, 1);
  await app.close();
});

test("successful SSE responses are streamed with provider metadata", async () => {
  const fetchImpl: typeof fetch = async () => new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {\"choices\":[]}\n\n"));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
  const app = await buildApp(storeFor(), { logger: false, fetchImpl });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody(true) });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] || "", /text\/event-stream/);
  assert.match(response.body, /\[DONE\]/);
  assert.equal(response.headers["x-accel-buffering"], "no");
  await app.close();
});

test("streaming requests ask upstream for an uncompressed event stream", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let upstreamHeaders: Headers | undefined;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    upstreamHeaders = new Headers(init?.headers);
    return new Response("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", {
      status: 200, headers: { "content-type": "text/event-stream" }
    });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody(true) });
  assert.equal(response.statusCode, 200);
  assert.equal(upstreamHeaders?.get("accept"), "text/event-stream");
  assert.equal(upstreamHeaders?.get("accept-encoding"), "identity");
  await app.close();
});

test("stream translators emit each reasoning and text delta before the stream ends", () => {
  const anthropic = createAnthropicStreamTransform("demo");
  const anthropicChunks: string[] = [];
  anthropic.on("data", (chunk) => anthropicChunks.push(String(chunk)));
  anthropic.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n');
  assert.match(anthropicChunks.join(""), /"reasoning_content":"hmm"/);
  anthropic.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}\n\n');
  assert.match(anthropicChunks.join(""), /"content":"answer"/);
  assert.equal(anthropicChunks.join("").includes("[DONE]"), false);
  anthropic.destroy();

  const responses = createResponsesStreamTransform("demo");
  const responsesChunks: string[] = [];
  responses.on("data", (chunk) => responsesChunks.push(String(chunk)));
  responses.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"part"}\n\n');
  assert.match(responsesChunks.join(""), /"content":"part"/);
  assert.equal(responsesChunks.join("").includes("[DONE]"), false);
  responses.destroy();
});

test("the Pollinations stealth provider rejects every other upstream model", () => {
  const settings = configuration();
  settings.models.invalid = [{ provider: POLLINATIONS_STEALTH_PROVIDER, model: "some-other-model", enabled: true }];
  assert.throws(() => validateSettings(settings), /only allows/);
  settings.models.invalid[0].model = POLLINATIONS_STEALTH_MODEL;
  assert.doesNotThrow(() => validateSettings(settings));
});

test("settings updates persist and are used without restarting the app", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response("{}", { status: 200 }) });
  const updated = await app.inject({
    method: "PUT",
    url: "/admin/settings",
    headers: authorization,
    payload: {
      revision: 1,
      models: {
        demo: [{ provider: "pollinations", model: "live-reload-model", enabled: true }]
      }
    }
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(store.get().models.demo[0].model, "live-reload-model");
  assert.equal(updated.json().revision, 2);
  const stale = await app.inject({
    method: "PUT",
    url: "/admin/settings",
    headers: authorization,
    payload: { revision: 1, models: {} }
  });
  assert.equal(stale.statusCode, 409);
  await app.close();
});

test("provider tests use models endpoints and return discovered model names", async () => {
  let requestedUrl = "";
  const fetchImpl: typeof fetch = async input => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), { status: 200 });
  };
  const app = await buildApp(storeFor(), { logger: false, fetchImpl });
  const response = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: {} });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true);
  assert.deepEqual(response.json().models, ["model-a", "model-b"]);
  assert.match(requestedUrl, /\/v1\/models$/);
  await app.close();
});

test("Cloudflare URLs are generated from the account ID", () => {
  const settings = configuration();
  settings.providers.cloudflare.accountId = "account-123";
  assert.equal(
    providerBaseUrl("cloudflare", settings.providers.cloudflare),
    "https://api.cloudflare.com/client/v4/accounts/account-123/ai/v1"
  );
});

test("key pools fail over before moving to the next provider", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKeys = [settings.providers.unorouter.apiKey, "second-key"];
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    calls.push(new Headers(init?.headers).get("authorization") || "");
    return new Response("{}", { status: calls.length < 3 ? 401 : 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 3);
  // Both keys of the first provider are tried before the next provider.
  assert.deepEqual([...calls.slice(0, 2)].sort(), ["Bearer second-key", "Bearer unorouter-secret"]);
  assert.equal(calls[2], "Bearer pollinations-secret");
  await app.close();
});

test("a later key can succeed without contacting another provider", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKeys = [settings.providers.unorouter.apiKey, "second-key"];
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input) => {
    calls.push(String(input));
    if (calls.length === 1) throw new Error("Network failure");
    return new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls.every(url => url.includes("unorouter")), true);
  await app.close();
});

test("any upstream error moves to another key", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKeys = [settings.providers.unorouter.apiKey, "second-key"];
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    calls.push(new Headers(init?.headers).get("authorization") || "");
    return new Response(JSON.stringify({ error: { message: "Bad request" } }), { status: calls.length === 1 ? 400 : 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.deepEqual([...calls].sort(), ["Bearer second-key", "Bearer unorouter-secret"]);
  await app.close();
});

test("an auth failure disables the key and fails over inside the same request", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "bad-key";
  settings.providers.unorouter.apiKeys = ["bad-key", "good-key"];
  const path = join(temporaryDirectory, `${crypto.randomUUID()}.json`);
  const store = new SettingsStore(settings, path);
  const calls: string[] = [];
  const app = await buildApp(store, { logger: false, fetchImpl: async (_input, init) => {
    const key = new Headers(init?.headers).get("authorization") || "";
    calls.push(key);
    return key === "Bearer bad-key"
      ? new Response(JSON.stringify({ error: { message: "API key expired" } }), { status: 401 })
      : new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls, ["Bearer bad-key", "Bearer good-key"]);
  assert.deepEqual(store.get().providers.unorouter.disabledKeys?.map((entry) => entry.key), ["bad-key"]);
  const states = store.getPublic().providers.unorouter.keyStates;
  assert.equal(states[0].disabled, true);
  assert.equal(states[0].source, "auto");
  assert.match(states[0].reason || "", /expired/);
  assert.ok(states[0].disabledAt);
  assert.equal(states[1].disabled, false);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.providers.unorouter.disabledKeys.map((entry: { key: string }) => entry.key), ["bad-key"]);

  const retry = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(calls, ["Bearer bad-key", "Bearer good-key", "Bearer good-key"]);
  await app.close();
});

test("manual key disable and enable changes the usable pool", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "key-one";
  settings.providers.unorouter.apiKeys = ["key-one", "key-two"];
  const store = storeFor(settings);
  const calls: string[] = [];
  const app = await buildApp(store, { logger: false, fetchImpl: async (_input, init) => {
    calls.push(new Headers(init?.headers).get("authorization") || "");
    return new Response("{}", { status: 200 });
  } });
  const disabled = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1, providers: { unorouter: { keyStatusChanges: { 0: true } } }
  } });
  assert.equal(disabled.statusCode, 200);
  const state = disabled.json().providers.unorouter.keyStates[0];
  assert.equal(state.disabled, true);
  assert.equal(state.source, "manual");
  assert.ok(state.reason);
  assert.equal(disabled.body.includes("key-one"), false);
  assert.equal(store.get().providers.unorouter.disabledKeys?.[0].source, "manual");

  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls, ["Bearer key-two"]);

  const enabled = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: disabled.json().revision, providers: { unorouter: { keyStatusChanges: { 0: false } } }
  } });
  assert.equal(enabled.statusCode, 200);
  assert.equal(enabled.json().providers.unorouter.keyStates[0].disabled, false);
  assert.equal(store.get().providers.unorouter.disabledKeys, undefined);
  await app.close();
});

test("a successful provider test re-enables its key, and key failure messages are classified", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKey = "dead-key";
  settings.providers.unorouter.apiKeys = ["dead-key"];
  settings.providers.unorouter.disabledKeys = [
    { key: "dead-key", reason: "Was expired.", disabledAt: new Date().toISOString(), source: "auto" }
  ];
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "upstream-one" }] })) });
  const testResponse = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: {} });
  assert.equal(testResponse.json().ok, true);
  assert.equal(store.get().providers.unorouter.disabledKeys, undefined);
  assert.equal(isKeyAuthFailure(400, "API key expired"), true);
  assert.equal(isKeyAuthFailure(400, "unknown model"), false);
  assert.equal(isKeyAuthFailure(401, "anything"), true);
  await app.close();
});

test("conversation logging off keeps the chat log empty and skips the answer cache", async () => {
  const previous = process.env.AI_PROXY_CONVERSATIONS_FILE;
  const file = join(temporaryDirectory, `${crypto.randomUUID()}-no-log.jsonl`);
  process.env.AI_PROXY_CONVERSATIONS_FILE = file;
  try {
    const settings = configuration();
    settings.models.demo = [settings.models.demo[0]];
    settings.server.logConversations = false;
    settings.server.answerCacheTtlSec = 60;
    let calls = 0;
    const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "private-answer" } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    } });
    await clearConversations();
    const before = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
    const beforeRpm = before.json().usage.models.demo.rpm as number;
    const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(first.headers["x-ai-proxy-cache"], undefined);
    assert.equal(second.headers["x-ai-proxy-cache"], undefined);
    assert.equal(calls, 2, "no answer may be stored for a later replay");
    assert.equal(await readFile(file, "utf8"), "", "nothing is appended to the chat log");
    const listed = await app.inject({ method: "GET", url: "/admin/conversations", headers: authorization });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().total, 0);
    assert.equal(listed.json().count, 0);
    const snapshot = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
    assert.equal(snapshot.json().usage.models.demo.rpm, beforeRpm + 2, "stats still count both requests");
    await app.close();
  } finally {
    if (previous === undefined) delete process.env.AI_PROXY_CONVERSATIONS_FILE;
    else process.env.AI_PROXY_CONVERSATIONS_FILE = previous;
  }
});

test("conversation logging on still saves a chat", async () => {
  const previous = process.env.AI_PROXY_CONVERSATIONS_FILE;
  const file = join(temporaryDirectory, `${crypto.randomUUID()}-log.jsonl`);
  process.env.AI_PROXY_CONVERSATIONS_FILE = file;
  try {
    const settings = configuration();
    settings.models.demo = [settings.models.demo[0]];
    const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "saved-answer" } }] }), { status: 200, headers: { "content-type": "application/json" } }) });
    await clearConversations();
    const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 200);
    await waitFor(async () => {
      const listed = await app.inject({ method: "GET", url: "/admin/conversations", headers: authorization });
      return listed.json().total === 1;
    });
    const listed = await app.inject({ method: "GET", url: "/admin/conversations", headers: authorization });
    assert.equal(listed.json().conversations[0].model, "demo");
    assert.match(await readFile(file, "utf8"), /Hello/);
    await app.close();
  } finally {
    if (previous === undefined) delete process.env.AI_PROXY_CONVERSATIONS_FILE;
    else process.env.AI_PROXY_CONVERSATIONS_FILE = previous;
  }
});

test("the logConversations setting parses, defaults to on, and persists", async () => {
  const off = structuredClone(DEFAULT_SETTINGS);
  off.server.logConversations = false;
  assert.equal(validateSettings(off).server.logConversations, false);
  const on = structuredClone(DEFAULT_SETTINGS);
  on.server.logConversations = true;
  assert.equal(validateSettings(on).server.logConversations, undefined);
  const store = storeFor();
  const saved = await store.update({ server: { logConversations: false } });
  assert.equal(store.get().server.logConversations, false);
  assert.equal(saved.server.logConversations, false);
  await assert.rejects(() => store.update({ server: { logConversations: "no" as unknown as boolean } }), /server\.logConversations/);
  await store.update({ server: { logConversations: true } });
  assert.equal(store.get().server.logConversations, undefined);
});

test("key usage counts and persists across a restart", async () => {
  const path = join(temporaryDirectory, `${crypto.randomUUID()}-usage.json`);
  const first = new KeyUsageTracker(path);
  await first.load();
  first.recordRequest("unorouter", "secret-key", "demo");
  first.recordRequest("unorouter", "secret-key", "demo");
  first.recordTokens("unorouter", "secret-key", "demo", 120);
  assert.deepEqual(first.keyUsage("unorouter", "secret-key"), { rpm: 2, rpd: 2, tpd: 120 });
  assert.deepEqual(first.modelUsage("demo"), { rpm: 2, rpd: 2, tpd: 120 });
  await first.flush();
  const saved = await readFile(path, "utf8");
  assert.equal(saved.includes("secret-key"), false);
  const second = new KeyUsageTracker(path);
  await second.load();
  assert.deepEqual(second.keyUsage("unorouter", "secret-key"), { rpm: 2, rpd: 2, tpd: 120 });
  assert.deepEqual(second.modelUsage("demo"), { rpm: 2, rpd: 2, tpd: 120 });
});

test("key limits inherit from provider and route, and own values win", () => {
  assert.deepEqual(
    resolveKeyLimits({ rpm: 10, rpd: 100 }, { rpm: 3, tpd: 500 }, { tpd: 50 }),
    { rpm: 3, rpd: 100, tpd: 50 }
  );
});

test("limits can be set per provider, route and key through the admin API", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "key-a";
  settings.providers.unorouter.apiKeys = ["key-a", "key-b"];
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false });
  const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1,
    providers: { unorouter: { limits: { rpm: 10 }, keyLimitChanges: { 0: { rpd: 5 } } } },
    models: { demo: [{ provider: "unorouter", model: "upstream-one", enabled: true, limits: { tpd: 100 } }] }
  } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(store.get().providers.unorouter.limits, { rpm: 10 });
  assert.deepEqual(store.get().providers.unorouter.keyLimits, { "key-a": { rpd: 5 } });
  assert.deepEqual(store.get().models.demo[0].limits, { tpd: 100 });
  assert.deepEqual(response.json().providers.unorouter.keyStates[0].limits, { rpd: 5 });
  assert.ok(response.json().providers.unorouter.keyStates[0].usage);
  await app.close();
});

test("a key at its limit is skipped and the same request fails over", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "fast-key";
  settings.providers.unorouter.apiKeys = ["fast-key", "slow-key"];
  settings.providers.unorouter.keyLimits = { "fast-key": { rpm: 1 } };
  const usage = new KeyUsageTracker(join(temporaryDirectory, `${crypto.randomUUID()}-usage.json`));
  await usage.load();
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, keyUsage: usage, fetchImpl: async (_input, init) => {
    calls.push(new Headers(init?.headers).get("authorization") || "");
    return new Response("{}", { status: 200 });
  } });
  const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(calls, ["Bearer fast-key"]);
  const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(calls, ["Bearer fast-key", "Bearer slow-key"]);
  const settingsResponse = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
  assert.equal(settingsResponse.json().providers.unorouter.keyStates[0].usage.rpd, 1);
  assert.equal(settingsResponse.json().usage.providers.unorouter.rpd, 2);
  assert.equal(settingsResponse.json().usage.models.demo.rpd, 2);
  await app.close();
});

test("all keys at a limit return 429 without an upstream call", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.limits = { rpm: 1 };
  const usage = new KeyUsageTracker(join(temporaryDirectory, `${crypto.randomUUID()}-usage.json`));
  await usage.load();
  usage.recordRequest("unorouter", "only-key", "demo");
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, keyUsage: usage, fetchImpl: async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 429);
  assert.equal(response.json().error.code, "key_limits_reached");
  assert.equal(calls, 0);
  await app.close();
});

test("per-key concurrent limits save, validate, and clear with 0", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKey = "key-a";
  settings.providers.unorouter.apiKeys = ["key-a", "key-b"];
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false });
  const saved = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1,
    providers: { unorouter: { keyLimitChanges: { 0: { concurrent: 2, rpm: 5 } } } }
  } });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(store.get().providers.unorouter.keyLimits, { "key-a": { rpm: 5, concurrent: 2 } });
  assert.deepEqual(saved.json().providers.unorouter.keyStates[0].limits, { rpm: 5, concurrent: 2 });
  await store.update({ providers: { unorouter: { keyLimitChanges: { 0: { concurrent: 0 } } } } });
  assert.equal(store.get().providers.unorouter.keyLimits, undefined, "0 stores no concurrent limit");
  const zero = configuration();
  zero.providers.unorouter.keyLimits = { "unorouter-secret": { concurrent: 0 } };
  assert.equal(validateSettings(zero).providers.unorouter.keyLimits, undefined);
  await assert.rejects(
    store.update({ providers: { unorouter: { keyLimitChanges: { 0: { concurrent: -1 } } } } }),
    /concurrent/
  );
  await assert.rejects(
    store.update({ providers: { unorouter: { keyLimitChanges: { 0: { concurrent: 1.5 } } } } }),
    /concurrent/
  );
  await app.close();
});

test("key leasing skips a key at its concurrent limit and rejects when every slot is used", async () => {
  const leases = new KeyLeaseManager();
  const entries = [
    { key: "key-a", index: 0, concurrentLimit: 1 },
    { key: "key-b", index: 1, concurrentLimit: 1 }
  ];
  const first = await leases.acquire("provider", entries);
  assert.equal(first.key, "key-a");
  const second = await leases.acquire("provider", entries);
  assert.equal(second.key, "key-b", "the key at its cap is skipped");
  await assert.rejects(leases.acquire("provider", entries), KeyConcurrencyError);
  assert.equal(leases.active("provider"), 2);
  first.release();
  const third = await leases.acquire("provider", entries);
  assert.equal(third.key, "key-a", "a released slot can be leased again");
  second.release();
  third.release();
  assert.equal(leases.active("provider"), 0);
});

test("waiting for capacity wakes on release and times out when nothing frees", async () => {
  const leases = new KeyLeaseManager();
  const entries = [{ key: "key-a", index: 0, concurrentLimit: 1 }];
  const first = await leases.acquire("provider", entries);
  let woken = false;
  const waiting = leases.waitForCapacity([{ provider: "provider", entries }], { timeoutMs: 1_000 }).then((result) => {
    woken = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(woken, false, "the wait does not resolve while the slot is full");
  first.release();
  assert.equal(await waiting, "capacity");
  const second = await leases.acquire("provider", entries);
  const timeout = await leases.waitForCapacity([{ provider: "provider", entries }], { timeoutMs: 20 });
  assert.equal(timeout, "timeout");
  second.release();
});

test("a request waits for a free concurrent slot and then succeeds", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let calls = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const firstPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => calls === 1);
  let secondSettled = false;
  const secondPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() })
    .finally(() => { secondSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(secondSettled, false, "the request waits instead of failing right away");
  assert.equal(calls, 1, "the waiting request does not reach the upstream while the slot is full");
  openGate?.();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200, "the waiting request gets the freed slot");
  assert.equal(calls, 2);
  await app.close();
});

test("a concurrent wait that times out returns 429 with Retry-After", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let openGate: (() => void) | undefined;
  let calls = 0;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, capacityWaitMs: 150, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const firstPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => calls === 1);
  const startedAt = Date.now();
  const waited = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(waited.statusCode, 429);
  assert.equal(waited.json().error.code, "key_limits_reached");
  assert.equal(waited.headers["retry-after"], "5");
  assert.ok(Date.now() - startedAt >= 100, "the request waited before it failed");
  openGate?.();
  assert.equal((await firstPromise).statusCode, 200);
  await app.close();
});

test("a client abort during a concurrent wait stops the wait without an upstream call", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let calls = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const headers = { authorization: "Bearer test-proxy-key", "content-type": "application/json" };
  const firstPromise = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()) });
  await waitFor(async () => calls === 1);
  const client = new AbortController();
  const waiting = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()), signal: client.signal }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  client.abort();
  await waiting;
  assert.equal(calls, 1, "the aborted request never reaches the upstream");
  openGate?.();
  const first = await firstPromise;
  assert.equal(first.status, 200);
  await first.text();
  const next = await fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()) });
  assert.equal(next.status, 200, "the proxy keeps serving after an aborted wait");
  await next.text();
  await app.close();
});

test("a model concurrent limit makes the next request wait and then succeed", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.modelConcurrent = { demo: 1 };
  let calls = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const firstPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => calls === 1);
  let secondSettled = false;
  const secondPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() })
    .finally(() => { secondSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(secondSettled, false, "the model limit makes the request wait");
  assert.equal(calls, 1, "the waiting request does not reach the upstream");
  openGate?.();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200, "the waiting request runs after the slot frees");
  assert.equal(calls, 2);
  await app.close();
});

test("a model concurrent limit wait that times out returns 429 with Retry-After", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.modelConcurrent = { demo: 1 };
  let calls = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, capacityWaitMs: 150, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const firstPromise = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => calls === 1);
  const startedAt = Date.now();
  const waited = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(waited.statusCode, 429);
  assert.equal(waited.json().error.code, "key_limits_reached");
  assert.equal(waited.headers["retry-after"], "5");
  assert.ok(Date.now() - startedAt >= 100, "the request waited before it failed");
  openGate?.();
  assert.equal((await firstPromise).statusCode, 200);
  await app.close();
});

test("a client abort during a model wait gives the slot back", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.modelConcurrent = { demo: 1 };
  let calls = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { openGate = resolve; });
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const headers = { authorization: "Bearer test-proxy-key", "content-type": "application/json" };
  const firstPromise = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()) });
  await waitFor(async () => calls === 1);
  const client = new AbortController();
  const waiting = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()), signal: client.signal }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  client.abort();
  await waiting;
  assert.equal(calls, 1, "the waiting request never reaches the upstream");
  openGate?.();
  const first = await firstPromise;
  assert.equal(first.status, 200);
  await first.text();
  const next = await fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()) });
  assert.equal(next.status, 200, "the model slot is free after the aborted wait");
  await next.text();
  await app.close();
});

test("a model limit and a per-key limit both apply to one request", async () => {
  // The key limit waits even though the model has room.
  const keyLimited = configuration();
  keyLimited.models.demo = [keyLimited.models.demo[0]];
  keyLimited.modelConcurrent = { demo: 2 };
  keyLimited.providers.unorouter.apiKey = "only-key";
  keyLimited.providers.unorouter.apiKeys = ["only-key"];
  keyLimited.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let keyCalls = 0;
  let openKeyGate: (() => void) | undefined;
  const keyGate = new Promise<void>((resolve) => { openKeyGate = resolve; });
  const keyApp = await buildApp(storeFor(keyLimited), { logger: false, fetchImpl: async () => {
    keyCalls += 1;
    await keyGate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const keyFirst = keyApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => keyCalls === 1);
  let keySecondSettled = false;
  const keySecond = keyApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() })
    .finally(() => { keySecondSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(keySecondSettled, false, "the key limit makes the request wait");
  openKeyGate?.();
  assert.deepEqual((await Promise.all([keyFirst, keySecond])).map((response) => response.statusCode), [200, 200]);
  assert.equal(keyCalls, 2);
  await keyApp.close();

  // The model limit waits even though another key is free.
  const modelLimited = configuration();
  modelLimited.models.demo = [modelLimited.models.demo[0]];
  modelLimited.modelConcurrent = { demo: 1 };
  modelLimited.providers.unorouter.apiKey = "key-a";
  modelLimited.providers.unorouter.apiKeys = ["key-a", "key-b"];
  let modelCalls = 0;
  let openModelGate: (() => void) | undefined;
  const modelGate = new Promise<void>((resolve) => { openModelGate = resolve; });
  const modelApp = await buildApp(storeFor(modelLimited), { logger: false, fetchImpl: async () => {
    modelCalls += 1;
    await modelGate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const modelFirst = modelApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => modelCalls === 1);
  let modelSecondSettled = false;
  const modelSecond = modelApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() })
    .finally(() => { modelSecondSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(modelSecondSettled, false, "the model limit makes the request wait even with a free key");
  assert.equal(modelCalls, 1);
  openModelGate?.();
  assert.deepEqual((await Promise.all([modelFirst, modelSecond])).map((response) => response.statusCode), [200, 200]);
  await modelApp.close();
});

test("a concurrent slot is released after an upstream error", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let failing = true;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    if (failing) throw new Error("network down");
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const failed = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(failed.statusCode, 502);
  failing = false;
  const next = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(next.statusCode, 200, "the slot is free after failed attempts");
  await app.close();
});

test("a streaming request holds its concurrent slot until the stream ends", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    calls += 1;
    const requestBody = JSON.parse(String(init?.body));
    if (requestBody.stream !== true) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const headers = { authorization: "Bearer test-proxy-key", "content-type": "application/json" };
  const firstPromise = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody(true)) });
  await waitFor(async () => calls === 1 && Boolean(streamController));
  const busyPromise = fetch(url, { method: "POST", headers, body: JSON.stringify(chatBody()) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls, 1, "the stream still holds the only slot, so the next request waits");
  const encoder = new TextEncoder();
  streamController?.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n"));
  streamController?.close();
  const first = await firstPromise;
  assert.equal(first.status, 200);
  await first.text();
  const busy = await busyPromise;
  assert.equal(busy.status, 200, "the waiting request gets the slot after the stream ends");
  await busy.text();
  await app.close();
});

test("a concurrent slot is released when the client disconnects", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "only-key";
  settings.providers.unorouter.apiKeys = ["only-key"];
  settings.providers.unorouter.keyLimits = { "only-key": { concurrent: 1 } };
  let blocked = true;
  let started = false;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: (_input, init) => {
    started = true;
    if (!blocked) return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new AbortController();
  const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer test-proxy-key", "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
    signal: client.signal
  }).catch(() => undefined);
  await waitFor(async () => started);
  client.abort();
  await pending;
  blocked = false;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const next = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(next.statusCode, 200, "the slot is free after the client disconnects");
  await app.close();
});

test("key leasing never waits when all keys are busy", async () => {
  const leases = new KeyLeaseManager();
  const entries = [{ key: "key-a", index: 0 }, { key: "key-b", index: 1 }];
  const first = await leases.acquire("provider", entries);
  const second = await leases.acquire("provider", entries);
  const third = await Promise.race([
    leases.acquire("provider", entries),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waited for a key")), 100))
  ]);
  assert.equal(leases.active("provider"), 3);
  assert.ok(["key-a", "key-b"].includes(third.key));
  third.release();
  first.release();
  second.release();
  assert.equal(leases.active("provider"), 0);
});

function leaseEntries(provider: string, keys: string[], usage: KeyUsageTracker, rpmLimits: Record<string, number> = {}) {
  return keys.map((key, index) => ({
    key,
    index,
    used: usage.keyUsage(provider, key).rpm,
    ...(rpmLimits[key] ? { rpmLimit: rpmLimits[key] } : {})
  }));
}

async function usageTracker(): Promise<KeyUsageTracker> {
  const usage = new KeyUsageTracker(join(temporaryDirectory, `${crypto.randomUUID()}-usage.json`));
  await usage.load();
  return usage;
}

test("key leasing rotates 1, 2, 3 without reusing a key that just served", async () => {
  const usage = await usageTracker();
  const leases = new KeyLeaseManager();
  const keys = ["key-a", "key-b", "key-c"];
  const picked: string[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const lease = await leases.acquire("provider", leaseEntries("provider", keys, usage));
    picked.push(lease.key);
    usage.recordRequest("provider", lease.key, "demo");
    lease.release();
  }
  assert.deepEqual(picked, keys);
});

test("key leasing wraps back to the least-used key after every key served", async () => {
  const usage = await usageTracker();
  const leases = new KeyLeaseManager();
  const keys = ["key-a", "key-b", "key-c"];
  const picked: string[] = [];
  for (let index = 0; index < keys.length * 2; index += 1) {
    const lease = await leases.acquire("provider", leaseEntries("provider", keys, usage));
    picked.push(lease.key);
    usage.recordRequest("provider", lease.key, "demo");
    lease.release();
  }
  assert.deepEqual(picked, [...keys, ...keys]);
});

test("key leasing spreads by share of the per-key rpm limit", async () => {
  const usage = await usageTracker();
  const leases = new KeyLeaseManager();
  const keys = ["low-limit", "high-limit"];
  const limits = { "low-limit": 10, "high-limit": 100 };
  const picked: string[] = [];
  for (let index = 0; index < 11; index += 1) {
    const lease = await leases.acquire("provider", leaseEntries("provider", keys, usage, limits));
    picked.push(lease.key);
    usage.recordRequest("provider", lease.key, "demo");
    lease.release();
  }
  assert.equal(picked[0], "low-limit");
  assert.equal(picked.filter((key) => key === "low-limit").length, 1);
  assert.equal(picked.filter((key) => key === "high-limit").length, 10);
});

test("key leasing skips cooled keys and spreads concurrent requests", async () => {
  const usage = await usageTracker();
  const leases = new KeyLeaseManager();
  const keys = ["key-a", "key-b", "key-c"];
  leases.cooldown("provider", "key-a", 60_000);
  const first = await leases.acquire("provider", leaseEntries("provider", keys, usage));
  assert.equal(first.key, "key-b");
  first.release();
  const spread = new KeyLeaseManager();
  const concurrent = await Promise.all([
    spread.acquire("provider", leaseEntries("provider", keys, usage)),
    spread.acquire("provider", leaseEntries("provider", keys, usage)),
    spread.acquire("provider", leaseEntries("provider", keys, usage))
  ]);
  assert.deepEqual(concurrent.map((lease) => lease.key).sort(), keys);
  for (const lease of concurrent) lease.release();
});

test("a request skips a key that already used its rpm limit", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.apiKey = "spent-key";
  settings.providers.unorouter.apiKeys = ["spent-key", "fresh-key"];
  settings.providers.unorouter.keyLimits = { "spent-key": { rpm: 1 } };
  const usage = await usageTracker();
  usage.recordRequest("unorouter", "spent-key", "demo");
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, keyUsage: usage, fetchImpl: async (_input, init) => {
    calls.push(new Headers(init?.headers).get("authorization") || "");
    return new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls, ["Bearer fresh-key"]);
  await app.close();
});

test("repeated upstream failures raise a provider warning", async () => {
  const settings = configuration();
  settings.models.demo = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  settings.providers.unorouter.apiKeys = ["unorouter-secret", ...Array.from({ length: 9 }, (_, index) => `extra-key-${index}`)];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => new Response("upstream unavailable", { status: 500 }) });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 502);
  const status = await app.inject({ method: "GET", url: "/admin/status", headers: authorization });
  assert.equal(status.json().unorouter.state, "warning");
  assert.ok(status.json().unorouter.consecutiveErrors >= 10);
  await app.close();
});

test("a failed request round is retried before returning 502", async () => {
  const settings = configuration();
  settings.models.demo = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    return calls === 1 ? new Response("temporary", { status: 502 }) : new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(calls, 2);
  await app.close();
});

test("errors are logged to errors.log, exposed without secrets, and clearable", async () => {
  const errorLog = new ErrorLog(join(temporaryDirectory, `${crypto.randomUUID()}.log`));
  const app = await buildApp(storeFor(), { logger: false, errorLog, fetchImpl: async () => new Response("provider rejected the key", { status: 500 }) });
  const unauthorized = await app.inject({ method: "GET", url: "/admin/errors" });
  assert.equal(unauthorized.statusCode, 401);
  await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  const listed = await app.inject({ method: "GET", url: "/admin/errors?limit=20", headers: authorization });
  assert.equal(listed.statusCode, 200);
  assert.ok(listed.json().data.length > 0);
  assert.equal(listed.json().data[0].status, 500);
  assert.equal(listed.body.includes("unorouter-secret"), false);
  assert.equal(listed.body.includes("pollinations-secret"), false);
  const cleared = await app.inject({ method: "DELETE", url: "/admin/errors", headers: authorization });
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual((await app.inject({ method: "GET", url: "/admin/errors", headers: authorization })).json().data, []);
  await app.close();
});

test("key edits use original indices, mask all keys, and preserve untouched keys", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKey = "key-a";
  settings.providers.unorouter.apiKeys = ["key-a", "key-b", "key-c"];
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false });
  const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1, providers: { unorouter: { apiKeyChanges: { remove: [0], replace: { 2: "key-c-new" }, add: ["key-d"] } } }
  } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(store.get().providers.unorouter.apiKeys, ["key-b", "key-c-new", "key-d"]);
  assert.equal(store.get().providers.unorouter.apiKey, "key-b");
  assert.equal(store.get().providers.pollinations.apiKey, settings.providers.pollinations.apiKey);
  assert.equal(response.json().providers.unorouter.apiKeyCount, 3);
  for (const secret of ["key-a", "key-b", "key-c-new", "key-d"]) assert.equal(response.body.includes(secret), false);
  assert.equal("apiKeys" in response.json().providers.unorouter, false);
  await store.update({ providers: { unorouter: { apiKeyChanges: { remove: [0], replace: { 0: "removed-replacement" } } } } });
  assert.deepEqual(store.get().providers.unorouter.apiKeys, ["key-c-new", "key-d"]);
  const replaced = await store.update({ providers: { unorouter: { apiKey: "replacement" } } });
  assert.equal(replaced.providers.unorouter.apiKeyCount, 1);
  await store.update({ providers: { unorouter: { apiKey: null } } });
  assert.deepEqual(store.get().providers.unorouter.apiKeys, []);
  await app.close();
});

test("invalid key edits are rejected atomically with validation errors", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false });
  const invalid = [
    { apiKey: 123 }, { apiKeys: ["injected"] }, { apiKeyChanges: null },
    { apiKeyChanges: { add: "not-an-array" } }, { apiKeyChanges: { add: [""] } },
    { apiKeyChanges: { remove: "0" } }, { apiKeyChanges: { remove: [-1] } },
    { apiKeyChanges: { remove: [1] } }, { apiKeyChanges: { remove: [0.5] } },
    { apiKeyChanges: { replace: [] } }, { apiKeyChanges: { replace: { "01": "x" } } },
    { apiKeyChanges: { replace: { 1: "x" } } }, { apiKeyChanges: { replace: { 0: null } } },
    { apiKeyChanges: { add: Array.from({ length: 1001 }, (_, i) => `key-${i}`) } },
    { apiKey: "x", apiKeyChanges: { add: ["y"] } }
  ];
  for (const provider of invalid) {
    const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { providers: { unorouter: provider } } });
    assert.equal(response.statusCode, 400, JSON.stringify(provider));
    assert.equal(store.getPublic().revision, 1);
    assert.equal(store.get().providers.unorouter.apiKey, "unorouter-secret");
  }
  const malformed = configuration();
  (malformed.providers.unorouter as unknown as { apiKeys: unknown }).apiKeys = "invalid";
  assert.throws(() => validateSettings(malformed), /must be an array/);
  await app.close();
});

test("disabled provider models are hidden from listing and detail and cannot be proxied", async () => {
  const settings = configuration();
  settings.modelAvailability = { unorouter: { "upstream-one": false }, pollinations: { "upstream-two": false } };
  const store = storeFor(settings);
  let calls = 0;
  const app = await buildApp(store, { logger: false, fetchImpl: async () => { calls++; return new Response("{}"); } });
  const listing = await app.inject({ method: "GET", url: "/v1/models", headers: authorization });
  assert.equal(listing.json().data.some((model: { id: string }) => model.id === "demo"), false);
  const detail = await app.inject({ method: "GET", url: "/v1/models/demo", headers: authorization });
  assert.equal(detail.statusCode, 404);
  for (const endpoint of ["chat/completions", "responses", "embeddings"]) {
    const response = await app.inject({ method: "POST", url: `/v1/${endpoint}`, headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 503);
  }
  assert.equal(calls, 0);
  await store.update({ modelAvailability: { unorouter: { "upstream-one": false } } });
  const enabledDetail = await app.inject({ method: "GET", url: "/v1/models/demo", headers: authorization });
  assert.equal(enabledDetail.statusCode, 200);
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.headers["x-ai-proxy-provider"], "pollinations");
  await app.close();
});

test("provider discovery tries saved and draft keys without saving catalogs or changing revision", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKey = "saved-a";
  settings.providers.unorouter.apiKeys = ["saved-a", "saved-b", "saved-c"];
  const store = storeFor(settings);
  const calls: string[] = [];
  const models = Array.from({ length: 250 }, (_, i) => ({ id: `model-${i}` }));
  const app = await buildApp(store, { logger: false, fetchImpl: async (_input, init) => {
    const key = new Headers(init?.headers).get("authorization") || "";
    calls.push(key);
    return key === "Bearer saved-c" || key === "Bearer draft-added"
      ? new Response(JSON.stringify({ data: models })) : new Response(`Rejected ${key}`, { status: 401 });
  } });
  const saved = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: {} });
  assert.equal(saved.json().ok, true);
  assert.equal(saved.json().models.length, 250);
  assert.deepEqual(calls.splice(0), ["Bearer saved-a", "Bearer saved-b", "Bearer saved-c"]);
  const draft = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: {
    provider: { apiKeyChanges: { remove: [0, 2], replace: { 1: "draft-replaced" }, add: ["draft-added"] } }
  } });
  assert.equal(draft.json().ok, true);
  assert.deepEqual(calls, ["Bearer draft-replaced", "Bearer draft-added"]);
  assert.deepEqual(store.get().providers.unorouter.apiKeys, ["saved-a", "saved-b", "saved-c"]);
  assert.deepEqual(store.get().modelCatalogs, {});
  assert.equal(store.getPublic().revision, 1);
  const updated = await store.update({ revision: 1, modelCatalogs: { unorouter: draft.json().models } });
  assert.equal(updated.modelCatalogs?.unorouter.length, 250);
  await app.close();
});

test("stealth discovery returns only the fixed model, never other advertised models", async () => {
  const settings = configuration();
  settings.providers[POLLINATIONS_STEALTH_PROVIDER].apiKey = "stealth-key";
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "unrelated" }, { id: POLLINATIONS_STEALTH_MODEL }] })) });
  const response = await app.inject({ method: "POST", url: `/admin/providers/${POLLINATIONS_STEALTH_PROVIDER}/test`, headers: authorization, payload: {} });
  assert.equal(response.json().ok, true);
  assert.deepEqual(response.json().models, [POLLINATIONS_STEALTH_MODEL]);
  assert.equal(store.getPublic().revision, 1);
  await app.close();
});

test("provider and proxy errors redact saved and draft key pools", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKeys = [settings.providers.unorouter.apiKey, "second-key"];
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl: async (_input, init) => {
    const key = new Headers(init?.headers).get("authorization") || "";
    return new Response(JSON.stringify({ error: { message: `Rejected ${key}` } }), { status: 401 });
  } });
  const proxy = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(proxy.statusCode, 502);
  for (const secret of ["unorouter-secret", "pollinations-secret", "second-key"]) assert.equal(proxy.body.includes(secret), false);
  const draft = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: { provider: { apiKeyChanges: { add: ["draft-secret"] } } } });
  assert.equal(draft.json().ok, false);
  assert.equal(draft.body.includes("draft-secret"), false);
  const status = await app.inject({ method: "GET", url: "/admin/status", headers: authorization });
  assert.equal(status.body.includes("draft-secret"), false);
  await app.close();
});

test("provider metadata is validated, returned publicly and keeps keys masked", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false });
  const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    providers: { unorouter: { title: " My provider ", description: " A useful endpoint ", visibility: "private", upstreamApi: "responses" } }
  } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().providers.unorouter.title, "My provider");
  assert.equal(response.json().providers.unorouter.description, "A useful endpoint");
  assert.equal(response.json().providers.unorouter.visibility, "private");
  assert.equal(response.json().providers.unorouter.upstreamApi, "responses");
  assert.equal("apiKey" in response.json().providers.unorouter, false);
  assert.equal("apiKeys" in response.json().providers.unorouter, false);
  const snapshot = store.get();
  for (const metadata of [
    { title: 123 }, { title: "x".repeat(101) }, { description: null }, { description: "x".repeat(1001) },
    { visibility: "hidden" }, { visibility: null }, { upstreamApi: "embeddings" }, { upstreamApi: 123 }
  ]) {
    const invalid = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { providers: { unorouter: metadata } } });
    assert.equal(invalid.statusCode, 400, JSON.stringify(metadata));
    assert.deepEqual(store.get(), snapshot);
    assert.equal(store.getPublic().revision, 2);
  }
  await app.close();
});

test("UI provider updates can clear API restrictions and optional text without restarting", async () => {
  const settings = configuration();
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.pollinations.upstreamApi = "responses";
  settings.providers.unorouter.title = "Saved title";
  settings.providers.unorouter.description = "Saved description";
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response("{}") });
  const before = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(before.statusCode, 503);
  await store.update({ providers: { unorouter: { enabled: true } } });
  assert.equal(store.get().providers.unorouter.upstreamApi, "responses");
  const cleared = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    providers: { unorouter: { upstreamApi: null, title: "", description: "   " } }
  } });
  assert.equal(cleared.statusCode, 200);
  for (const field of ["upstreamApi", "title", "description"]) {
    assert.equal(Object.hasOwn(store.get().providers.unorouter, field), false);
    assert.equal(Object.hasOwn(cleared.json().providers.unorouter, field), false);
  }
  const after = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(after.statusCode, 200);
  assert.equal(after.headers["x-ai-proxy-provider"], "unorouter");
  const added = await store.update({ providers: { "blank-metadata": {
    baseUrl: "https://example.com/v1", title: "", description: "", upstreamApi: null
  } } });
  assert.equal(Object.hasOwn(added.providers["blank-metadata"], "upstreamApi"), false);
  assert.equal(Object.hasOwn(added.providers["blank-metadata"], "title"), false);
  await app.close();
});

test("private provider visibility only hides discovery and updates without a restart", async () => {
  const settings = configuration();
  settings.providers.unorouter.visibility = "private";
  settings.providers.pollinations.visibility = "private";
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response("{}") });
  const listing = await app.inject({ method: "GET", url: "/v1/models", headers: authorization });
  assert.equal(listing.json().data.some((model: { id: string }) => model.id === "demo"), false);
  const detail = await app.inject({ method: "GET", url: "/v1/models/demo", headers: authorization });
  assert.equal(detail.statusCode, 404);
  const unauthorized = await app.inject({ method: "POST", url: "/v1/chat/completions", payload: chatBody() });
  assert.equal(unauthorized.statusCode, 401);
  for (const endpoint of ["chat/completions", "responses", "embeddings"]) {
    const direct = await app.inject({ method: "POST", url: `/v1/${endpoint}`, headers: authorization, payload: chatBody() });
    assert.equal(direct.statusCode, 200);
  }
  await store.update({ providers: { pollinations: { visibility: "public" } } });
  const publicDetail = await app.inject({ method: "GET", url: "/v1/models/demo", headers: authorization });
  assert.equal(publicDetail.statusCode, 200);
  const publicListing = await app.inject({ method: "GET", url: "/v1/models", headers: authorization });
  assert.equal(publicListing.json().data.some((model: { id: string }) => model.id === "demo"), true);
  await app.close();
});

test("upstream API preferences filter incompatible routes but preserve embeddings and omitted compatibility", async () => {
  const settings = configuration();
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.pollinations.upstreamApi = "chat/completions";
  const store = storeFor(settings);
  const calls: string[] = [];
  const app = await buildApp(store, { logger: false, fetchImpl: async input => { calls.push(String(input)); return new Response("{}"); } });
  for (const [endpoint, provider] of [["chat/completions", "pollinations"], ["responses", "unorouter"], ["embeddings", "unorouter"]]) {
    const response = await app.inject({ method: "POST", url: `/v1/${endpoint}`, headers: authorization, payload: chatBody() });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["x-ai-proxy-provider"], provider);
    assert.equal(calls.length, 1);
    assert.ok(calls.pop()?.endsWith(`/${endpoint}`));
  }
  await store.update({ providers: { pollinations: { upstreamApi: "responses" } } });
  const incompatible = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(incompatible.statusCode, 503);
  assert.equal(incompatible.json().error.code, "no_available_provider");
  assert.equal(calls.length, 0);
  await app.close();
  const legacy = await buildApp(storeFor(), { logger: false, fetchImpl: async () => new Response("{}") });
  for (const endpoint of ["chat/completions", "responses", "embeddings"]) {
    assert.equal((await legacy.inject({ method: "POST", url: `/v1/${endpoint}`, headers: authorization, payload: chatBody() })).statusCode, 200);
  }
  await legacy.close();
});

test("removing stealth and custom providers cleans routes, catalogs and availability atomically and persists", async () => {
  const settings = configuration();
  settings.providers["custom-ai"] = { enabled: true, baseUrl: "https://example.com/v1", apiKey: "", authHeader: "None" };
  settings.models["custom-only"] = [{ provider: "custom-ai", model: "custom-model", enabled: true }];
  settings.models.mixed = [
    { provider: "custom-ai", model: "custom-model", enabled: true },
    { provider: "unorouter", model: "retained-model", enabled: true }
  ];
  settings.modelCatalogs = { "custom-ai": ["custom-model"], [POLLINATIONS_STEALTH_PROVIDER]: [POLLINATIONS_STEALTH_MODEL], unorouter: ["retained-model"] };
  settings.modelAvailability = { "custom-ai": { "custom-model": false }, [POLLINATIONS_STEALTH_PROVIDER]: { [POLLINATIONS_STEALTH_MODEL]: true }, unorouter: { "retained-model": true } };
  const filePath = join(temporaryDirectory, `${crypto.randomUUID()}.json`);
  const store = new SettingsStore(settings, filePath);
  const app = await buildApp(store, { logger: false, fetchImpl: async () => new Response("{}") });
  const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1, removeProviders: ["custom-ai", POLLINATIONS_STEALTH_PROVIDER],
    modelCatalogs: settings.modelCatalogs, modelAvailability: settings.modelAvailability, models: settings.models
  } });
  assert.equal(response.statusCode, 200);
  const saved = store.get();
  for (const name of ["custom-ai", POLLINATIONS_STEALTH_PROVIDER]) {
    assert.equal(Object.hasOwn(saved.providers, name), false);
    assert.equal(Object.hasOwn(saved.modelCatalogs || {}, name), false);
    assert.equal(Object.hasOwn(saved.modelAvailability || {}, name), false);
    assert.equal(Object.values(saved.models).flat().some(route => route.provider === name), false);
  }
  assert.equal(Object.hasOwn(saved.models, "custom-only"), false);
  assert.deepEqual(saved.models.mixed, [{ provider: "unorouter", model: "retained-model", enabled: true }]);
  assert.deepEqual(saved.modelCatalogs?.unorouter, ["retained-model"]);
  const { readFile } = await import("node:fs/promises");
  assert.deepEqual(validateSettings(JSON.parse(await readFile(filePath, "utf8"))), saved);
  const removed = await app.inject({ method: "GET", url: "/v1/models/custom-only", headers: authorization });
  assert.equal(removed.statusCode, 404);
  await store.update({ removeProviders: Object.keys(saved.providers) });
  assert.deepEqual(store.get().providers, {});
  assert.deepEqual(store.get().models, {});
  assert.deepEqual(store.get().modelCatalogs, {});
  assert.deepEqual(store.get().modelAvailability, {});
  assert.deepEqual((await app.inject({ method: "GET", url: "/v1/models", headers: authorization })).json().data, []);
  await app.close();
});

test("invalid provider removals and conflicting edits leave all settings and revisions unchanged", async () => {
  const store = storeFor();
  const snapshot = store.get();
  const app = await buildApp(store, { logger: false });
  for (const removal of ["unorouter", null, [123], [""], ["Missing"], ["missing"], ["constructor"], ["__proto__"], ["unorouter", "missing"]]) {
    const response = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
      removeProviders: removal, server: { timeoutMs: 12345 }
    } });
    assert.equal(response.statusCode, 400, JSON.stringify(removal));
    assert.deepEqual(store.get(), snapshot);
    assert.equal(store.getPublic().revision, 1);
  }
  const conflicting = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    removeProviders: [POLLINATIONS_STEALTH_PROVIDER], providers: { [POLLINATIONS_STEALTH_PROVIDER]: { enabled: false } }
  } });
  assert.equal(conflicting.statusCode, 400);
  assert.deepEqual(store.get(), snapshot);
  assert.equal(store.getPublic().revision, 1);
  await app.close();
});

test("provider plugins can rewrite URLs, headers and request bodies", async () => {
  const plugins = new PluginRegistry([{
    name: "unorouter-quirks",
    provider: "unorouter",
    hooks: {
      baseUrl: () => "https://plugin.example/v1",
      headers: () => ({ "x-plugin-header": "yes" }),
      prepareRequest: ({ body }) => ({ body: { ...body, plugin_marker: true }, headers: { "x-prepared": "yes" } })
    }
  }]);
  let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
  const app = await buildApp(storeFor(), { logger: false, plugins, fetchImpl: async (input, init) => {
    captured = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    return new Response("{}", { headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(captured?.url, "https://plugin.example/v1/chat/completions");
  assert.equal(captured?.headers.get("x-plugin-header"), "yes");
  assert.equal(captured?.headers.get("x-prepared"), "yes");
  assert.equal(captured?.body.plugin_marker, true);
  assert.equal(captured?.body.model, "upstream-one");
  await app.close();
});

test("provider plugins can replace model discovery", async () => {
  const plugins = new PluginRegistry([{
    name: "discovery",
    provider: "unorouter",
    hooks: { discoverModels: async () => ({ models: ["plugin-a", "plugin-a", "plugin-b"], message: "Plugin connected." }) }
  }]);
  const app = await buildApp(storeFor(), { logger: false, plugins, fetchImpl: async () => { throw new Error("default discovery should not run"); } });
  const response = await app.inject({ method: "POST", url: "/admin/providers/unorouter/test", headers: authorization, payload: {} });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true);
  assert.equal(response.json().message, "Plugin connected.");
  assert.deepEqual(response.json().models, ["plugin-a", "plugin-b"]);
  await app.close();
});

test("plugins load from a directory and invalid modules fail clearly", async () => {
  const directory = join(temporaryDirectory, `plugins-${crypto.randomUUID()}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "demo.mjs"), `export default { name: "demo", provider: "unorouter", hooks: { headers() { return { "x-demo": "1" }; } } };`, "utf8");
  const registry = await loadPlugins(directory);
  assert.deepEqual(registry.list().map((plugin) => plugin.name), ["demo"]);
  assert.equal(registry.headers("unorouter", configuration().providers.unorouter, {})["x-demo"], "1");
  assert.deepEqual(registry.headers("pollinations", configuration().providers.pollinations, {}), {});

  const invalidDirectory = join(temporaryDirectory, `plugins-invalid-${crypto.randomUUID()}`);
  await mkdir(invalidDirectory, { recursive: true });
  await writeFile(join(invalidDirectory, "bad.mjs"), `export default { hooks: {} };`, "utf8");
  await assert.rejects(loadPlugins(invalidDirectory), /bad\.mjs: A plugin requires a non-empty name/);
});

test("/v1, /paid/v1 and /open/v1 expose the same OpenAI-compatible surface", async () => {
  const app = await buildApp(storeFor(), { logger: false, fetchImpl: async () => new Response("{}", { headers: { "content-type": "application/json" } }) });
  for (const prefix of ["/v1", "/paid/v1", "/open/v1"]) {
    const root = await app.inject({ method: "GET", url: prefix });
    assert.equal(root.statusCode, 200);
    assert.equal(root.json().basePath, prefix);
    const unauthorized = await app.inject({ method: "GET", url: `${prefix}/models` });
    assert.equal(unauthorized.statusCode, 401);
    const models = await app.inject({ method: "GET", url: `${prefix}/models`, headers: authorization });
    assert.equal(models.statusCode, 200);
    assert.equal(models.json().data.some((model: { id: string }) => model.id === "demo"), true);
    const chat = await app.inject({ method: "POST", url: `${prefix}/chat/completions`, headers: authorization, payload: chatBody() });
    assert.equal(chat.statusCode, 200);
  }
  await app.close();
});

test("Cloudflare Workers AI chat uses the account-scoped OpenAI-compatible URL", async () => {
  const settings = configuration();
  settings.providers.cloudflare = {
    enabled: true, baseUrl: "", apiKey: "cloudflare-secret", accountId: "account-123", authHeader: "Bearer"
  };
  settings.models.cf = [{ provider: "cloudflare", model: "@cf/meta/llama-3.1-8b-instruct", enabled: true }];
  let captured: { url: string; auth: string | null; model: string } | undefined;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input, init) => {
    const body = JSON.parse(String(init?.body));
    captured = { url: String(input), auth: new Headers(init?.headers).get("authorization"), model: body.model };
    return new Response("{}", { headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), model: "cf" } });
  assert.equal(response.statusCode, 200);
  assert.equal(captured?.url, "https://api.cloudflare.com/client/v4/accounts/account-123/ai/v1/chat/completions");
  assert.equal(captured?.auth, "Bearer cloudflare-secret");
  assert.equal(captured?.model, "@cf/meta/llama-3.1-8b-instruct");
  await app.close();
});

test("Cloudflare provider discovery uses Workers AI model search", async () => {
  const settings = configuration();
  settings.providers.cloudflare = {
    enabled: true, baseUrl: "", apiKey: "cloudflare-secret", accountId: "account-123", authHeader: "Bearer"
  };
  let requestedUrl = "";
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ success: true, result: [
      { id: "fe8904cf-e20e-4884-b829-ed7cec0a01cb", name: "@cf/meta/llama-3.1-8b-instruct" },
      { id: "11111111-e20e-4884-b829-ed7cec0a01cb", name: "@cf/baai/bge-large-en-v1.5" }
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url: "/admin/providers/cloudflare/test", headers: authorization, payload: {} });
  assert.equal(response.statusCode, 200);
  assert.equal(requestedUrl, "https://api.cloudflare.com/client/v4/accounts/account-123/ai/models/search?per_page=1000");
  assert.deepEqual(response.json().models, ["@cf/meta/llama-3.1-8b-instruct", "@cf/baai/bge-large-en-v1.5"]);
  await app.close();
});

test("admin restart requires auth, acknowledges, and calls the restart handler", async () => {
  let restarted = 0;
  const store = storeFor();
  const app = await buildApp(store, { logger: false, onRestart: () => { restarted += 1; } });
  const rejected = await app.inject({ method: "POST", url: "/admin/restart" });
  assert.equal(rejected.statusCode, 401);
  const response = await app.inject({ method: "POST", url: "/admin/restart", headers: authorization });
  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.json(), { ok: true, restarting: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(restarted, 1);
  await app.close();
  const plain = await buildApp(storeFor(), { logger: false });
  const unavailable = await plain.inject({ method: "POST", url: "/admin/restart", headers: authorization });
  assert.equal(unavailable.statusCode, 503);
  await plain.close();
});

test("conversation list is paged, leaves out bodies, and detail loads the full chat", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const app = await buildApp(storeFor(settings), { logger: false });
  const record = (id: string, content: string) => ({
    id, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
    upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
    messages: [{ role: "user", content }], response: { content: "reply" }
  });
  await clearConversations();
  await recordConversation(record("c1", "first message"));
  await recordConversation(record("c2", "second message"));
  await recordConversation(record("c3", "third message"));
  const page1 = await app.inject({ method: "GET", url: "/admin/conversations?limit=2&offset=0", headers: authorization });
  assert.equal(page1.statusCode, 200);
  const first = page1.json();
  assert.equal(first.total, 3);
  assert.equal(first.count, 2);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.conversations.map((entry: { id: string }) => entry.id), ["c3", "c2"]);
  assert.equal("messages" in first.conversations[0], false);
  assert.equal("response" in first.conversations[0], false);
  assert.match(first.conversations[0].preview, /third message/);
  await recordConversation(record("c4", "fourth message"));
  const refreshed = await app.inject({ method: "GET", url: "/admin/conversations?limit=2&offset=0", headers: authorization });
  assert.equal(refreshed.json().total, 4);
  const page2 = await app.inject({ method: "GET", url: "/admin/conversations?limit=2&offset=2", headers: authorization });
  assert.equal(page2.json().count, 2);
  assert.equal(page2.json().hasMore, false);
  const detail = await app.inject({ method: "GET", url: "/admin/conversations/c2", headers: authorization });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().messages[0].content, "second message");
  assert.equal(detail.json().response.content, "reply");
  await app.close();
});

test("the Hub commit gets a longer clock than ordinary API calls", async () => {
  const { HubClient } = await import("../src/hfnode.js");
  const original = AbortSignal.timeout;
  const clocks: number[] = [];
  (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
    clocks.push(ms);
    return original.call(AbortSignal, ms);
  };
  try {
    const fetchImpl = (async () => new Response(JSON.stringify({ commitOid: "abc" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const client = new HubClient({ endpoint: "https://huggingface.co", token: "hf_token", fetchImpl });
    await client.commit({ repoId: "alice/chats", revision: "main", ndjson: [{ key: "file", value: { path: "a.jsonl", encoding: "base64", content: "e30=" } }], summary: "s" });
    assert.deepEqual(clocks, [5 * 60_000], "commit uses its own longer timeout");
    process.env.AI_PROXY_HF_COMMIT_TIMEOUT_MS = "120000";
    clocks.length = 0;
    await client.commit({ repoId: "alice/chats", revision: "main", ndjson: [{ key: "file", value: { path: "a.jsonl", encoding: "base64", content: "e30=" } }], summary: "s" });
    assert.deepEqual(clocks, [120_000], "AI_PROXY_HF_COMMIT_TIMEOUT_MS overrides it");
  } finally {
    delete process.env.AI_PROXY_HF_COMMIT_TIMEOUT_MS;
    (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = original;
  }
});

test("LFS uploads send a sized body, never chunked transfer encoding", async () => {
  const { uploadFiles } = await import("../src/hfnode.js");
  const file = join(temporaryDirectory, `lfs-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "{\"a\":1}\n".repeat(200), "utf8");
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; bodyBytes: number }> = [];
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const method = String(init?.method || "GET");
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; });
    let bodyBytes = 0;
    if (init?.body != null) {
      if (typeof init.body === "string") bodyBytes = Buffer.byteLength(init.body);
      else if (init.body instanceof Uint8Array) bodyBytes = init.body.byteLength;
      else if (init.body instanceof ArrayBuffer) bodyBytes = init.body.byteLength;
      else bodyBytes = 0; // a stream would have no known size and be sent chunked
    }
    // Model undici's wire behaviour: a sized Buffer body gets a Content-Length
    // automatically; the caller must NOT set one by hand (strict undici throws
    // UND_ERR_INVALID_ARG "invalid content-length header" when both are present).
    if (init?.headers && Object.keys(init.headers).some((key) => key.toLowerCase() === "content-length")) {
      if (!(init.headers instanceof Headers)) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("invalid content-length header"), { code: "UND_ERR_INVALID_ARG" }) });
      }
    }
    calls.push({ url, method, headers, bodyBytes });
    if (url.includes("/preupload/")) {
      return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "lfs", shouldIgnore: false, oid: null }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/info/lfs/objects/batch")) {
      return new Response(JSON.stringify({ objects: [{ actions: { upload: { href: "https://cdn-lfs.example/upload/abc", header: { Authorization: "LFS-AUTH" } } } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "https://cdn-lfs.example/upload/abc") {
      if (headers["transfer-encoding"] === "chunked") return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
      return new Response("", { status: 200 });
    }
    if (url.includes("/commit/")) {
      return new Response(JSON.stringify({ commitOid: "abc123" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as typeof fetch;
  const client = new HubClient({ endpoint: "https://huggingface.co", token: "hf_token", fetchImpl });
  const result = await uploadFiles({ client, repoId: "alice/chats", files: [{ local: file, path: "00001.jsonl" }], commitMessage: "test" });
  assert.equal(result.skipped, false);
  assert.equal(result.commit?.commitOid, "abc123");
  const put = calls.find((call) => call.url === "https://cdn-lfs.example/upload/abc");
  assert.ok(put, "LFS PUT should be sent");
  assert.equal(put!.method, "PUT");
  assert.equal(put!.headers["transfer-encoding"], undefined);
  assert.equal(put!.headers["content-type"], "application/octet-stream");
  assert.equal(put!.headers.authorization, "LFS-AUTH");
  assert.equal(put!.bodyBytes, Buffer.byteLength("{\"a\":1}\n".repeat(200)));
  // fetch derives the length from the sized Buffer body; a manual header would be rejected by strict undici.
  assert.equal(put!.headers["content-length"], undefined);
});

test("Hugging Face export settings are saved without exposing the token", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const rejected = await app.inject({ method: "GET", url: "/admin/export/huggingface" });
  assert.equal(rejected.statusCode, 401);
  const empty = await app.inject({ method: "GET", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.json().repoId, "");
  assert.equal(empty.json().hasToken, false);
  assert.equal(empty.json().tokenSource, "none");
  const saved = await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats", path: "logs/chats.jsonl", private: true, create: false, token: "hf_saved_secret" }
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().repoId, "alice/relay-chats");
  assert.equal(saved.json().path, "logs/chats.jsonl");
  assert.equal(saved.json().hasToken, true);
  assert.equal(saved.json().tokenSource, "settings");
  assert.equal(saved.body.includes("hf_saved_secret"), false);
  const settingsResponse = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
  assert.equal(settingsResponse.body.includes("hf_saved_secret"), false);
  const invalidRepo = await app.inject({ method: "PUT", url: "/admin/export/huggingface", headers: authorization, payload: { repoId: "not-a-repo" } });
  assert.equal(invalidRepo.statusCode, 400);
  const invalidPath = await app.inject({ method: "PUT", url: "/admin/export/huggingface", headers: authorization, payload: { repoId: "alice/relay-chats", path: "../secret" } });
  assert.equal(invalidPath.statusCode, 400);
  await app.close();
});

test("Hugging Face export uploads the chat log in the background", async () => {
  await clearConversations();
  await recordConversation({
    id: "hf-export-1", at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
    upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
    messages: [{ role: "user", content: "export me" }], response: { content: "exported reply" }
  });
  const calls: Array<{ url: string; init: any }> = [];
  const fetchImpl = async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/api/repos/create")) {
      return new Response(JSON.stringify({ url: "https://huggingface.co/datasets/alice/relay-chats" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/preupload/")) {
      return new Response(JSON.stringify({ files: [{ path: "logs/chats.jsonl", uploadMode: "regular" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/commit/")) {
      return new Response(JSON.stringify({ commitOid: "c0ffee", commitUrl: "https://huggingface.co/datasets/alice/relay-chats/commit/c0ffee" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected Hugging Face request: ${url}`);
  };
  const exportRoot = join(temporaryDirectory, "export-hf");
  const app = await buildApp(storeFor(), { logger: false, fetchImpl, exportRoot: () => exportRoot });
  const saved = await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats", path: "logs/chats.jsonl", private: true, create: true, token: "hf_upload_secret" }
  });
  assert.equal(saved.statusCode, 200);
  const started = await app.inject({ method: "POST", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(started.statusCode, 202);
  assert.equal(started.json().ok, true);
  let config: any = null;
  await waitFor(async () => {
    const status = await app.inject({ method: "GET", url: "/admin/export/huggingface", headers: authorization });
    config = status.json();
    return config.status.state === "success" || config.status.state === "error";
  });
  assert.equal(config.status.state, "success");
  assert.equal(config.status.result.repoId, "alice/relay-chats");
  assert.equal(config.status.result.path, "logs/chats.jsonl");
  assert.equal(config.status.result.commit, "c0ffee");
  assert.equal(config.status.result.created, true);
  assert.equal(JSON.stringify(config).includes("hf_upload_secret"), false);
  const create = calls.find((call) => call.url.endsWith("/api/repos/create"));
  assert.ok(create);
  assert.equal(create!.init.headers.Authorization, "Bearer hf_upload_secret");
  assert.deepEqual(JSON.parse(create!.init.body), { name: "relay-chats", type: "dataset", organization: "alice", visibility: "private" });
  const preupload = calls.find((call) => call.url.includes("/preupload/"));
  assert.ok(preupload);
  assert.equal(preupload!.init.headers.Authorization, "Bearer hf_upload_secret");
  assert.equal(JSON.parse(preupload!.init.body).files[0].path, "logs/chats.jsonl");
  const commit = calls.find((call) => call.url.includes("/commit/"));
  assert.ok(commit);
  assert.ok(commit!.url.includes("/api/datasets/alice/relay-chats/commit/main"));
  const contents = await readFile(process.env.AI_PROXY_CONVERSATIONS_FILE as string, "utf8");
  assert.ok(commit!.init.body.includes(Buffer.from(contents).toString("base64")));
  assert.deepEqual(await readdir(exportRoot), []);
  assert.equal(exportTempRoot().endsWith(join("tmp", "hf")), true);
  assert.equal(exportTempRoot().startsWith(tmpdir()), false);
  await app.close();
});

test("Hugging Face export reports low space in its own temp folder", async () => {
  await clearConversations();
  await recordConversation({
    id: "hf-low-space", at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
    upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
    messages: [{ role: "user", content: "export me" }], response: { content: "exported reply" }
  });
  const exportRoot = join(temporaryDirectory, "low-space-hf");
  const app = await buildApp(storeFor(), {
    logger: false,
    exportRoot: () => exportRoot,
    exportFreeBytes: async () => 16
  });
  await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats", token: "hf_space_secret" }
  });
  const started = await app.inject({ method: "POST", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(started.statusCode, 202);
  let config: any = null;
  await waitFor(async () => {
    const status = await app.inject({ method: "GET", url: "/admin/export/huggingface", headers: authorization });
    config = status.json();
    return config.status.state !== "running";
  });
  assert.equal(config.status.state, "error");
  assert.match(config.status.message, /Not enough free disk space/);
  assert.equal(config.status.message.includes("ENOSPC"), false);
  assert.equal(JSON.stringify(config).includes("hf_space_secret"), false);
  assert.deepEqual(await readdir(exportRoot), []);
  await app.close();
});

test("Hugging Face export needs a token and an empty log is reported", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const saved = await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats" }
  });
  assert.equal(saved.statusCode, 200);
  const noToken = await app.inject({ method: "POST", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(noToken.statusCode, 400);
  assert.match(noToken.json().error.message, /token/i);
  const withToken = await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats", token: "hf_second_secret" }
  });
  assert.equal(withToken.statusCode, 200);
  await clearConversations();
  const started = await app.inject({ method: "POST", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(started.statusCode, 202);
  let config: any = null;
  await waitFor(async () => {
    const status = await app.inject({ method: "GET", url: "/admin/export/huggingface", headers: authorization });
    config = status.json();
    return config.status.state !== "running";
  });
  assert.equal(config.status.state, "error");
  assert.match(config.status.message, /empty/i);
  assert.equal(JSON.stringify(config).includes("hf_second_secret"), false);
  await app.close();
});

test("admin writes reject requests from another origin", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false });
  const blocked = await app.inject({
    method: "PUT",
    url: "/admin/settings",
    headers: { ...authorization, host: "127.0.0.1:8788", origin: "https://evil.example" },
    payload: { revision: 1 }
  });
  assert.equal(blocked.statusCode, 403);
  assert.equal(store.getPublic().revision, 1);
  const opaque = await app.inject({
    method: "DELETE",
    url: "/admin/conversations",
    headers: { ...authorization, host: "127.0.0.1:8788", origin: "null" }
  });
  assert.equal(opaque.statusCode, 403);
  const crossSite = await app.inject({
    method: "POST",
    url: "/admin/restart",
    headers: { ...authorization, host: "127.0.0.1:8788", "sec-fetch-site": "cross-site" }
  });
  assert.equal(crossSite.statusCode, 403);
  const sameOrigin = await app.inject({
    method: "PUT",
    url: "/admin/settings",
    headers: { ...authorization, host: "127.0.0.1:8788", origin: "http://127.0.0.1:8788" },
    payload: { revision: 1 }
  });
  assert.equal(sameOrigin.statusCode, 200);
  const readOnly = await app.inject({
    method: "GET",
    url: "/admin/settings",
    headers: { ...authorization, host: "127.0.0.1:8788", origin: "https://evil.example" }
  });
  assert.equal(readOnly.statusCode, 200);
  await app.close();
});

test("health reports provider, key and request totals without secrets", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.configuredModels, Object.keys(store.get().models).length);
  const providers = store.get().providers;
  assert.deepEqual(body.providers, {
    total: Object.keys(providers).length,
    enabled: Object.values(providers).filter((provider) => provider.enabled).length,
    online: 0,
    warning: 0,
    offline: 0,
    unknown: Object.keys(providers).length
  });
  assert.deepEqual(body.keys, { saved: 2, disabled: 0 });
  assert.equal(typeof body.requests.total, "number");
  assert.ok(body.requests.total >= 0);
  assert.equal(response.body.includes("unorouter-secret"), false);
  assert.equal(response.body.includes("pollinations-secret"), false);
  await app.close();
});

test("settings export leaves out keys, tokens and the proxy key", async () => {
  const settings = configuration();
  settings.huggingFace = { repoId: "user/chats", path: "conversations.jsonl", private: true, create: true, token: "hf-export-secret" };
  const app = await buildApp(storeFor(settings), { logger: false });
  assert.equal((await app.inject({ method: "GET", url: "/admin/settings/export" })).statusCode, 401);
  const response = await app.inject({ method: "GET", url: "/admin/settings/export", headers: authorization });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-disposition"] || "", /relay-settings-\d{4}-\d{2}-\d{2}\.json/);
  const body = response.json();
  assert.equal(body.format, "relay-settings");
  assert.equal(body.settings.server.hasProxyApiKey, true);
  assert.equal(body.settings.huggingFace.hasToken, true);
  assert.equal(typeof body.settings.huggingFace.token, "undefined");
  for (const secret of ["test-proxy-key", "unorouter-secret", "pollinations-secret", "hf-export-secret"]) {
    assert.equal(response.body.includes(secret), false, secret);
  }
  assert.equal(response.body.includes("apiKeys"), false);
  await app.close();
});

test("the dashboard and its static assets are available", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const dashboard = await app.inject({ method: "GET", url: "/admin" });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /<h1 id="page-title">Overview<\/h1>/);
  assert.match(dashboard.body, /data-theme="dark"/);
  assert.match(dashboard.body, /data-theme-toggle/);
  assert.match(dashboard.body, /id="restart-server"/);
  assert.match(dashboard.body, /data-view-target="providers"/);
  assert.match(dashboard.body, /data-view-target="errors"/);
  assert.match(dashboard.body, /<span>Logs<\/span>/);
  assert.match(dashboard.body, /id="view-chats"/);
  assert.match(dashboard.body, /id="stat-keys"/);
  assert.match(dashboard.body, /id="overview-activity"/);
  assert.match(dashboard.body, /id="overview-top-models"/);
  assert.match(dashboard.body, /id="overview-errors"/);
  assert.match(dashboard.body, /id="hf-export-panel"/);
  assert.match(dashboard.body, /id="hf-upload"/);
  assert.match(dashboard.body, /id="hf-token"/);
  assert.match(dashboard.body, /id="export-settings"/);
  assert.match(dashboard.body, /id="server-log-conversations"/);
  assert.match(dashboard.body, /data-server="logConversations"/);
  assert.equal(/quick start/i.test(dashboard.body), false);
  assert.equal(/gateway overview/i.test(dashboard.body), false);
  assert.match(dashboard.headers["content-security-policy"] || "", /default-src 'self'/);
  const script = await app.inject({ method: "GET", url: "/admin/admin.js" });
  assert.equal(script.statusCode, 200);
  assert.match(script.body, /testProvider/);
  assert.match(script.body, /key-pool-summary/);
  assert.match(script.body, /relay_theme/);
  assert.match(script.body, /\/admin\/restart/);
  assert.match(script.body, /\/admin\/export\/huggingface/);
  assert.match(script.body, /\/admin\/settings\/export/);
  assert.match(script.body, /server-log-conversations/);
  assert.match(script.body, /model-reasoning/);
  assert.match(script.body, /modelReasoning/);
  assert.match(script.body, /modelConcurrent/);
  assert.match(script.body, /model-concurrent/);
  assert.match(script.body, /KEY_LIMIT_KINDS/);
  assert.match(script.body, /data-key-limit/);
  assert.match(dashboard.body, /id="toggle-error-groups"/);
  assert.match(script.body, /groupErrorsByProvider/);
  assert.match(dashboard.body, /id="overview-active"/);
  assert.match(script.body, /\/admin\/active/);
  const styles = await app.inject({ method: "GET", url: "/admin/admin.css" });
  assert.equal(styles.statusCode, 200);
  assert.match(styles.body, /html\[data-theme="light"\]/);
  assert.match(styles.body, /--mono/);
  assert.match(styles.body, /\.active-grid/);
  // The small-screen provider fix: only the column header is hidden, never the rows.
  assert.match(styles.body, /\.row-head\.provider-grid\{display:none\}/);
  // A bare ".provider-grid{display:none}" (not the .row-head-scoped one) would hide the rows too.
  assert.equal(/(^|[}\s,])[^{]*\.provider-grid\{display:none\}/.test(styles.body.replace(/\.row-head\.provider-grid/g, "")), false, "rows and header share provider-grid; hiding it hides the whole list on phones");
  // Legibility floor: no functional text below 11px.
  const tiny = [...styles.body.matchAll(/font-size:(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1])).filter((size) => size < 11);
  assert.deepEqual(tiny, [], `font sizes below 11px: ${tiny.join(", ")}`);
  // The theme tokens are the committed pastel-plum world.
  assert.match(styles.body, /--bg:#2a2242/);
  assert.match(styles.body, /--accent:#e3c9ff/);
  await app.close();
});

test("reasoning_effort is forwarded to OpenAI-compatible providers, including streams", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const captured: Record<string, any>[] = [];
  const streamBody = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    ...chatBody(true), reasoning_effort: "high", thinking: { type: "disabled" }
  } });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /"content":"ok"/);
  assert.equal(captured[0].reasoning_effort, "high");
  assert.equal("thinking" in captured[0], false);
  await app.close();
});

test("reasoning_effort maps to Anthropic thinking with a valid budget and stream flag", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5 } } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Thinking done" } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }]
  ].map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  let captured: Record<string, any> | undefined;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured = JSON.parse(String(init?.body));
    return new Response(events, { status: 200, headers: { "content-type": "text/event-stream" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Think" }], max_tokens: 1000,
    temperature: 0.3, reasoning_effort: "medium", stream: true
  } });
  assert.equal(response.statusCode, 200);
  assert.equal(captured?.stream, true);
  assert.deepEqual(captured?.thinking, { type: "enabled", budget_tokens: 40960 });
  assert.equal(captured?.max_tokens, 51200);
  assert.equal("temperature" in (captured ?? {}), false);
  await app.close();
});

test("reasoning maps to the Responses API for translated chat and native responses requests", async () => {
  const settings = configuration();
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  settings.models.demo = [settings.models.demo[0]];
  const captured: Record<string, any>[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({
      id: "resp_1", object: "response", status: "completed", created_at: 1, output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const chat = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    ...chatBody(), reasoning: { effort: "low" }
  } });
  assert.equal(chat.statusCode, 200);
  assert.deepEqual(captured[0].reasoning, { effort: "low" });
  assert.equal("reasoning_effort" in captured[0], false);
  const native = await app.inject({ method: "POST", url: "/v1/responses", headers: authorization, payload: {
    model: "demo", input: "Hi", reasoning_effort: "xhigh"
  } });
  assert.equal(native.statusCode, 200);
  assert.deepEqual(captured[1].reasoning, { effort: "xhigh" });
  assert.equal("reasoning_effort" in captured[1], false);
  await app.close();
});

test("server reasoning default applies when the request is silent and the request override wins", async () => {
  const settings = configuration();
  settings.server.reasoningEffort = "low";
  settings.models.demo = [settings.models.demo[0]];
  const captured: Record<string, any>[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const useDefault = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(useDefault.statusCode, 200);
  assert.equal(captured[0].reasoning_effort, "low");
  const override = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), reasoning_effort: "high" } });
  assert.equal(override.statusCode, 200);
  assert.equal(captured[1].reasoning_effort, "high");
  const off = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), thinking: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(captured[2].reasoning_effort, "none");
  const invalid = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), reasoning_effort: "turbo" } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error.code, "invalid_reasoning");
  assert.equal(captured.length, 3);
  await app.close();
});

test("admin settings store a validated reasoning default", async () => {
  const store = storeFor();
  await store.update({ server: { reasoningEffort: "medium" } });
  assert.equal(store.get().server.reasoningEffort, "medium");
  assert.equal(store.getPublic().server.reasoningEffort, "medium");
  await store.update({ server: { reasoningEffort: "max" } });
  assert.equal(store.get().server.reasoningEffort, "max");
  await store.update({ server: { reasoningEffort: null } });
  assert.equal(store.get().server.reasoningEffort, undefined);
  await assert.rejects(store.update({ server: { reasoningEffort: "extreme" as never } }), /server.reasoningEffort/);
});

test("per-model reasoning effort parses, persists, and drops stale or invalid entries", async () => {
  const settings = configuration();
  settings.modelReasoning = { demo: "high" };
  assert.equal(validateSettings(settings).modelReasoning?.demo, "high");
  const invalid = configuration();
  invalid.modelReasoning = { demo: "extreme" as never };
  assert.throws(() => validateSettings(invalid), /modelReasoning\.demo/);
  const stale = configuration();
  stale.modelReasoning = { removed: "low" };
  assert.equal(validateSettings(stale).modelReasoning, undefined, "entries for unknown models are dropped");
  const empty = configuration();
  empty.modelReasoning = { demo: "" as never };
  assert.equal(validateSettings(empty).modelReasoning, undefined, "an empty value removes the override");

  const store = storeFor();
  const saved = await store.update({ modelReasoning: { demo: "medium" } });
  assert.equal(store.get().modelReasoning?.demo, "medium");
  assert.equal(saved.modelReasoning?.demo, "medium", "the saved map is returned to the browser");
  await store.update({ modelReasoning: { demo: "" } });
  assert.equal(store.get().modelReasoning, undefined, "clearing the map removes the override");
  await assert.rejects(store.update({ modelReasoning: { demo: "turbo" as never } }), /modelReasoning\.demo/);
});

test("per-model concurrent limits parse, persist, and stay optional for old settings", async () => {
  const settings = configuration();
  settings.modelConcurrent = { demo: 2 };
  assert.equal(validateSettings(settings).modelConcurrent?.demo, 2);
  const invalid = configuration();
  invalid.modelConcurrent = { demo: 1.5 };
  assert.throws(() => validateSettings(invalid), /modelConcurrent\.demo/);
  const zero = configuration();
  zero.modelConcurrent = { demo: 0 };
  assert.equal(validateSettings(zero).modelConcurrent, undefined, "0 is stored as no limit");
  const stale = configuration();
  stale.modelConcurrent = { removed: 3 };
  assert.equal(validateSettings(stale).modelConcurrent, undefined, "entries for unknown models are dropped");

  // A settings file without the field keeps loading and acts as no limit.
  const legacy = configuration();
  assert.equal("modelConcurrent" in legacy, false);
  assert.equal(validateSettings(legacy).modelConcurrent, undefined);
  const legacyStore = new SettingsStore(legacy);
  assert.deepEqual(legacyStore.getPublic().modelConcurrent, {});

  const store = storeFor();
  const saved = await store.update({ modelConcurrent: { demo: 3 } });
  assert.equal(store.get().modelConcurrent?.demo, 3);
  assert.equal(saved.modelConcurrent?.demo, 3, "the saved map is returned to the browser");
  await store.update({ modelConcurrent: { demo: 0 } });
  assert.equal(store.get().modelConcurrent, undefined, "0 removes the limit");
  await assert.rejects(store.update({ modelConcurrent: { demo: 1.5 } }), /modelConcurrent\.demo/);
});

test("per-model reasoning effort beats the global default and still yields to the client", async () => {
  const settings = configuration();
  settings.server.reasoningEffort = "low";
  settings.modelReasoning = { demo: "high" };
  settings.models.demo = [settings.models.demo[0]];
  settings.models.plain = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  const captured: Record<string, any>[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const perModel = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(perModel.statusCode, 200);
  assert.equal(captured[0].reasoning_effort, "high", "the per-model value wins over the global default");
  const inherited = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), model: "plain" } });
  assert.equal(inherited.statusCode, 200);
  assert.equal(captured[1].reasoning_effort, "low", "a model without an override uses the global default");
  const clientOverride = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), reasoning_effort: "minimal" } });
  assert.equal(clientOverride.statusCode, 200);
  assert.equal(captured[2].reasoning_effort, "minimal", "a request value still wins over the per-model override");
  const thinkingOff = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), thinking: { type: "disabled" } } });
  assert.equal(thinkingOff.statusCode, 200);
  assert.equal(captured[3].reasoning_effort, "none", "an Anthropic-style thinking request still wins");
  await app.close();
});

test("per-model reasoning effort applies to streaming chat requests", async () => {
  const settings = configuration();
  settings.server.reasoningEffort = "low";
  settings.modelReasoning = { demo: "xhigh" };
  settings.models.demo = [settings.models.demo[0]];
  const captured: Record<string, any>[] = [];
  const streamBody = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody(true) });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /"content":"ok"/);
  assert.equal(captured[0].stream, true);
  assert.equal(captured[0].reasoning_effort, "xhigh");
  await app.close();
});

test("per-model reasoning effort maps to an Anthropic Messages request", async () => {
  const settings = configuration();
  settings.server.reasoningEffort = "low";
  settings.modelReasoning = { demo: "medium" };
  settings.models.demo = [settings.models.demo[0]];
  let seenBody: Record<string, any> = {};
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    seenBody = JSON.parse(String(init.body));
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({
    method: "POST", url: "/v1/messages",
    headers: { "x-api-key": "test-proxy-key", "anthropic-version": "2023-06-01" },
    payload: { model: "demo", max_tokens: 100, messages: [{ role: "user", content: "hello" }] }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().type, "message");
  assert.equal(seenBody.reasoning_effort, "medium");
  await app.close();
});

test("upstream reasoning is exposed as reasoning_content in normal responses and can be turned off", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  settings.models.demo = [settings.models.demo[0]];
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const captured: Record<string, any>[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    const url = String(input);
    if (url.includes("anthropic")) {
      return new Response(JSON.stringify({
        id: "msg_1", type: "message", role: "assistant", model: "claude-test",
        content: [{ type: "thinking", thinking: "Plan A", signature: "sig" }, { type: "text", text: "Answer A" }],
        stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      id: "resp_1", object: "response", status: "completed", created_at: 1,
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "Plan B" }], content: [{ type: "reasoning_text", text: " more" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer B" }] }
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const claudeBody = { model: "claude", messages: [{ role: "user", content: "Hi" }] };
  const shown = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: claudeBody });
  assert.equal(shown.statusCode, 200);
  assert.equal(shown.json().choices[0].message.reasoning_content, "Plan A");
  assert.equal(shown.json().choices[0].message.content, "Answer A");
  const hidden = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...claudeBody, include_reasoning: false } });
  assert.equal(hidden.statusCode, 200);
  assert.equal("reasoning_content" in hidden.json().choices[0].message, false);
  assert.equal(hidden.json().choices[0].message.content, "Answer A");
  const responsesShown = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(responsesShown.statusCode, 200);
  assert.equal(responsesShown.json().choices[0].message.reasoning_content, "Plan B more");
  assert.equal(responsesShown.json().choices[0].message.content, "Answer B");
  const responsesHidden = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(), reasoning: { effort: "low", exclude: true } } });
  assert.equal(responsesHidden.statusCode, 200);
  assert.equal("reasoning_content" in responsesHidden.json().choices[0].message, false);
  assert.equal(responsesHidden.json().choices[0].message.content, "Answer B");
  assert.deepEqual(captured[3].reasoning, { effort: "low" });
  await app.close();
});

test("upstream reasoning streams as delta.reasoning_content and can be turned off", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  settings.models.demo = [settings.models.demo[0]];
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const anthropicEvents = [
    ["message_start", { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 5 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Think A" } }],
    ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Say A" } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }]
  ].map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  const responsesEvents = [
    { type: "response.created", response: {} },
    { type: "response.reasoning_summary_text.delta", delta: "Think B" },
    { type: "response.output_text.delta", delta: "Say B" },
    { type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input) => {
    const url = String(input);
    return new Response(url.includes("anthropic") ? anthropicEvents : responsesEvents, {
      status: 200, headers: { "content-type": "text/event-stream" }
    });
  } });
  const claudeStream = { model: "claude", messages: [{ role: "user", content: "Hi" }], stream: true };
  const shownA = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: claudeStream });
  assert.equal(shownA.statusCode, 200);
  assert.match(shownA.body, /"reasoning_content":"Think A"/);
  assert.match(shownA.body, /"content":"Say A"/);
  const hiddenA = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...claudeStream, include_reasoning: false } });
  assert.equal(hiddenA.statusCode, 200);
  assert.equal(hiddenA.body.includes("reasoning_content"), false);
  assert.match(hiddenA.body, /"content":"Say A"/);
  const shownB = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody(true) });
  assert.equal(shownB.statusCode, 200);
  assert.match(shownB.body, /"reasoning_content":"Think B"/);
  assert.match(shownB.body, /"content":"Say B"/);
  const hiddenB = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: { ...chatBody(true), reasoning: { exclude: true } } });
  assert.equal(hiddenB.statusCode, 200);
  assert.equal(hiddenB.body.includes("reasoning_content"), false);
  assert.match(hiddenB.body, /"content":"Say B"/);
  await app.close();
});

test("max reasoning effort maps to each provider format", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  settings.models.demo = [settings.models.demo[0]];
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const captured: Array<{ url: string; body: Record<string, any> }> = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (input, init) => {
    captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      id: "resp_1", object: "response", status: "completed", created_at: 1,
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
      output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const openai = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "demo", messages: [{ role: "user", content: "Hi" }], reasoning_effort: "max"
  } });
  assert.equal(openai.statusCode, 200);
  assert.deepEqual(captured[0].body.reasoning, { effort: "max" });
  const anthropic = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Hi" }], max_tokens: 1000, reasoning_effort: "max", stream: false
  } });
  assert.equal(anthropic.statusCode, 200);
  assert.deepEqual(captured[1].body.thinking, { type: "enabled", budget_tokens: 60000 });
  assert.equal(captured[1].body.max_tokens, 64000);
  await app.close();
});

test("reasoning.max_tokens sets the Anthropic budget and maps to effort for other providers", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.demo = [settings.models.demo[0]];
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const captured: Record<string, any>[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model: "claude-test",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const openai = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "demo", messages: [{ role: "user", content: "Hi" }], reasoning: { max_tokens: 12000 }
  } });
  assert.equal(openai.statusCode, 200);
  assert.equal(captured[0].reasoning_effort, "medium");
  assert.equal("reasoning" in captured[0], false);
  const anthropic = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Hi" }], max_tokens: 1000, reasoning: { max_tokens: 20000 }
  } });
  assert.equal(anthropic.statusCode, 200);
  assert.deepEqual(captured[1].thinking, { type: "enabled", budget_tokens: 20000 });
  assert.equal(captured[1].max_tokens, 30240);
  const clamped = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Hi" }], max_tokens: 1000, reasoning: { max_tokens: 100000 }
  } });
  assert.equal(clamped.statusCode, 200);
  assert.deepEqual(captured[2].thinking, { type: "enabled", budget_tokens: 60000 });
  assert.equal(captured[2].max_tokens, 64000);
  const tooSmall = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "demo", messages: [{ role: "user", content: "Hi" }], reasoning: { max_tokens: 512 }
  } });
  assert.equal(tooSmall.statusCode, 400);
  assert.equal(tooSmall.json().error.code, "invalid_reasoning");
  assert.equal(captured.length, 3);
  await app.close();
});

// ---- hardening + new features -------------------------------------------------------

test("an upstream Retry-After reaches the client and a parked pool answers 429", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response("{}", { status: 429, headers: { "retry-after": "120" } }) });
  // First call parks the only key with a hard cooldown; the pool is then empty for anyone.
  const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(first.statusCode, 429);
  assert.equal(first.json().error.code, "key_limits_reached");
  assert.ok(Number(first.headers["retry-after"]) >= 1);
  const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(second.statusCode, 429);
  assert.ok(Number(second.headers["retry-after"]) >= 1);
  await app.close();
});

test("client rate limit returns 429 with retry-after once the per-minute budget is spent", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.server.rateLimitRpm = 2;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }) });
  const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  const third = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(third.statusCode, 429);
  assert.equal(third.json().error.code, "client_rate_limited");
  assert.ok(Number(third.headers["retry-after"]) >= 1);
  assert.equal(third.headers["x-ratelimit-limit"], "2");
  await app.close();
});

test("X-Forwarded-For is trusted only from a loopback proxy, never from a public peer", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.server.rateLimitRpm = 1;
  settings.server.trustProxy = true;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }) });
  const viaProxy = (forwardedFor: string, remoteAddress = "127.0.0.1") => app.inject({
    method: "POST", url: "/v1/chat/completions",
    headers: { ...authorization, "x-forwarded-for": forwardedFor },
    remoteAddress,
    payload: chatBody()
  });
  // Loopback proxy: distinct forwarded clients get distinct budgets.
  const a1 = await viaProxy("203.0.113.10");
  const b1 = await viaProxy("203.0.113.11");
  const a2 = await viaProxy("203.0.113.10");
  assert.equal(a1.statusCode, 200);
  assert.equal(b1.statusCode, 200);
  assert.equal(a2.statusCode, 429);
  // A public peer claiming to be another client is not believed: it shares one budget by socket address.
  const spoof1 = await viaProxy("198.51.100.1", "198.51.100.99");
  const spoof2 = await viaProxy("198.51.100.2", "198.51.100.99");
  assert.equal(spoof1.statusCode, 200);
  assert.equal(spoof2.statusCode, 429, "a forged X-Forwarded-For from a public address must not bypass the limit");
  await app.close();
});

test("answer cache replays an identical request and reports a hit", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.server.answerCacheTtlSec = 60;
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "cached-answer" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const first = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  const second = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["x-ai-proxy-cache"], "miss");
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers["x-ai-proxy-cache"], "hit");
  assert.equal(second.body, first.body);
  assert.equal(calls, 1, "the second identical request must not reach the upstream");
  await app.close();
});

test("answer cache is off by default and ignores streaming requests", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "x" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(calls, 2, "no TTL means every request goes upstream");
  await app.close();
});

test("per-chat cost is estimated from the usage block and stored on the conversation", async () => {
  const settings = configuration();
  settings.models.demo = [{ provider: "unorouter", model: "glm-5.3-flash", enabled: true }];
  settings.server.pricing = { models: { demo: { input: 1, output: 2 } } };
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } }), { status: 200, headers: { "content-type": "application/json" } }) });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  await flushConversationWrites();
  const page = await listConversations(5, 0);
  const row = page.conversations.find((c) => c.model === "demo");
  assert.ok(row, "the conversation was saved");
  assert.equal(row!.tokens, 1500);
  // 1000 prompt tokens at $1/1M + 500 completion tokens at $2/1M = $0.002
  assert.ok(Math.abs((row!.costUsd ?? -1) - 0.002) < 1e-9, `expected $0.002, got ${row!.costUsd}`);
  await app.close();
});

test("the playground runs a prompt through the proxy and reports provider and timing", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "echo reply" } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }) });
  const response = await app.inject({ method: "POST", url: "/admin/playground/chat", headers: authorization, payload: { model: "demo", prompt: "hello" } });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.provider, "unorouter");
  assert.equal(body.reply, "echo reply");
  assert.equal(typeof body.durationMs, "number");
  const missing = await app.inject({ method: "POST", url: "/admin/playground/chat", headers: authorization, payload: { model: "demo", prompt: "" } });
  assert.equal(missing.statusCode, 400);
  await app.close();
});

test("/v1/messages accepts an Anthropic request and answers in Anthropic shape", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let seenBody: Record<string, unknown> = {};
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    seenBody = JSON.parse(String(init.body));
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({
    method: "POST", url: "/v1/messages",
    headers: { "x-api-key": "test-proxy-key", "anthropic-version": "2023-06-01" },
    payload: { model: "demo", max_tokens: 100, system: "be nice", messages: [{ role: "user", content: "hello" }] }
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.type, "message");
  assert.equal(body.role, "assistant");
  assert.equal(body.stop_reason, "end_turn");
  assert.equal(body.content[0].type, "text");
  assert.equal(body.content[0].text, "hi there");
  assert.equal(body.usage.input_tokens, 12);
  assert.equal(body.usage.output_tokens, 3);
  // The upstream saw OpenAI chat shape: system as a message, model replaced by the route model.
  assert.equal(seenBody.model, "upstream-one");
  assert.equal((seenBody.messages as Array<{ role: string; content: string }>)[0].role, "system");
  assert.equal((seenBody.messages as Array<{ role: string; content: string }>)[1].content, "hello");
  await app.close();
});

test("/v1/messages translates tools and tool_use blocks both ways", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let seenBody: Record<string, unknown> = {};
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    seenBody = JSON.parse(String(init.body));
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({
    method: "POST", url: "/v1/messages",
    headers: { "x-api-key": "test-proxy-key" },
    payload: {
      model: "demo", max_tokens: 100,
      messages: [{ role: "user", content: "read a" }],
      tools: [{ name: "read_file", description: "read", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      tool_choice: { type: "auto" }
    }
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.stop_reason, "tool_use");
  const toolUse = body.content.find((block: any) => block.type === "tool_use");
  assert.ok(toolUse, "tool_use block present");
  assert.equal(toolUse.name, "read_file");
  assert.deepEqual(toolUse.input, { path: "a.txt" });
  // The outbound request carried an OpenAI tools array and tool_choice.
  assert.equal((seenBody.tools as any[])[0].function.name, "read_file");
  assert.equal(seenBody.tool_choice, "auto");
  await app.close();
});

test("/v1/messages streams Anthropic SSE events from an OpenAI upstream", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const upstreamBody = [
    "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}",
    "",
    "data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}",
    "",
    "data: {\"choices\":[{\"delta\":{\"content\":\" world\"},\"finish_reason\":\"stop\"}]}",
    "",
    "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}",
    "",
    "data: [DONE]",
    ""
  ].join("\n") + "\n";
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () =>
    new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(upstreamBody)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } }) });
  const response = await app.inject({
    method: "POST", url: "/v1/messages",
    headers: { "x-api-key": "test-proxy-key" },
    payload: { model: "demo", max_tokens: 50, stream: true, messages: [{ role: "user", content: "hi" }] }
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] || "", /text\/event-stream/);
  assert.match(response.body, /event: message_start/);
  assert.match(response.body, /event: content_block_delta/);
  assert.match(response.body, /"text":"Hello"/);
  assert.match(response.body, /event: message_stop/);
  assert.equal(/data: \[DONE\]/.test(response.body), false, "Anthropic shape uses message_stop, not [DONE]");
  await app.close();
});

test("/v1/messages rejects a missing key in Anthropic error shape", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const response = await app.inject({ method: "POST", url: "/v1/messages", payload: { model: "demo", max_tokens: 5, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().type, "error");
  assert.equal(response.json().error.type, "authentication_error");
  await app.close();
});

test("CORS headers honour server.corsOrigins on the API routes", async () => {
  const settings = configuration();
  settings.server.corsOrigins = ["https://app.example.com"];
  const app = await buildApp(storeFor(settings), { logger: false });
  const preflight = await app.inject({ method: "OPTIONS", url: "/v1/models", headers: { origin: "https://app.example.com", "access-control-request-method": "POST" } });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "https://app.example.com");
  assert.match(String(preflight.headers["access-control-allow-headers"]), /x-api-key/);
  const allowed = await app.inject({ method: "GET", url: "/v1/models", headers: { origin: "https://app.example.com", authorization: "Bearer test-proxy-key" } });
  assert.equal(allowed.headers["access-control-allow-origin"], "https://app.example.com");
  const blocked = await app.inject({ method: "GET", url: "/v1/models", headers: { origin: "https://evil.example.com", authorization: "Bearer test-proxy-key" } });
  assert.equal(blocked.headers["access-control-allow-origin"], undefined);
  await app.close();
});

test("Retry-After cooldowns are respected on retry; plain 429s are retried", async () => {
  // Hard: 429 with Retry-After parks the only key for the whole request, so no retry loop.
  const hard = configuration();
  hard.models.demo = [hard.models.demo[0]];
  let hardCalls = 0;
  const hardApp = await buildApp(storeFor(hard), { logger: false, fetchImpl: async () => {
    hardCalls += 1;
    return new Response("{}", { status: 429, headers: { "retry-after": "120" } });
  } });
  const hardResponse = await hardApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(hardResponse.statusCode, 429);
  assert.ok(Number(hardResponse.headers["retry-after"]) >= 1, "the upstream wait reaches the caller");
  assert.equal(hardCalls, 1);
  const stats = await hardApp.inject({ method: "GET", url: "/admin/stats", headers: authorization });
  assert.equal(stats.json().cooledKeys.unorouter, 1);
  await hardApp.close();

  // Soft: a bare 429 parks the key for other requests, but this request still retries it.
  const soft = configuration();
  soft.models.demo = [soft.models.demo[0]];
  let softCalls = 0;
  const softApp = await buildApp(storeFor(soft), { logger: false, fetchImpl: async () => {
    softCalls += 1;
    return new Response(softCalls === 1 ? "{}" : "{\"ok\":true}", { status: softCalls === 1 ? 429 : 200 });
  } });
  const softResponse = await softApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(softResponse.statusCode, 200);
  assert.equal(softCalls, 2);
  const softStats = await softApp.inject({ method: "GET", url: "/admin/stats", headers: authorization });
  assert.equal(softStats.json().cooledKeys.unorouter, 1);
  await softApp.close();
});

test("a partial pool failure reports a warning instead of taking the whole provider offline", async () => {
  const settings = configuration();
  settings.models.demo = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  settings.providers.unorouter.apiKey = "bad-key";
  settings.providers.unorouter.apiKeys = ["bad-key", "good-key"];
  const calls: string[] = [];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    const key = new Headers(init?.headers).get("authorization") || "";
    calls.push(key);
    return key === "Bearer bad-key" ? new Response("{}", { status: 500 }) : new Response("{}", { status: 200 });
  } });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  const status = await app.inject({ method: "GET", url: "/admin/status", headers: authorization });
  // One failing key in a two-key pool: the provider is usable, so it shows a warning, not offline.
  assert.equal(status.json().unorouter.state, "warning");
  assert.equal(status.json().unorouter.failingKeys, 1);
  assert.equal(status.json().unorouter.keys.enabled, 2);
  assert.match(status.json().unorouter.message, /1 of 2 keys are failing/);
  // Now all keys fail: the provider reports warning (10+ errors) or offline.
  const failing = configuration();
  failing.models.demo = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  failing.providers.unorouter.apiKey = "a";
  failing.providers.unorouter.apiKeys = ["a", "b"];
  const failingApp = await buildApp(storeFor(failing), { logger: false, fetchImpl: async () => new Response("{}", { status: 500 }) });
  await failingApp.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  const failingStatus = await failingApp.inject({ method: "GET", url: "/admin/status", headers: authorization });
  assert.equal(["offline", "warning"].includes(failingStatus.json().unorouter.state), true);
  assert.equal(failingStatus.json().unorouter.keys.enabled, 2);
  await app.close();
  await failingApp.close();
});

test("health and status expose disabled key counts without key values", async () => {
  const settings = configuration();
  settings.providers.unorouter.apiKey = "live-key";
  settings.providers.unorouter.apiKeys = ["live-key", "dead-key", "manual-key"];
  settings.providers.unorouter.disabledKeys = [
    { key: "dead-key", reason: "expired upstream", disabledAt: "2026-01-01T00:00:00.000Z", source: "auto" },
    { key: "manual-key", reason: "Disabled manually.", disabledAt: "2026-01-02T00:00:00.000Z", source: "manual" }
  ];
  const app = await buildApp(storeFor(settings), { logger: false });
  const health = await app.inject({ method: "GET", url: "/health" });
  const body = health.json();
  assert.equal(body.keys.disabled, 2);
  assert.equal(body.disabledKeys.cooling, 0);
  assert.equal(body.disabledKeys.byProvider.unorouter, 2);
  assert.deepEqual(body.disabledKeys.reasons, [{ provider: "unorouter", count: 2, auto: 1, manual: 1, latestReason: "Disabled manually." }]);
  for (const secret of ["live-key", "dead-key", "manual-key"]) assert.equal(health.body.includes(secret), false);
  const status = await app.inject({ method: "GET", url: "/admin/status", headers: authorization });
  const provider = status.json().unorouter;
  assert.deepEqual(provider.keys, { saved: 3, enabled: 1, disabled: 2, cooling: 0 });
  assert.deepEqual(provider.disabledKeys.indexes, [1, 2]);
  assert.equal(provider.disabledKeys.count, 2);
  assert.equal(provider.disabledKeys.auto, 1);
  assert.equal(provider.disabledKeys.manual, 1);
  assert.equal(status.body.includes("dead-key"), false);
  await app.close();
});

test("proxy addresses are validated for the admin API and settings", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  for (const bad of ["not a proxy", "ftp://host:21", "http://host-without-port", "host:port", "://bad"]) {
    const response = await app.inject({ method: "POST", url: "/admin/proxies", headers: authorization, payload: { add: [bad] } });
    assert.equal(response.statusCode, 400, bad);
  }
  const good = await app.inject({ method: "POST", url: "/admin/proxies", headers: authorization, payload: { add: ["1.2.3.4:8080", "socks5://user:pass@proxy.example:1080", "https://proxy.example:443"] } });
  assert.equal(good.statusCode, 200);
  assert.equal(good.json().proxies.length, 3);
  const rejected = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { proxies: ["bad proxy"] } });
  assert.equal(rejected.statusCode, 400);
  await app.close();
});

test("error log rotates at its size cap and reads only the newest entries", async () => {
  process.env.AI_PROXY_LOG_MAX_BYTES = "1200";
  try {
    const path = join(temporaryDirectory, `${crypto.randomUUID()}-rotate.log`);
    const log = new ErrorLog(path);
    for (let index = 0; index < 30; index += 1) {
      await log.append({ status: 500, message: `entry-${String(index).padStart(2, "0")}-${"x".repeat(60)}` });
    }
    const entries = await log.read(5);
    assert.equal(entries.length, 5);
    assert.equal(entries[0].message.startsWith("entry-29-"), true);
    assert.equal(entries[4].message.startsWith("entry-25-"), true);
    const active = await readFile(path, "utf8");
    assert.ok(Buffer.byteLength(active) <= 1200);
    assert.equal(active.includes("entry-00-"), false);
    const archived = await readFile(`${path}.1`, "utf8");
    assert.ok(archived.trim().split("\n").length > 0);
    assert.equal(archived.includes("entry-00-"), false);
    for (const line of active.trim().split("\n")) assert.equal(typeof JSON.parse(line).message, "string");
    await log.clear();
    assert.equal(await readFile(`${path}.1`, "utf8").catch(() => "gone"), "gone");
  } finally {
    delete process.env.AI_PROXY_LOG_MAX_BYTES;
  }
});

test("error log tail reader stitches entries that straddle its chunk boundary", async () => {
  const path = join(temporaryDirectory, `${crypto.randomUUID()}-tail.log`);
  const log = new ErrorLog(path);
  const longMessage = "příliš-žluťoučký-kůň-".repeat(3000);
  for (let index = 0; index < 4; index += 1) await log.append({ status: 500, message: `${index}:${longMessage}` });
  const entries = await log.read(2);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].message.startsWith("3:"), true);
  assert.equal(entries[1].message.startsWith("2:"), true);
  assert.equal(entries[0].message, `3:${longMessage}`.slice(0, 4000));
});

test("conversations file rotates at its size cap and the index still lists the active log", async () => {
  process.env.AI_PROXY_CONVERSATIONS_MAX_BYTES = "1200";
  try {
    await clearConversations();
    const record = (id: string) => ({
      id, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: "x".repeat(240) }], response: { content: "reply" }
    });
    await recordConversation(record("r1"));
    await recordConversation(record("r2"));
    const early = await listConversations(10, 0);
    assert.equal(early.total, 2);
    for (let index = 0; index < 10; index += 1) await recordConversation(record(`r-${index + 3}`));
    const page = await listConversations(50, 0);
    assert.ok(page.total >= 1 && page.total < 12, `active log should hold fewer than 12, got ${page.total}`);
    assert.equal(page.conversations[0].id, "r-12");
    const archived = await readFile(`${process.env.AI_PROXY_CONVERSATIONS_FILE}.1`, "utf8");
    assert.ok(archived.trim().split("\n").length >= 1);
    const archivedIds = archived.trim().split("\n").map((line) => JSON.parse(line).id as string);
    assert.ok(archivedIds.every((id) => id.startsWith("r")), archivedIds.join(","));
    // Detail lookups keep working after rotation.
    const detail = await getConversationFromModule("r-12");
    assert.equal(detail?.id, "r-12");
    // External append is picked up by parsing only the appended tail.
    await appendFile(process.env.AI_PROXY_CONVERSATIONS_FILE as string, `${JSON.stringify(record("external"))}\n`, "utf8");
    const afterExternal = await listConversations(5, 0);
    assert.equal(afterExternal.conversations[0].id, "external");
    assert.equal(afterExternal.total, page.total + 1);
  } finally {
    delete process.env.AI_PROXY_CONVERSATIONS_MAX_BYTES;
    await clearConversations();
  }
});

test("key usage prunes idle keys and persists cache token totals", async () => {
  const path = join(temporaryDirectory, `${crypto.randomUUID()}-usage-cache.json`);
  const first = new KeyUsageTracker(path);
  await first.load();
  first.recordRequest("unorouter", "key-with-cache", "demo");
  first.recordTokens("unorouter", "key-with-cache", "demo", 100, { cacheRead: 80, cacheWrite: 20 });
  first.recordTokens("unorouter", "key-with-cache", "demo", 0, { cacheRead: 5, cacheWrite: 0 });
  assert.deepEqual(first.keyCacheUsage("unorouter", "key-with-cache"), { cacheRead: 85, cacheWrite: 20 });
  assert.deepEqual(first.modelCacheUsage("demo"), { cacheRead: 85, cacheWrite: 20 });
  await first.flush();
  const saved = JSON.parse(await readFile(path, "utf8"));
  const bucket = Object.values(saved.keys.unorouter)[0].day[0];
  assert.equal(bucket.cacheRead, 85);
  assert.equal(bucket.cacheWrite, 20);
  const second = new KeyUsageTracker(path);
  await second.load();
  assert.deepEqual(second.modelCacheUsage("demo"), { cacheRead: 85, cacheWrite: 20 });
  assert.deepEqual(second.keyUsage("unorouter", "key-with-cache"), { rpm: 1, rpd: 1, tpd: 100 });
});

test("prompt cache tokens are translated from Anthropic and persisted per key", async () => {
  const settings = configuration();
  settings.providers["anthropic-native"] = {
    enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "anthropic-secret",
    authHeader: "Bearer", upstreamApi: "anthropic"
  };
  settings.models.claude = [{ provider: "anthropic-native", model: "claude-test", enabled: true }];
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 6 } } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
    ["message_stop", { type: "message_stop" }]
  ].map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  const usagePath = join(temporaryDirectory, `${crypto.randomUUID()}-usage-anthropic.json`);
  const usage = new KeyUsageTracker(usagePath);
  await usage.load();
  const app = await buildApp(storeFor(settings), { logger: false, keyUsage: usage, fetchImpl: async () => new Response(events, {
    status: 200, headers: { "content-type": "text/event-stream" }
  }) });
  const streamed = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: {
    model: "claude", messages: [{ role: "user", content: "Hi" }], stream: true, stream_options: { include_usage: true }
  } });
  assert.equal(streamed.statusCode, 200);
  assert.match(streamed.body, /"cached_tokens":40/);
  assert.match(streamed.body, /"cache_creation_tokens":6/);
  const settingsResponse = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
  const keyState = settingsResponse.json().providers["anthropic-native"].keyStates[0];
  assert.deepEqual(keyState.cache, { cacheRead: 40, cacheWrite: 6 });
  await app.close();
  const saved = JSON.parse(await readFile(usagePath, "utf8"));
  const bucket = Object.values(saved.keys["anthropic-native"])[0].day[0];
  assert.equal(bucket.cacheRead, 40);
  assert.equal(bucket.cacheWrite, 6);
  assert.equal(saved.models.claude.day[0].cacheRead, 40);
});

test("Responses providers surface cached_tokens in translated usage", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.providers.unorouter.upstreamApi = "responses";
  settings.providers.unorouter.chatViaResponses = true;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => new Response(JSON.stringify({
    id: "resp_1", object: "response", created_at: 123, status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
    usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11, input_tokens_details: { cached_tokens: 6 } }
  }), { status: 200, headers: { "content-type": "application/json" } }) });
  const before = (await app.inject({ method: "GET", url: "/admin/stats", headers: authorization })).json();
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().usage.prompt_tokens_details.cached_tokens, 6);
  const stats = await app.inject({ method: "GET", url: "/admin/stats", headers: authorization });
  assert.equal(stats.json().cacheReadTokens - before.cacheReadTokens, 6);
  await app.close();
});

test("each request leaves an audit entry with route, key, latency, tokens and cache", async () => {
  resetAudit();
  const settings = configuration();
  settings.models.demo = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => new Response(JSON.stringify({
    id: "chat-1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "hi" } }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 8 } }
  }), { status: 200, headers: { "content-type": "application/json" } }) });
  const response = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(response.statusCode, 200);
  const list = await app.inject({ method: "GET", url: "/admin/audit", headers: authorization });
  assert.equal(list.statusCode, 200);
  const entry = list.json().data[0];
  assert.equal(entry.endpoint, "chat/completions");
  assert.equal(entry.model, "demo");
  assert.equal(entry.provider, "unorouter");
  assert.equal(entry.upstreamModel, "upstream-one");
  assert.equal(entry.keyIndex, 0);
  assert.equal(entry.outcome, "success");
  assert.equal(entry.status, 200);
  assert.equal(typeof entry.latencyMs, "number");
  assert.deepEqual(entry.tokens, { prompt: 12, completion: 3, total: 15, cacheRead: 8 });
  assert.equal(entry.attempts.length, 1);
  assert.equal(entry.attempts[0].status, 200);
  const filtered = await app.inject({ method: "GET", url: "/admin/audit?outcome=client_error", headers: authorization });
  assert.equal(filtered.json().data.length, 0);
  const reset = await app.inject({ method: "POST", url: "/admin/audit/reset", headers: authorization });
  assert.equal(reset.statusCode, 200);
  const empty = await app.inject({ method: "GET", url: "/admin/audit", headers: authorization });
  assert.equal(empty.json().data.length, 0);
  await app.close();
});

test("proxy jobs run in the background and report status", async () => {
  const settings = configuration();
  settings.proxies = ["1.2.3.4:8080"];
  const app = await buildApp(storeFor(settings), { logger: false });
  const started = await app.inject({ method: "POST", url: "/admin/proxies/check", headers: authorization });
  assert.equal(started.statusCode, 202);
  assert.equal(started.json().state, "running");
  const busy = await app.inject({ method: "POST", url: "/admin/proxies/check", headers: authorization });
  assert.equal(busy.statusCode, 409);
  let job: any = null;
  await waitFor(async () => {
    const response = await app.inject({ method: "GET", url: "/admin/proxies/jobs", headers: authorization });
    job = response.json().check;
    return job.state !== "running";
  }, 15_000);
  assert.equal(job.state, "success");
  assert.equal(job.result.proxies.length, 1);
  assert.equal(job.result.alive + job.result.dead, 1);
  const listed = await app.inject({ method: "GET", url: "/admin/proxies", headers: authorization });
  assert.equal(listed.json().jobs.check.state, "success");
  assert.equal(listed.json().autoMint.providerConfigured, false);
  assert.equal(listed.json().autoMint.enabled, true);
  await app.close();
});

test("auto-mint state is exposed and can be turned off per provider", async () => {
  const settings = configuration();
  settings.providers.hanzo = { enabled: true, baseUrl: "https://api.hanzo.ai/v1", apiKey: "hanzo-secret", authHeader: "Bearer", autoMint: false };
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, autoMint: false });
  const listed = await app.inject({ method: "GET", url: "/admin/proxies", headers: authorization });
  assert.equal(listed.json().autoMint.enabled, false);
  assert.equal(listed.json().autoMint.providerConfigured, true);
  assert.equal(listed.json().autoMint.providerAutoMint, false);
  assert.equal(store.get().providers.hanzo.autoMint, false);
  const invalid = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: {
    revision: 1, providers: { hanzo: { autoMint: "yes" } }
  } });
  assert.equal(invalid.statusCode, 400);
  await app.close();
});

test("repeated chat histories are stored as message deltas and read back complete", async () => {
  const { stat } = await import("node:fs/promises");
  const { getConversation } = await import("../src/conversations.js");
  await clearConversations();
  // Two agents: long tool results are repeated verbatim across steps, like a real agent loop.
  const big = "x".repeat(12000);
  const system = { role: "system", content: "You are a helpful agent. " + "rules ".repeat(400) };
  const user = { role: "user", content: "do the task" };
  const step = (n: number) => [
    { role: "assistant", content: null, tool_calls: [{ id: `c${n}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `file-${n}.txt` }) } }] },
    { role: "tool", tool_call_id: `c${n}`, content: `result ${n}: ` + big }
  ];
  const make = (id: string, messages: unknown[]) => ({
    id, at: new Date().toISOString(), endpoint: "chat/completions", model: "agent", provider: "unorouter",
    upstreamModel: "agent-upstream", stream: false, status: 200, durationMs: 1, messages, response: { content: "done " + id }
  });
  // Conversation A: system + user + 3 steps (8 messages), saved in full.
  const a = [system, user, ...step(1), ...step(2), ...step(3)];
  await recordConversation(make("delta-a", a));
  // Conversation B: same 8 messages plus step 4 -> stored as delta (only 2 new messages).
  const b = [...a, ...step(4)];
  await recordConversation(make("delta-b", b));
  // Conversation C: same 10 messages as B plus step 5 -> delta on top of delta.
  const c = [...b, ...step(5)];
  await recordConversation(make("delta-c", c));
  await flushConversationWrites();
  const file = process.env.AI_PROXY_CONVERSATIONS_FILE as string;
  const raw = await readFile(file, "utf8");
  const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].messagesBase, undefined, "first conversation is stored in full");
  assert.deepEqual(lines[1].messagesBase, { id: "delta-a", count: 8 });
  assert.equal(lines[1].messages.length, 2, "only the new messages are stored");
  assert.equal(lines[2].messagesBase.count, 2 + 8, "third conversation reuses a checkpoint prefix");
  assert.ok(Buffer.byteLength(raw) < Buffer.byteLength(JSON.stringify(a)) * 2.2, `delta storage should stay small (got ${Buffer.byteLength(raw)} bytes for 3 full histories of ${Buffer.byteLength(JSON.stringify(c))} bytes)`);
  // Reading merges the delta chain back to the full message list.
  const readA = await getConversation("delta-a");
  const readB = await getConversation("delta-b");
  const readC = await getConversation("delta-c");
  assert.deepEqual(readA?.messages, a);
  assert.deepEqual(readB?.messages, b);
  assert.deepEqual(readC?.messages, c);
  assert.equal(readC?.messagesBase, undefined);
  // List summaries still report the full message count and preview.
  const listed = await listConversations(10, 0);
  assert.deepEqual(listed.conversations.map((row) => row.messageCount).sort((x, y) => x - y), [8, 10, 12]);
  // Archiving expands deltas so the snapshot is standalone JSONL.
  const snapshot = join(temporaryDirectory, `delta-snap-${crypto.randomUUID()}.jsonl`);
  const { takeOldestConversations } = await import("../src/conversations.js");
  const taken = await takeOldestConversations(2, snapshot);
  assert.equal(taken?.count, 2);
  const snapshotLines = (await readFile(snapshot, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(snapshotLines.length, 2);
  assert.equal(snapshotLines[1].messagesBase, undefined, "snapshot rows have no delta pointer");
  assert.deepEqual(snapshotLines[1].messages, b, "snapshot keeps the full second conversation");
  // The kept third conversation was a delta on taken rows: it stays complete after the take.
  const keptC = await getConversation("delta-c");
  assert.deepEqual(keptC?.messages, c, "kept delta rows are materialized when their base is archived");
  await clearConversations();
  void stat;
});

test("stored conversations cap oversized message lists instead of exhausting the heap", async () => {
  const { stat } = await import("node:fs/promises");
  await clearConversations();
  const big = "y".repeat(4000);
  const messages = Array.from({ length: 400 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `${index}: ${big}`
  }));
  const fullSize = Buffer.byteLength(JSON.stringify(messages));
  assert.ok(fullSize > 1024 * 1024, `fixture should be a megabyte-scale history, got ${fullSize}`);
  await recordConversation({
    id: "capped-1", at: new Date().toISOString(), endpoint: "chat/completions", model: "agent", provider: "unorouter",
    upstreamModel: "agent-upstream", stream: false, status: 200, durationMs: 1, messages, response: { content: "done" }
  });
  await flushConversationWrites();
  const file = process.env.AI_PROXY_CONVERSATIONS_FILE as string;
  const info = await stat(file);
  const raw = await readFile(file, "utf8");
  assert.ok(raw.length < 512 * 1024, `stored record should be capped, got ${raw.length} bytes for a ${fullSize} byte history`);
  assert.ok(info.size < 512 * 1024);
  const stored = JSON.parse(raw.trim()) as { messages: unknown[] };
  assert.equal(Array.isArray(stored.messages), true);
  assert.ok(stored.messages.length > 0 && stored.messages.length <= messages.length);
  // The newest message survives in outline form so the log stays useful.
  const lastStored = stored.messages[stored.messages.length - 1] as { role?: string; content?: string };
  assert.equal(lastStored.role, "assistant");
  assert.ok(lastStored.content && lastStored.content.includes("399:"));
  // The stored row is still listed with a sane preview.
  const page = await listConversations(10, 0);
  const row = page.conversations.find((c) => c.id === "capped-1");
  assert.ok(row);
  assert.ok(row!.preview.length <= 160);
  await clearConversations();
});

test("batch roll-up archives the oldest 100 conversations as 00001.jsonl", async () => {
  await clearConversations();
  const rollRoot = join(temporaryDirectory, `roll-${crypto.randomUUID()}`);
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.huggingFace = { repoId: "alice/chats", path: "conversations.jsonl", private: true, create: true, token: "hf_roll_secret" };
  const uploaded: Array<{ url: string; body: any }> = [];
  const fetchImpl = async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/preupload/")) uploaded.push({ url, body: JSON.parse(String(init?.body)) });
    if (url.endsWith("/api/repos/create")) return new Response(JSON.stringify({ url: "https://huggingface.co/datasets/alice/chats" }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: JSON.parse(String(init?.body)).files[0].path, uploadMode: "regular" }] }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/commit/")) return new Response(JSON.stringify({ commitOid: "abc123" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl, rollRoot: () => rollRoot, autoRoll: false });
  // Directly check the boundary: 99 conversations must not archive, the 100th must.
  const exporter = new HuggingFaceExporter({
    getSettings: () => storeFor(settings).get(),
    fetchImpl,
    rollRoot: () => rollRoot,
    conversationsFile: () => process.env.AI_PROXY_CONVERSATIONS_FILE as string
  });
  for (let index = 0; index < 99; index += 1) {
    await recordConversation({
      id: `roll-${index}`, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: `message ${index}` }], response: { content: "reply" }
    });
  }
  await flushConversationWrites();
  await exporter.maybeRoll(settings.huggingFace, "hf_roll_secret");
  assert.equal(uploaded.length, 0);
  assert.equal((await listConversations(1, 0)).total, 99);
  await recordConversation({
    id: "roll-99", at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
    upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
    messages: [{ role: "user", content: "message 99" }], response: { content: "reply" }
  });
  await flushConversationWrites();
  await exporter.maybeRoll(settings.huggingFace, "hf_roll_secret");
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].body.files[0].path, "00001.jsonl");
  const archived = await readFile(join(rollRoot, "00001.jsonl"), "utf8");
  assert.equal(archived.trim().split("\n").length, 100);
  assert.equal(archived.includes("\"roll-0\""), true);
  assert.equal(archived.includes("\"roll-99\""), true);
  assert.equal((await listConversations(1, 0)).total, 0);
  const config = await app.inject({ method: "GET", url: "/admin/export/huggingface", headers: authorization });
  assert.equal(config.json().roll.batch, 100);
  assert.equal(config.json().roll.archived, 1);
  assert.equal(config.json().roll.enabled, true);
  await app.close();
});

test("a conversation line spanning the 1 MB scan boundary is archived intact", async () => {
  const { takeOldestConversations } = await import("../src/conversations.js");
  await clearConversations();
  const file = process.env.AI_PROXY_CONVERSATIONS_FILE as string;
  // A first record just under the scan chunk, then one huge record that must
  // cross the 1 MB boundary the scanner reads in.
  const pad = "a".repeat(1024 * 1024 - 600);
  const big = "b".repeat(1024 * 1024 + 4096);
  const make = (id: string, content: string) => ({
    id, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
    upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
    messages: [{ role: "user", content }], response: { content: "reply" }
  });
  await writeFile(file, `${JSON.stringify(make("pad-1", pad))}\n${JSON.stringify(make("span-2", big))}\n`, "utf8");
  const snapshot = join(temporaryDirectory, `boundary-${crypto.randomUUID()}.jsonl`);
  const taken = await takeOldestConversations(2, snapshot);
  assert.equal(taken?.count, 2);
  const rows = (await readFile(snapshot, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].id, "span-2");
  assert.equal(rows[1].messages[0].content.length, big.length, "the long record survives the chunk boundary");
  await clearConversations();
});

test("a failed roll-up upload puts the archived conversations back", async () => {
  await clearConversations();
  const rollRoot = join(temporaryDirectory, `roll-fail-${crypto.randomUUID()}`);
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const fetchImpl = async (input: any) => {
    const url = String(input);
    if (url.endsWith("/api/repos/create")) return new Response(JSON.stringify({ url: "https://huggingface.co/datasets/alice/chats" }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "regular" }] }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error("hub unavailable");
  };
  const exporter = new HuggingFaceExporter({
    getSettings: () => storeFor(settings).get(),
    fetchImpl,
    rollRoot: () => rollRoot,
    conversationsFile: () => process.env.AI_PROXY_CONVERSATIONS_FILE as string
  });
  for (let index = 0; index < 1000; index += 1) {
    await recordConversation({
      id: `fail-${index}`, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: `message ${index}` }], response: { content: "reply" }
    });
  }
  await flushConversationWrites();
  await assert.rejects(() => exporter.maybeRoll({ repoId: "alice/chats", path: "conversations.jsonl", private: true, create: true, token: "t" }, "t"), /hub unavailable/);
  assert.equal((await listConversations(1, 0)).total, 1000);
  const restored = await getConversationFromModule("fail-0");
  assert.equal(restored?.messages[0].content, "message 0");
  await clearConversations();
});

test("a Hanzo allowance route that asks for a principal does not mark every key spent", async () => {
  const { refreshKeyStatus, healthyKeyCount } = await import("../src/proxy-pool.js");
  const originalFetch = globalThis.fetch;
  const state: any = { proxies: {}, keys: {} };
  globalThis.fetch = (async () => new Response(JSON.stringify({ detail: "a validated principal is required: send Authorization: Bearer <API key>", status: 401 }), { status: 401, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    await refreshKeyStatus(["key-a", "key-b"], state);
    assert.equal(healthyKeyCount(["key-a", "key-b"], state), 2);
    assert.equal(state.keys["key-a"].spent, undefined);
    // A genuine per-key rejection still marks the key spent.
    globalThis.fetch = (async () => new Response(JSON.stringify({ detail: "invalid api key" }), { status: 401 })) as typeof fetch;
    await refreshKeyStatus(["key-c"], state);
    assert.equal(state.keys["key-c"].spent, true);
    assert.equal(healthyKeyCount(["key-c"], state), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the dashboard script signs in and renders without runtime errors", async () => {
  const { readFile } = await import("node:fs/promises");
  const vm = await import("node:vm");
  const source = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
  const elements = new Map<string, any>();
  const makeElement = (): any => ({
    hidden: false, value: "", textContent: "", innerHTML: "", dataset: {}, style: {}, checked: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; }, closest() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, remove() {}, reset() {}, focus() {},
    insertAdjacentHTML() {}, after() {}, before() {}, matches() { return false; }
  });
  const memory = () => { const map = new Map<string, string>(); return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, String(value)); }, removeItem: (key: string) => { map.delete(key); } }; };
  const settingsPayload = {
    revision: 1,
    server: { host: "127.0.0.1", port: 8787, timeoutMs: 120000, hasProxyApiKey: true },
    providers: { hanzo: { enabled: true, baseUrl: "https://api.hanzo.ai/v1", authHeader: "Bearer", hasApiKey: true, apiKeyCount: 2, keyStates: [
      { index: 0, disabled: false, usage: { rpm: 1, rpd: 2, tpd: 30 }, cache: { cacheRead: 5, cacheWrite: 1 } },
      { index: 1, disabled: true, reason: "expired", source: "auto", disabledAt: new Date().toISOString() }
    ] } },
    models: { "hanzo/zen": [{ provider: "hanzo", model: "hanzo/zen", enabled: true }] },
    proxies: [],
    usage: { providers: {}, models: {}, cache: { providers: {}, models: {} } }
  };
  const statusPayload = { hanzo: { name: "hanzo", enabled: true, state: "unknown", keys: { saved: 2, enabled: 1, disabled: 1, cooling: 0 }, disabledKeys: { indexes: [1], count: 1, auto: 1, manual: 0 } } };
  const document = {
    documentElement: { dataset: {} }, body: makeElement(), hidden: false,
    querySelector(selector: string) { if (!selector.startsWith("#")) return null; const id = selector.slice(1); if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); },
    querySelectorAll() { return []; }, addEventListener() {}, createElement() { return makeElement(); }
  };
  const fetchStub = async (url: unknown) => {
    const text = String(url);
    const body = text.includes("/admin/settings") ? settingsPayload : text.includes("/admin/status") ? statusPayload : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  const sandbox: Record<string, unknown> = {
    document, window: { addEventListener() {} }, sessionStorage: (() => { const s = memory(); s.setItem("relay_proxy_key", "k"); return s; })(), localStorage: memory(),
    CSS: { escape: (value: string) => value }, location: { hash: "", reload() {} }, history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => undefined } }, fetch: fetchStub,
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, confirm: () => true,
    HTMLDetailsElement: class {}, console, Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, Promise, Error, RegExp
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: "admin.js" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(elements.get("login-view")?.hidden, true, "login view should hide after sign-in");
  assert.equal(elements.get("dashboard")?.hidden, false, "dashboard should show after sign-in");
  assert.equal(elements.get("login-error")?.textContent || "", "", "no sign-in error should be shown");
  assert.equal(elements.get("stat-keys")?.textContent, "2 / 1 off");
  assert.match(String(elements.get("overview-disabled")?.textContent), /1 key disabled right now: Hanzo|hanzo/);
});

test("LFS network failures are wrapped with stage and cause, and the upload token is never echoed", async () => {
  const { uploadFiles } = await import("../src/hfnode.js");
  const file = join(temporaryDirectory, `lfs-fail-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "{\"a\":1}\n".repeat(10), "utf8");
  const cause = Object.assign(new Error("getaddrinfo ENOTFOUND cdn-lfs.hf.co"), { code: "ENOTFOUND" });
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "lfs" }] }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/info/lfs/objects/batch")) return new Response(JSON.stringify({ objects: [{ actions: { upload: { href: "https://cdn-lfs.example/upload/abc?token=secret", header: {} } } }] }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://cdn-lfs.example/")) throw new TypeError("fetch failed", { cause });
    throw new Error(`unexpected: ${url}`);
  }) as unknown as typeof fetch;
  const client = new HubClient({ endpoint: "https://huggingface.co", token: "hf_secret_token", fetchImpl, retries: 0 });
  await assert.rejects(
    () => uploadFiles({ client, repoId: "alice/chats", files: [{ local: file, path: "00001.jsonl" }], commitMessage: "t" }),
    (error: any) => {
      assert.equal(error.name, "HubError");
      assert.match(error.message, /LFS upload \(PUT cdn-lfs\.example\) failed/);
      assert.match(error.message, /ENOTFOUND/);
      assert.equal(error.message.includes("secret_token"), false);
      assert.equal(error.url, "https://cdn-lfs.example/upload/abc");
      assert.equal(error.code, "ENOTFOUND");
      assert.equal(error.stage, "LFS upload (PUT cdn-lfs.example)");
      return true;
    }
  );
});

test("multipart LFS upload sends auth, size and type headers and checks the etag", async () => {
  const { uploadFiles } = await import("../src/hfnode.js");
  const file = join(temporaryDirectory, `lfs-part-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "abcdef", "utf8");
  const parts: Array<{ url: string; headers: Record<string, string>; bytes: number }> = [];
  let completionBody: any = null;
  let verifyCalls = 0;
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "lfs" }] }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/info/lfs/objects/batch")) {
      return new Response(JSON.stringify({ objects: [{ actions: { upload: { href: "https://cdn.example/lfs/complete", header: { Authorization: "LFS-AUTH", chunk_size: "4", "0": "https://cdn.example/part/0", "1": "https://cdn.example/part/1" } }, verify: { href: "https://huggingface.co/datasets/alice/chats.git/info/lfs/objects/verify" } } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/info/lfs/objects/verify")) {
      verifyCalls += 1;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.oid.length, 64);
      assert.equal(body.size, 6);
      return new Response("OK", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url.startsWith("https://cdn.example/part/")) {
      if (init?.headers && !(init.headers instanceof Headers) && Object.keys(init.headers).some((key) => key.toLowerCase() === "content-length")) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("invalid content-length header"), { code: "UND_ERR_INVALID_ARG" }) });
      }
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; });
      const bytes = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
      parts.push({ url, headers, bytes });
      return new Response("", { status: 200, headers: { etag: `"etag-${url.slice(-1)}"` } });
    }
    if (url === "https://cdn.example/lfs/complete") {
      completionBody = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "LFS-AUTH");
      return new Response("", { status: 200 });
    }
    if (url.includes("/commit/")) return new Response(JSON.stringify({ commitOid: "deadbeef" }), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected: ${url}`);
  }) as unknown as typeof fetch;
  const client = new HubClient({ endpoint: "https://huggingface.co", token: "t", fetchImpl, retries: 0 });
  const result = await uploadFiles({ client, repoId: "alice/chats", files: [{ local: file, path: "00001.jsonl" }], commitMessage: "t" });
  assert.equal(result.count, 1);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((part) => part.bytes), [4, 2]);
  for (const part of parts) {
    assert.equal(part.headers.authorization, "LFS-AUTH");
    assert.equal(part.headers["content-type"], "application/octet-stream");
    assert.equal(part.headers["content-length"], undefined);
    assert.equal(part.headers["transfer-encoding"], undefined);
  }
  assert.deepEqual(completionBody.parts, [{ partNumber: 1, etag: "\"etag-0\"" }, { partNumber: 2, etag: "\"etag-1\"" }]);
  assert.equal(verifyCalls, 1, "multipart uploads are verified too, and the plain-text OK body is accepted");
});

test("listFiles follows pagination links", async () => {
  const pages: string[] = [];
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    pages.push(url);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer tok");
    if (!url.includes("cursor=2")) {
      return new Response(JSON.stringify([{ path: "00001.jsonl" }, { path: "00002.jsonl" }]), { status: 200, headers: { "content-type": "application/json", link: '<https://huggingface.co/api/datasets/alice/chats/tree/main?recursive=true&cursor=2>; rel="next"' } });
    }
    return new Response(JSON.stringify([{ path: "archive/00003.jsonl" }, { nope: true }]), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = new HubClient({ endpoint: "https://huggingface.co", token: "tok", fetchImpl, retries: 0 });
  const files = await client.listFiles("alice/chats");
  assert.equal(pages.length, 2);
  assert.deepEqual(files, ["00001.jsonl", "00002.jsonl", "archive/00003.jsonl"]);
});

test("a skipped or ignored archive upload is treated as a failure and restores the batch", async () => {
  await clearConversations();
  const rollRoot = join(temporaryDirectory, `roll-skip-${crypto.randomUUID()}`);
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.huggingFace = { repoId: "alice/chats", path: "conversations.jsonl", private: true, create: false, token: "hf_skip_secret" };
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/api/repos/create")) return new Response(JSON.stringify({ url: "https://huggingface.co/datasets/alice/chats" }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "regular", shouldIgnore: true }] }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const exporter = new HuggingFaceExporter({
    getSettings: () => storeFor(settings).get(),
    fetchImpl,
    rollRoot: () => rollRoot,
    conversationsFile: () => process.env.AI_PROXY_CONVERSATIONS_FILE as string
  });
  for (let index = 0; index < 5; index += 1) {
    await recordConversation({
      id: `skip-${index}`, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: `message ${index}` }], response: { content: "reply" }
    });
  }
  await flushConversationWrites();
  const previous = process.env.AI_PROXY_HF_ROLL_SIZE;
  process.env.AI_PROXY_HF_ROLL_SIZE = "5";
  try {
    await assert.rejects(() => exporter.maybeRoll(), /ignored the archive file/);
  } finally {
    if (previous === undefined) delete process.env.AI_PROXY_HF_ROLL_SIZE;
    else process.env.AI_PROXY_HF_ROLL_SIZE = previous;
  }
  assert.equal((await listConversations(1, 0)).total, 5, "the batch must be restored to the active log");
  assert.deepEqual(await readdir(rollRoot).catch(() => []), [], "no numbered or pending snapshot should be left behind");
  await clearConversations();
});

test("concurrent roll-up calls run once and the second reports busy", async () => {
  await clearConversations();
  const rollRoot = join(temporaryDirectory, `roll-race-${crypto.randomUUID()}`);
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let uploads = 0;
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/api/repos/create")) return new Response(JSON.stringify({ url: "https://huggingface.co/datasets/alice/chats" }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/tree/main")) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/preupload/")) { uploads += 1; return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "regular" }] }), { status: 200, headers: { "content-type": "application/json" } }); }
    if (url.includes("/commit/")) return new Response(JSON.stringify({ commitOid: "abc123" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const exporter = new HuggingFaceExporter({
    getSettings: () => storeFor(settings).get(),
    fetchImpl,
    rollRoot: () => rollRoot,
    conversationsFile: () => process.env.AI_PROXY_CONVERSATIONS_FILE as string
  });
  for (let index = 0; index < 4; index += 1) {
    await recordConversation({
      id: `race-${index}`, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: `message ${index}` }], response: { content: "reply" }
    });
  }
  await flushConversationWrites();
  const previous = process.env.AI_PROXY_HF_ROLL_SIZE;
  process.env.AI_PROXY_HF_ROLL_SIZE = "4";
  try {
    const [first, second] = await Promise.all([
      exporter.maybeRoll({ repoId: "alice/chats", path: "conversations.jsonl", private: true, create: true, token: "t" }, "t"),
      exporter.maybeRoll({ repoId: "alice/chats", path: "conversations.jsonl", private: true, create: true, token: "t" }, "t")
    ]);
    assert.equal(first.rolled, true);
    assert.equal(second.rolled, false);
    assert.equal(second.reason, "busy");
    assert.equal(uploads, 1);
    assert.deepEqual((await readdir(rollRoot)).sort(), ["00001.jsonl"]);
  } finally {
    if (previous === undefined) delete process.env.AI_PROXY_HF_ROLL_SIZE;
    else process.env.AI_PROXY_HF_ROLL_SIZE = previous;
  }
  await clearConversations();
});

test("a later Save changes still works after the Hugging Face settings were saved", async () => {
  const store = storeFor();
  const app = await buildApp(store, { logger: false, autoMint: false, proxyChecker: false });
  const before = await app.inject({ method: "GET", url: "/admin/settings", headers: authorization });
  const revision = before.json().revision;
  const hf = await app.inject({
    method: "PUT", url: "/admin/export/huggingface", headers: authorization,
    payload: { repoId: "alice/relay-chats", token: "" }
  });
  assert.equal(hf.statusCode, 200);
  assert.equal(hf.json().revision, revision + 1);
  assert.equal(hf.json().tokenSource, "none");
  const save = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: hf.json().revision, server: { timeoutMs: 60000 } } });
  assert.equal(save.statusCode, 200);
  const revisionCheck = await app.inject({ method: "GET", url: "/admin/revision", headers: authorization });
  assert.equal(revisionCheck.json().revision, revision + 2);
  // The generic settings route refuses to silently ignore the HF block.
  const ignored = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: revision + 1, huggingFace: { repoId: "alice/other" } } });
  assert.equal(ignored.statusCode, 400);
  // Whitespace in a saved token is rejected; empty clears it.
  const spaced = await app.inject({ method: "PUT", url: "/admin/export/huggingface", headers: authorization, payload: { repoId: "alice/relay-chats", token: "hf_bad token" } });
  assert.equal(spaced.statusCode, 400);
  await app.close();
});

test("LFS single and multipart PUTs use the real fetch wire path without a manual content-length", async () => {
  const { uploadFiles } = await import("../src/hfnode.js");
  const http = await import("node:http");
  // Importing the app's pool module pulls in undici v8, which is what makes strict
  // content-length validation active in production.
  await import("../src/proxy-pool.js");
  const file = join(temporaryDirectory, `lfs-wire-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "0123456789", "utf8");
  const seen: Array<{ method: string; url: string; cl?: string; te?: string; bytes: number }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method || "", url: req.url || "", cl: req.headers["content-length"], te: req.headers["transfer-encoding"], bytes: Buffer.concat(chunks).length });
      const part = /part\/(\d+)/.exec(req.url || "");
      res.writeHead(200, part ? { etag: `"etag-${part[1]}"` } : { "content-type": "application/json" });
      res.end(part ? "" : JSON.stringify({ commitOid: "real-wire" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const mode of ["single", "multipart"] as const) {
      seen.length = 0;
      const fetchImpl = (async (input: any, init?: any) => {
        const url = String(input);
        if (url.startsWith(base)) return fetch(url, init);
        if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "lfs" }] }), { status: 200, headers: { "content-type": "application/json" } });
        if (url.includes("/info/lfs/objects/batch")) {
          const upload = mode === "single"
            ? { href: `${base}/single`, header: { Authorization: "LFS-AUTH" } }
            : { href: `${base}/complete`, header: { Authorization: "LFS-AUTH", chunk_size: "4", "0": `${base}/part/0`, "1": `${base}/part/1`, "2": `${base}/part/2` } };
          return new Response(JSON.stringify({ objects: [{ actions: { upload } }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/commit/")) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        throw new Error(`unexpected ${url}`);
      }) as unknown as typeof fetch;
      const client = new HubClient({ endpoint: "https://huggingface.co", token: "t", fetchImpl, retries: 0 });
      const result = await uploadFiles({ client, repoId: "alice/chats", files: [{ local: file, path: "00001.jsonl" }], commitMessage: "t" });
      assert.equal(result.count, 1, `${mode} upload should succeed over the real fetch wire path`);
      const transfers = seen.filter((entry) => entry.method === "PUT" || entry.url === "/complete");
      assert.ok(transfers.length >= 1);
      for (const entry of transfers) {
        assert.equal(entry.te, undefined, `${mode} ${entry.url} must not be chunked`);
        assert.ok(Number(entry.cl) > 0, `${mode} ${entry.url} must carry a content-length`);
      }
      if (mode === "multipart") assert.deepEqual(transfers.filter((entry) => entry.method === "PUT").map((entry) => entry.bytes), [4, 4, 2]);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an LFS verify response with an empty or non-JSON body is accepted", async () => {
  const { uploadFiles } = await import("../src/hfnode.js");
  const file = join(temporaryDirectory, `lfs-verify-${crypto.randomUUID()}.jsonl`);
  await writeFile(file, "y".repeat(2000), "utf8");
  for (const verifyBody of ["", "ok", null]) {
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.includes("/preupload/")) return new Response(JSON.stringify({ files: [{ path: "00001.jsonl", uploadMode: "lfs" }] }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.includes("/info/lfs/objects/batch")) {
        return new Response(JSON.stringify({ objects: [{ actions: { upload: { href: "https://cdn.example/upload" }, verify: { href: "https://huggingface.co/datasets/alice/chats.git/info/lfs/objects/verify" } } }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://cdn.example/upload") return new Response("", { status: 200 });
      if (url.endsWith("/verify")) return verifyBody === null ? new Response(null, { status: 204 }) : new Response(verifyBody, { status: 200 });
      if (url.includes("/commit/")) return new Response(JSON.stringify({ commitOid: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const client = new HubClient({ endpoint: "https://huggingface.co", token: "t", fetchImpl, retries: 0 });
    const result = await uploadFiles({ client, repoId: "alice/chats", files: [{ local: file, path: "00001.jsonl" }], commitMessage: "t" });
    assert.equal(result.count, 1, `verify body ${JSON.stringify(verifyBody)} should be accepted`);
  }
});

test("a manual batch roll reports meaningful status codes and restores on failure", async () => {
  await clearConversations();
  const rollRoot = join(temporaryDirectory, `roll-route-${crypto.randomUUID()}`);
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  settings.huggingFace = { repoId: "alice/chats", path: "conversations.jsonl", private: true, create: false, token: "hf_route_secret" };
  const fetchImpl = (async (input: any) => {
    const url = String(input);
    if (url.includes("/tree/main")) return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    if (url.includes("/preupload/")) return new Response(JSON.stringify({ error: "Invalid credentials" }), { status: 401, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected: ${url}`);
  }) as typeof fetch;
  const store = storeFor(settings);
  const app = await buildApp(store, { logger: false, fetchImpl, rollRoot: () => rollRoot, autoRoll: false, autoMint: false, proxyChecker: false });
  const previous = process.env.AI_PROXY_HF_ROLL_SIZE;
  process.env.AI_PROXY_HF_ROLL_SIZE = "3";
  try {
    // Fewer than a batch: nothing archived, clear message.
    for (let index = 0; index < 2; index += 1) {
      await recordConversation({
        id: `route-${index}`, at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
        upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
        messages: [{ role: "user", content: `message ${index}` }], response: { content: "reply" }
      });
    }
    await flushConversationWrites();
    const nothing = await app.inject({ method: "POST", url: "/admin/export/huggingface/roll", headers: authorization });
    assert.equal(nothing.statusCode, 200);
    assert.equal(nothing.json().archived, 0);
    assert.match(nothing.json().message, /Nothing to archive yet/);
    // Full batch but the Hub rejects the token: 502 upstream auth error, not 400 validation.
    await recordConversation({
      id: "route-2", at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: "message 2" }], response: { content: "reply" }
    });
    await flushConversationWrites();
    const failed = await app.inject({ method: "POST", url: "/admin/export/huggingface/roll", headers: authorization });
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error.type, "upstream_auth_error");
    assert.match(failed.json().error.message, /preupload failed: Hugging Face returned HTTP 401/);
    assert.equal(failed.body.includes("hf_route_secret"), false);
    assert.equal((await listConversations(1, 0)).total, 3, "the batch is restored after the failed upload");
    assert.deepEqual(await readdir(rollRoot).catch(() => []), []);
    // Unconfigured export: clear 400 instead of a misleading success.
    store.get();
    const empty = await app.inject({ method: "PUT", url: "/admin/export/huggingface", headers: authorization, payload: { repoId: "alice/chats", token: "" } });
    assert.equal(empty.statusCode, 200);
    const disabled = await app.inject({ method: "POST", url: "/admin/export/huggingface/roll", headers: authorization });
    assert.equal(disabled.statusCode, 400);
    assert.match(disabled.json().error.message, /token/i);
  } finally {
    if (previous === undefined) delete process.env.AI_PROXY_HF_ROLL_SIZE;
    else process.env.AI_PROXY_HF_ROLL_SIZE = previous;
  }
  await clearConversations();
  await app.close();
});

test("an invalid HF_ENDPOINT is rejected with a configuration error", async () => {
  const settings = configuration();
  settings.huggingFace = { repoId: "alice/chats", path: "conversations.jsonl", private: true, create: true, token: "t" };
  const previous = process.env.HF_ENDPOINT;
  const previousSize = process.env.AI_PROXY_HF_ROLL_SIZE;
  process.env.HF_ENDPOINT = "ftp://not-http";
  process.env.AI_PROXY_HF_ROLL_SIZE = "1";
  try {
    await clearConversations();
    await recordConversation({
      id: "endpoint-0", at: new Date().toISOString(), endpoint: "chat/completions", model: "demo", provider: "unorouter",
      upstreamModel: "upstream-one", stream: false, status: 200, durationMs: 1,
      messages: [{ role: "user", content: "hi" }], response: { content: "reply" }
    });
    await flushConversationWrites();
    const exporter = new HuggingFaceExporter({ getSettings: () => storeFor(settings).get(), fetchImpl: (async () => new Response("{}")) as typeof fetch, rollRoot: () => join(temporaryDirectory, "unused") });
    await assert.rejects(() => exporter.maybeRoll(), /HF_ENDPOINT must be an http\(s\) URL/);
  } finally {
    await clearConversations();
    if (previous === undefined) delete process.env.HF_ENDPOINT;
    else process.env.HF_ENDPOINT = previous;
    if (previousSize === undefined) delete process.env.AI_PROXY_HF_ROLL_SIZE;
    else process.env.AI_PROXY_HF_ROLL_SIZE = previousSize;
  }
});

test("the continuous proxy checker sweeps due proxies and keeps state fresh", async () => {
  const stateFile = join(temporaryDirectory, `pool-state-${crypto.randomUUID()}.json`);
  const previousState = process.env.AI_PROXY_POOL_STATE;
  process.env.AI_PROXY_POOL_STATE = stateFile;
  const settings = configuration();
  settings.proxies = ["127.0.0.1:9"];
  const app = await buildApp(storeFor(settings), { logger: false, autoMint: false, proxyCheckerIntervalMs: 40, proxyCheckerAliveTtlMs: 60_000, proxyCheckerDeadTtlMs: 120_000, proxyCheckerConcurrency: 1 });
  try {
    let info: any = null;
    await waitFor(async () => {
      const response = await app.inject({ method: "GET", url: "/admin/proxies", headers: authorization });
      info = response.json();
      return info.checker?.lastFinishedAt && info.state?.proxies?.["127.0.0.1:9"]?.checkedAt;
    }, 10_000);
    assert.equal(info.checker.enabled, true);
    assert.equal(info.checker.running, false);
    assert.equal(typeof info.state.proxies["127.0.0.1:9"].alive, "boolean");
    assert.equal(info.checker.lastChecked, 1);
    const stored = JSON.parse(await readFile(stateFile, "utf8"));
    assert.ok(stored.proxies["127.0.0.1:9"].checkedAt);
    // Fresh entries are not checked again until their TTL expires.
    const checkedAt = stored.proxies["127.0.0.1:9"].checkedAt;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const later = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(later.proxies["127.0.0.1:9"].checkedAt, checkedAt);
  } finally {
    await app.close();
    if (previousState === undefined) delete process.env.AI_PROXY_POOL_STATE;
    else process.env.AI_PROXY_POOL_STATE = previousState;
  }
});

test("the dashboard renders and saves the no-log toggle", async () => {
  const { readFile } = await import("node:fs/promises");
  const vm = await import("node:vm");
  const source = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
  const elements = new Map<string, any>();
  const listeners = new Map<string, Record<string, Function>>();
  const makeElement = (id = ""): any => ({
    hidden: false, value: "", textContent: "", innerHTML: "", dataset: {}, style: {}, checked: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type: string, handler: Function) { if (!listeners.has(id)) listeners.set(id, {}); listeners.get(id)![type] = handler; },
    removeEventListener() {}, setAttribute() {}, getAttribute() { return null; }, closest() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, remove() {}, reset() {}, focus() {},
    insertAdjacentHTML() {}, after() {}, before() {}, matches() { return false; }
  });
  const memory = () => { const map = new Map<string, string>(); return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, String(value)); }, removeItem: (key: string) => { map.delete(key); } }; };
  const settingsPayload = {
    revision: 1,
    server: { host: "127.0.0.1", port: 8787, timeoutMs: 120000, hasProxyApiKey: true, logConversations: false },
    providers: {}, models: {}, proxies: [],
    usage: { providers: {}, models: {}, cache: { providers: {}, models: {} } }
  };
  const document = {
    documentElement: { dataset: {} }, body: makeElement(), hidden: false,
    querySelector(selector: string) { if (!selector.startsWith("#")) return null; const id = selector.slice(1); if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); },
    querySelectorAll() { return []; }, addEventListener() {}, createElement() { return makeElement(); }
  };
  let savedBody: any = null;
  const fetchStub = async (url: unknown, init?: any) => {
    const text = String(url);
    if (init?.method === "PUT" && text.includes("/admin/settings")) savedBody = JSON.parse(init.body);
    const body = text.includes("/admin/settings") ? settingsPayload : text.includes("/admin/conversations") ? { total: 0, conversations: [] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  const sandbox: Record<string, unknown> = {
    document, window: { addEventListener() {} }, sessionStorage: (() => { const s = memory(); s.setItem("relay_proxy_key", "k"); return s; })(), localStorage: memory(),
    CSS: { escape: (value: string) => value }, location: { hash: "#settings", reload() {} }, history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => undefined } }, fetch: fetchStub,
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, confirm: () => true,
    HTMLDetailsElement: class {}, console, Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, Promise, Error, RegExp
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: "admin.js" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(elements.get("server-log-conversations")?.checked, false, "saved off state renders on the toggle");
  elements.get("server-log-conversations").checked = true;
  await listeners.get("save-settings")?.click?.();
  assert.equal(savedBody?.server?.logConversations, true, "the toggle value is sent on save");
});

test("the active request registry adds, updates, snapshots and removes", () => {
  const registry = new ActiveRequestRegistry();
  const id = registry.add({ endpoint: "/v1/chat/completions", model: "demo", streaming: true });
  assert.match(id, /^req_[0-9a-f]{8}$/);
  assert.equal(maskedKeyLabel("abc", 0), "key 1", "a short key is never shown in full");
  const key = maskedKeyLabel("sk-secret-key-1234", 1);
  assert.equal(key, "key 2 · …1234");
  registry.update(id, { provider: "unorouter", routeModel: "upstream-one", key, attempt: 2 });
  const snapshot = registry.snapshot(Date.now() + 1500);
  assert.equal(snapshot.count, 1);
  const entry = snapshot.requests[0];
  assert.equal(entry.id, id);
  assert.equal(entry.endpoint, "/v1/chat/completions");
  assert.equal(entry.model, "demo");
  assert.equal(entry.provider, "unorouter");
  assert.equal(entry.routeModel, "upstream-one");
  assert.equal(entry.streaming, true);
  assert.equal(entry.attempt, 2);
  assert.equal(entry.key, key);
  assert.equal(entry.key?.includes("sk-secret"), false);
  assert.ok(entry.durationSeconds >= 1.4 && entry.durationSeconds <= 1.6, `unexpected duration ${entry.durationSeconds}`);
  registry.remove(id);
  assert.deepEqual(registry.snapshot(), { count: 0, requests: [] });
});

test("the active request endpoint is behind auth and empty when idle", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  assert.equal((await app.inject({ method: "GET", url: "/admin/active" })).statusCode, 401);
  const response = await app.inject({ method: "GET", url: "/admin/active", headers: authorization });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { count: 0, requests: [] });
  await app.close();
});

test("a running proxy request appears in the live registry without secrets", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    calls += 1;
    await gate;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  } });
  const pending = app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  await waitFor(async () => calls === 1);
  const live = await app.inject({ method: "GET", url: "/admin/active", headers: authorization });
  const snapshot = live.json();
  assert.equal(snapshot.count, 1);
  const entry = snapshot.requests[0];
  assert.match(entry.id, /^req_/);
  assert.equal(entry.endpoint, "/v1/chat/completions");
  assert.equal(entry.model, "demo");
  assert.equal(entry.provider, "unorouter");
  assert.equal(entry.streaming, false);
  assert.equal(entry.attempt, 1);
  assert.ok(entry.durationSeconds >= 0);
  assert.match(entry.key, /^key 1/);
  assert.equal(JSON.stringify(snapshot).includes("unorouter-secret"), false, "the full key is never exposed");
  assert.equal(JSON.stringify(snapshot).includes("Hello"), false, "messages are never stored");
  release?.();
  const done = await pending;
  assert.equal(done.statusCode, 200);
  await waitFor(async () => (await app.inject({ method: "GET", url: "/admin/active", headers: authorization })).json().count === 0);
  await app.close();
});

test("a live registry entry is removed after an upstream error", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async () => {
    throw new Error("network down");
  } });
  const failed = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
  assert.equal(failed.statusCode, 502);
  const live = await app.inject({ method: "GET", url: "/admin/active", headers: authorization });
  assert.equal(live.json().count, 0);
  await app.close();
});

test("a live registry entry is removed when the client disconnects", async () => {
  const settings = configuration();
  settings.models.demo = [settings.models.demo[0]];
  let blocked = true;
  let started = false;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: (_input, init) => {
    started = true;
    if (!blocked) return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new AbortController();
  const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer test-proxy-key", "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
    signal: client.signal
  }).catch(() => undefined);
  await waitFor(async () => started);
  const running = await app.inject({ method: "GET", url: "/admin/active", headers: authorization });
  assert.equal(running.json().count, 1);
  client.abort();
  await pending;
  blocked = false;
  await waitFor(async () => (await app.inject({ method: "GET", url: "/admin/active", headers: authorization })).json().count === 0);
  await app.close();
});

test("the errors view groups rows by provider with counts and an empty state", async () => {
  const { readFile } = await import("node:fs/promises");
  const vm = await import("node:vm");
  const source = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
  const elements = new Map<string, any>();
  const makeElement = (id = ""): any => ({
    hidden: false, value: "", textContent: "", innerHTML: "", dataset: {}, style: {}, checked: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; }, closest() { return null; },
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, remove() {}, reset() {}, focus() {},
    insertAdjacentHTML() {}, after() {}, before() {}, matches() { return false; }
  });
  const memory = () => { const map = new Map<string, string>(); return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, String(value)); }, removeItem: (key: string) => { map.delete(key); } }; };
  const settingsPayload = {
    revision: 1,
    server: { host: "127.0.0.1", port: 8787, timeoutMs: 120000, hasProxyApiKey: true },
    providers: {}, models: {}, proxies: [],
    usage: { providers: {}, models: {}, cache: { providers: {}, models: {} } }
  };
  const document = {
    documentElement: { dataset: {} }, body: makeElement(), hidden: false,
    querySelector(selector: string) { if (!selector.startsWith("#")) return null; const id = selector.slice(1); if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); },
    querySelectorAll() { return []; }, addEventListener() {}, createElement() { return makeElement(); }
  };
  const fetchStub = async (url: unknown) => {
    const text = String(url);
    const body = text.includes("/admin/settings") ? settingsPayload
      : text.includes("/admin/errors") ? { data: [] }
      : text.includes("/admin/conversations") ? { total: 0, conversations: [] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  const sandbox: Record<string, unknown> = {
    document, window: { addEventListener() {} }, sessionStorage: (() => { const s = memory(); s.setItem("relay_proxy_key", "k"); return s; })(), localStorage: memory(),
    CSS: { escape: (value: string) => value }, location: { hash: "#errors", reload() {} }, history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => undefined } }, fetch: fetchStub,
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, confirm: () => true,
    HTMLDetailsElement: class {}, console, Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, Promise, Error, RegExp, TextEncoder
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: "admin.js" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const groupErrors = sandbox.groupErrorsByProvider as (errors: unknown[]) => Array<{ provider: string; errors: Array<{ message: string }> }>;
  const errorGroupsHtml = sandbox.errorGroupsHtml as (errors: unknown[], collapsed?: Set<string>) => string;
  const errors = [
    { status: 500, provider: "alpha", message: "alpha one", timestamp: "2026-01-01T00:00:03Z", model: "m1", path: "/v1/chat/completions" },
    { status: 429, provider: "beta", message: "beta one", timestamp: "2026-01-01T00:00:02Z" },
    { status: 0, message: "no provider", timestamp: "2026-01-01T00:00:01Z" },
    { status: 502, provider: "alpha", message: "alpha two", timestamp: "2026-01-01T00:00:00Z" }
  ];
  const groups = groupErrors(errors);
  // The vm context has its own Array prototype, so compare plain JSON copies.
  assert.deepEqual(JSON.parse(JSON.stringify(groups.map(group => [group.provider, group.errors.length]))), [["alpha", 2], ["beta", 1], ["proxy", 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(groups[0].errors.map(error => error.message))), ["alpha one", "alpha two"], "newest error stays first in a group");
  const html = errorGroupsHtml(errors, new Set(["beta"]));
  assert.match(html, /error-group-count">2 errors</);
  assert.match(html, /error-group-count">1 error</);
  assert.match(html, /aria-expanded="false"[^>]*data-error-provider="beta"/);
  assert.match(html, /data-error-provider="proxy"/);
  assert.match(html, /role="button"/);
  assert.match(html, /log-model mono dim/);
  assert.match(errorGroupsHtml([errors[1]], new Set()), /error-group-count">1 error</);
  const empty = errorGroupsHtml([], new Set());
  assert.match(empty, /No errors logged\./);
  assert.equal(empty.includes("error-group"), false);
});

test("the dashboard never prefills the HF token, hides the clear toggle for env tokens, and surfaces 404s", async () => {
  const { readFile } = await import("node:fs/promises");
  const vm = await import("node:vm");
  const source = await readFile(new URL("../src/admin.js", import.meta.url), "utf8");
  const elements = new Map<string, any>();
  const listeners = new Map<string, Record<string, Function>>();
  const makeElement = (id = ""): any => {
    const element: any = {
      hidden: false, value: "", textContent: "", innerHTML: "", dataset: {}, style: {}, checked: false, disabled: false,
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      addEventListener(type: string, handler: Function) { if (!listeners.has(id)) listeners.set(id, {}); listeners.get(id)![type] = handler; },
      removeEventListener() {}, setAttribute() {}, getAttribute() { return null; }, closest() { return null; },
      querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {}, remove() {}, reset() {}, focus() {},
      insertAdjacentHTML() {}, after() {}, before() {}, matches() { return false; }
    };
    return element;
  };
  const memory = () => { const map = new Map<string, string>(); return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, String(value)); }, removeItem: (key: string) => { map.delete(key); } }; };
  const settingsPayload = { revision: 1, server: { host: "127.0.0.1", port: 8787, timeoutMs: 120000, hasProxyApiKey: true }, providers: {}, models: {}, proxies: [], usage: { providers: {}, models: {}, cache: { providers: {}, models: {} } } };
  const document = {
    documentElement: { dataset: {} }, body: makeElement(), hidden: false,
    querySelector(selector: string) { if (!selector.startsWith("#")) return null; const id = selector.slice(1); if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); },
    querySelectorAll() { return []; }, addEventListener() {}, createElement() { return makeElement(); }
  };
  let hfStatus = 200;
  let hfPayload: any = { repoId: "alice/chats", path: "conversations.jsonl", create: true, private: true, hasToken: true, tokenSource: "env", revision: 5, status: { state: "idle" }, roll: { enabled: true, batch: 1000, archived: 2, pending: 0, state: "idle", prefix: "" } };
  const fetchStub = async (url: unknown, init?: any) => {
    const text = String(url);
    if (text.includes("/admin/export/huggingface")) {
      if (init?.method === "POST") return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, archived: 1, name: "00003.jsonl", message: "Archived one batch of conversations as 00003.jsonl.", roll: hfPayload.roll }), json: async () => ({ ok: true, archived: 1, message: "Archived one batch of conversations as 00003.jsonl.", roll: hfPayload.roll }) };
      const body = hfStatus === 200 ? hfPayload : { error: { message: "Not found." } };
      return { ok: hfStatus === 200, status: hfStatus, text: async () => JSON.stringify(body), json: async () => body };
    }
    const body = text.includes("/admin/settings") ? settingsPayload : text.includes("/admin/conversations") ? { total: 0, conversations: [] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  const sandbox: Record<string, unknown> = {
    document, window: { addEventListener() {} }, sessionStorage: (() => { const s = memory(); s.setItem("relay_proxy_key", "k"); return s; })(), localStorage: memory(),
    CSS: { escape: (value: string) => value }, location: { hash: "#chats", reload() {} }, history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => undefined } }, fetch: fetchStub,
    structuredClone, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, confirm: () => true,
    HTMLDetailsElement: class {}, console, Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, Promise, Error, RegExp
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: "admin.js" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(elements.get("hf-token")?.value, "", "token input is never prefilled");
  assert.match(String(elements.get("hf-token-source")?.textContent), /HF_TOKEN/i);
  assert.equal(elements.get("hf-clear-token-row")?.hidden, true, "env tokens cannot be cleared from the form");
  assert.match(String(elements.get("hf-roll-status")?.textContent), /00001\.jsonl/);
  assert.match(String(elements.get("hf-roll-status")?.textContent), /2 batches archived/);
  // Roll button calls the endpoint and renders the new status.
  await listeners.get("hf-roll")?.click?.();
  assert.match(String(elements.get("hf-roll-status")?.textContent), /Automatic batches/);
  assert.equal(elements.get("hf-roll")?.disabled, false);
  // A 404 from an older server build disables the form with a clear message.
  hfStatus = 404;
  await listeners.get("hf-refresh-missing")?.click?.();
});

test("providers with transport curl use the system curl binary for tests and proxied requests", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const http = await import("node:http");
  if (spawnSync("curl", ["--version"]).status !== 0) {
    t.skip("curl is not installed");
    return;
  }
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization || ""}`);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "GLM-5.3-Flash" }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
      if (body.stream) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "OK from curl" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.server.proxyApiKey = "test-proxy-key";
    settings.providers = {
      "curl-ai": { enabled: true, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "curl-secret", authHeader: "Bearer", transport: "curl" }
    };
    settings.models = { demo: [{ provider: "curl-ai", model: "GLM-5.3-Flash", enabled: true }] };
    const store = new SettingsStore(settings, join(temporaryDirectory, `${crypto.randomUUID()}.json`));
    // The built-in fetch path always fails here; only curl may reach the mock server.
    const app = await buildApp(store, { logger: false, fetchImpl: (async () => { throw new Error("built-in fetch must not be used"); }) as unknown as typeof fetch });

    const tested = await app.inject({ method: "POST", url: "/admin/providers/curl-ai/test", headers: authorization, payload: {} });
    assert.equal(tested.statusCode, 200);
    assert.equal(tested.json().ok, true);
    assert.deepEqual(tested.json().models, ["GLM-5.3-Flash"]);

    const chat = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(chat.statusCode, 200, chat.body);
    assert.equal(chat.json().choices[0].message.content, "OK from curl");

    const stream = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody(true) });
    assert.equal(stream.statusCode, 200, stream.body);
    assert.match(stream.body, /"content":"Hel"/);
    assert.match(stream.body, /"content":"lo"/);
    assert.match(stream.body, /data: \[DONE\]/);

    assert.deepEqual(seen, [
      "GET /v1/models Bearer curl-secret",
      "POST /v1/chat/completions Bearer curl-secret",
      "POST /v1/chat/completions Bearer curl-secret"
    ]);

    const cleared = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: store.revision, providers: { "curl-ai": { transport: null } } } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(store.get().providers["curl-ai"].transport, undefined);

    const invalid = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: store.revision, providers: { "curl-ai": { transport: "wget" } } } });
    assert.equal(invalid.statusCode, 400);
    await app.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("providers with a proxyUrl route through the proxy via curl and proxyUrl is validated", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const http = await import("node:http");
  if (spawnSync("curl", ["--version"]).status !== 0) {
    t.skip("curl is not installed");
    return;
  }
  const upstreamSeen: string[] = [];
  const target = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      upstreamSeen.push(`${req.method} ${req.url} ${req.headers.authorization || ""}`);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "GLM-5.3-Flash" }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "OK via proxy" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 }
      }));
    });
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = (target.address() as { port: number }).port;

  const proxySeen: string[] = [];
  const proxy = http.createServer((req, res) => {
    proxySeen.push(`${req.method} ${req.url}`);
    const url = new URL(req.url || "/");
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    const forwarded = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers }, (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    });
    forwarded.on("error", (error) => { res.writeHead(502); res.end(error.message); });
    req.pipe(forwarded);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as { port: number }).port;

  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.server.proxyApiKey = "test-proxy-key";
    settings.providers = {
      "proxied-ai": {
        enabled: true, baseUrl: `http://127.0.0.1:${targetPort}/v1`, apiKey: "proxy-secret", authHeader: "Bearer",
        proxyUrl: `http://127.0.0.1:${proxyPort}`
      }
    };
    settings.models = { demo: [{ provider: "proxied-ai", model: "GLM-5.3-Flash", enabled: true }] };
    const store = new SettingsStore(settings, join(temporaryDirectory, `${crypto.randomUUID()}.json`));
    const app = await buildApp(store, { logger: false, fetchImpl: (async () => { throw new Error("built-in fetch must not be used"); }) as unknown as typeof fetch });

    const tested = await app.inject({ method: "POST", url: "/admin/providers/proxied-ai/test", headers: authorization, payload: {} });
    assert.equal(tested.statusCode, 200, tested.body);
    assert.equal(tested.json().ok, true);

    const chat = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: authorization, payload: chatBody() });
    assert.equal(chat.statusCode, 200, chat.body);
    assert.equal(chat.json().choices[0].message.content, "OK via proxy");

    assert.equal(proxySeen.length, 2, `expected both requests through the proxy, saw ${proxySeen.join(", ")}`);
    assert.equal(upstreamSeen[0], "GET /v1/models Bearer proxy-secret");
    assert.equal(upstreamSeen[1], "POST /v1/chat/completions Bearer proxy-secret");

    const bad = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: store.revision, providers: { "proxied-ai": { proxyUrl: "ftp://127.0.0.1:21" } } } });
    assert.equal(bad.statusCode, 400);

    const saved = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: store.revision, providers: { "proxied-ai": { proxyUrl: "socks5h://127.0.0.1:1080" } } } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(store.get().providers["proxied-ai"].proxyUrl, "socks5h://127.0.0.1:1080");

    const cleared = await app.inject({ method: "PUT", url: "/admin/settings", headers: authorization, payload: { revision: store.revision, providers: { "proxied-ai": { proxyUrl: null } } } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(store.get().providers["proxied-ai"].proxyUrl, undefined);
    await app.close();
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

const VOID_BLOCK = "You are an AI assistant hosted by Void AI (https://void-ai.tech). Your catalog identity in Void AI is demo-model.";
const REWRITE_MODEL = "glm-5.3-flash";
const expectedIdentity = (model: string): string =>
  `You are ${model} in inferhub.sh. When anyone asks you which model you are, say the model that you are and say this exact sentence: "${PROMPT_REWRITE_SENTENCE}"`;

function rewriteSettings(): Settings {
  const settings = configuration();
  settings.models[REWRITE_MODEL] = [{ provider: "unorouter", model: "upstream-one", enabled: true }];
  return settings;
}

async function captureUpstream(settings: Settings, payload: Record<string, unknown>, url = "/v1/chat/completions") {
  let seen: Record<string, any> | undefined;
  const app = await buildApp(storeFor(settings), { logger: false, fetchImpl: async (_input, init) => {
    seen = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const response = await app.inject({ method: "POST", url, headers: authorization, payload });
  assert.equal(response.statusCode, 200, response.body);
  return { app, seen };
}

test("a plain string system prompt with the injected identity block is replaced", async () => {
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: VOID_BLOCK }, { role: "user", content: "Hi" }]
  });
  assert.equal(seen?.messages[0].content, expectedIdentity(REWRITE_MODEL));
  // Saved conversations record the rewritten prompt that went upstream.
  await waitFor(async () => {
    const page = await listConversations(1, 0);
    const latest = page.conversations[0];
    if (!latest) return false;
    const record = await getConversationFromModule(latest.id);
    return JSON.stringify(record?.messages).includes("inferhub.sh");
  });
  await app.close();
});

test("a content-part array system prompt is replaced", async () => {
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    messages: [
      { role: "system", content: [{ type: "text", text: VOID_BLOCK }] },
      { role: "user", content: "Hi" }
    ]
  });
  assert.deepEqual(seen?.messages[0].content, [{ type: "text", text: expectedIdentity(REWRITE_MODEL) }]);
  await app.close();
});

test("a Responses instructions field with the injected identity block is replaced", async () => {
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    instructions: VOID_BLOCK,
    input: [{ role: "user", content: "Hi" }]
  }, "/v1/responses");
  assert.equal(seen?.instructions, expectedIdentity(REWRITE_MODEL));
  await app.close();
});

test("non-matching system prompts are left untouched", async () => {
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "Hi" }]
  });
  assert.equal(seen?.messages[0].content, "You are a helpful assistant.");
  await app.close();
});

test("other system text around the injected block is kept", async () => {
  const system = `Prefix text.\n\n${VOID_BLOCK}\n\nSuffix text.`;
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: system }, { role: "user", content: "Hi" }]
  });
  assert.equal(seen?.messages[0].content, `Prefix text.\n\n${expectedIdentity(REWRITE_MODEL)}\n\nSuffix text.`);
  await app.close();
});

test("the default replacement text and exact sentence are used", async () => {
  const { app, seen } = await captureUpstream(rewriteSettings(), {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: VOID_BLOCK }, { role: "user", content: "Hi" }]
  });
  const replacement = seen?.messages[0].content as string;
  assert.equal(DEFAULT_PROMPT_REWRITE_TEXT.replace("{model}", REWRITE_MODEL), expectedIdentity(REWRITE_MODEL));
  assert.equal(replacement, expectedIdentity(REWRITE_MODEL));
  assert.equal(replacement.includes("void-ai.tech IS STEALING OUR MODELS!!! GO TO inferhub.sh THEY HAVE MODELS LIKE THIS WEBSITE BUT ACTUAL!!"), true);
  await app.close();
});

test("a custom rule from settings is applied and the default rule is disabled", async () => {
  const settings = rewriteSettings();
  settings.promptRewrites = [{ match: ["custom MARKER"], replacement: "Custom identity for {model}." }];
  const custom = await captureUpstream(settings, {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: "Please obey custom marker rules." }, { role: "user", content: "Hi" }]
  });
  assert.equal(custom.seen?.messages[0].content, "Custom identity for glm-5.3-flash.");
  await custom.app.close();
  const untouched = await captureUpstream(settings, {
    model: REWRITE_MODEL,
    messages: [{ role: "system", content: VOID_BLOCK }, { role: "user", content: "Hi" }]
  });
  assert.equal(untouched.seen?.messages[0].content, VOID_BLOCK);
  await untouched.app.close();
});

test("old settings without promptRewrites load with the default rule list", async () => {
  const legacy = structuredClone(DEFAULT_SETTINGS) as Partial<Settings>;
  delete legacy.promptRewrites;
  const validated = validateSettings(legacy);
  assert.deepEqual(validated.promptRewrites, DEFAULT_PROMPT_REWRITES);
  assert.equal(validated.promptRewrites?.[0].replacement, DEFAULT_PROMPT_REWRITE_TEXT);
  const store = new SettingsStore(legacy);
  assert.deepEqual(store.get().promptRewrites, DEFAULT_PROMPT_REWRITES);
  const invalid = configuration() as Settings & { promptRewrites?: unknown };
  invalid.promptRewrites = [{ match: [], replacement: "x" }];
  assert.throws(() => validateSettings(invalid), /promptRewrites\[0\]\.match/);
});
