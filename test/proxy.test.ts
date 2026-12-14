import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { buildApp } from "../src/app.js";
import { DEFAULT_SETTINGS, POLLINATIONS_STEALTH_MODEL, POLLINATIONS_STEALTH_PROVIDER } from "../src/constants.js";
import { ErrorLog } from "../src/error-log.js";
import { KeyLeaseManager } from "../src/key-pool.js";
import { providerBaseUrl } from "../src/providers.js";
import { SettingsStore, validateSettings } from "../src/settings.js";
import type { Settings } from "../src/types.js";
import { loadTlsOptions } from "../src/tls.js";

let temporaryDirectory = "";
before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "relay-proxy-test-"));
  process.env.AI_PROXY_ERROR_LOG = join(temporaryDirectory, "errors.log");
});
after(async () => { await rm(temporaryDirectory, { recursive: true, force: true }); });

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
    { apiKeyChanges: { add: Array.from({ length: 32 }, (_, i) => `key-${i}`) } },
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

test("the dashboard and its static assets are available", async () => {
  const app = await buildApp(storeFor(), { logger: false });
  const dashboard = await app.inject({ method: "GET", url: "/admin" });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /Your AI providers/);
  assert.match(dashboard.headers["content-security-policy"] || "", /default-src 'self'/);
  const script = await app.inject({ method: "GET", url: "/admin/admin.js" });
  assert.equal(script.statusCode, 200);
  assert.match(script.body, /testProvider/);
  await app.close();
});
