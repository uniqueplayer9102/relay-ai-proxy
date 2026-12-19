import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { buildApp } from "../src/app.js";
import { createAnthropicStreamTransform } from "../src/anthropic.js";
import { DEFAULT_SETTINGS, POLLINATIONS_STEALTH_MODEL, POLLINATIONS_STEALTH_PROVIDER } from "../src/constants.js";
import { clearConversations, flushConversationWrites, recordConversation } from "../src/conversations.js";
import { ErrorLog } from "../src/error-log.js";
import { exportTempRoot } from "../src/hf-export.js";
import { KeyLeaseManager } from "../src/key-pool.js";
import { KeyUsageTracker, resolveKeyLimits } from "../src/key-usage.js";
import { loadPlugins, PluginRegistry } from "../src/plugins.js";
import { createResponsesStreamTransform } from "../src/responses.js";
import { isKeyAuthFailure, providerBaseUrl } from "../src/providers.js";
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
  assert.deepEqual(calls, ["Bearer unorouter-secret", "Bearer second-key", "Bearer pollinations-secret"]);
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
  assert.deepEqual(calls, ["Bearer unorouter-secret", "Bearer second-key"]);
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
  assert.deepEqual(JSON.parse(create!.init.body), { name: "relay-chats", type: "dataset", organization: "alice", private: true });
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
  const styles = await app.inject({ method: "GET", url: "/admin/admin.css" });
  assert.equal(styles.statusCode, 200);
  assert.match(styles.body, /html\[data-theme="light"\]/);
  assert.match(styles.body, /--mono/);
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
