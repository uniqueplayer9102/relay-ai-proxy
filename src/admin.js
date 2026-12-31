"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const providerLabels = {
  unorouter: ["Unorouter", "U"],
  pollinations: ["Pollinations", "P"],
  "pollinations-stealth": ["Pollinations · Stealth", "S"],
  cohere: ["Cohere", "C"],
  cloudflare: ["Cloudflare Workers AI", "CF"]
};
const viewMeta = {
  overview: ["Overview", "Totals, keys, usage and recent traffic."],
  playground: ["Playground", "Send a prompt through the proxy and see which provider answered."],
  providers: ["Providers", "Upstream services, keys and limits."],
  models: ["Models", "Public names and fallback routes."],
  errors: ["Logs", "Recent upstream and server failures."],
  audit: ["Requests", "Per-request audit trail: route, key, latency, tokens."],
  proxies: ["Proxies", "IPs used to mint provider keys."],
  chats: ["Chats", "Saved prompts and replies relayed by the proxy."],
  settings: ["Settings", "Networking, reasoning, appearance and access."]
};

const THEME_KEY = "relay_theme";

function storedTheme() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "dark" || value === "light" ? value : null;
  } catch { return null; }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const next = theme === "dark" ? "light" : "dark";
  for (const button of $$("[data-theme-toggle]")) {
    button.textContent = next === "dark" ? "Dark mode" : "Light mode";
    button.title = `Switch to ${next} mode`;
    button.setAttribute("aria-label", `Switch to ${next} mode`);
  }
}

applyTheme(storedTheme() || "dark");
for (const button of $$("[data-theme-toggle]")) {
  button.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem(THEME_KEY, next); } catch { /* storage can be blocked */ }
    applyTheme(next);
  });
}

let settings = null;
let health = {};
let discoveredModels = {};
let dirty = false;
let activeCatalogProvider = "pollinations";
let removedProviders = new Set();
let savedProviderIds = new Set();

function providerLabel(name) { return settings?.providers[name]?.title || providerLabels[name]?.[0] || name; }

function normalizeEndpoint(value, upstreamApi) {
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Use an HTTP(S) endpoint without credentials or query parameters.");
  let baseUrl = url.href.replace(/\/+$/, "");
  for (const [endpoint, preference] of [["chat/completions", "chat/completions"], ["responses", "responses"], ["messages", "anthropic"]]) {
    if (baseUrl.endsWith("/" + endpoint)) {
      baseUrl = baseUrl.slice(0, -(endpoint.length + 1));
      upstreamApi ||= preference;
      if (upstreamApi !== preference) throw new Error("Endpoint URL does not match the selected upstream API.");
    }
  }
  return { baseUrl, ...(upstreamApi ? { upstreamApi } : {}) };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function safeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "-");
}

function toast(message, type = "success") {
  const element = document.createElement("div");
  element.className = `toast ${type}`;
  element.textContent = message;
  $("#toast-region").appendChild(element);
  setTimeout(() => element.remove(), 5500);
}

async function api(path, options = {}) {
  const key = sessionStorage.getItem("relay_proxy_key") || "";
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {})
      }
    });
  } catch (cause) {
    const error = new Error("Cannot reach the local proxy server. Check that it is running and reachable.");
    error.cause = cause;
    throw error;
  }
  const text = await response.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: { message: text } }; }
  if (!response.ok) {
    const error = new Error(body.error?.message || body.message || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function setDirty(value = true) {
  dirty = value;
  const indicator = $("#dirty-indicator");
  indicator.textContent = dirty ? "Unsaved changes" : "All changes saved";
  indicator.classList.toggle("dirty", dirty);
}

function showLogin(message = "") {
  settings = null;
  $("#dashboard").hidden = true;
  $("#login-view").hidden = false;
  $("#login-error").textContent = message;
  $("#login-key").focus();
}

async function loadSettings() {
  try {
    const [loaded, statuses] = await Promise.all([api("/admin/settings"), api("/admin/status")]);
    settings = loaded;
    savedProviderIds = new Set(Object.keys(settings.providers));
    removedProviders.clear();
    settings.modelCatalogs ||= {};
    settings.modelAvailability ||= {};
    discoveredModels = structuredClone(settings.modelCatalogs);
    health = statuses;
    renderAll();
    $("#login-view").hidden = true;
    $("#dashboard").hidden = false;
    setDirty(false);
    showView(location.hash.slice(1) in viewMeta ? location.hash.slice(1) : "overview");
  } catch (error) {
    sessionStorage.removeItem("relay_proxy_key");
    showLogin(error.status === 401 ? "That proxy key was not accepted." : error.message);
  }
}

function renderPlaygroundModels() {
  const select = $("#playground-model");
  if (!select || !settings) return;
  const names = Object.keys(settings.models || {});
  const current = select.value;
  select.innerHTML = names.length
    ? names.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("")
    : `<option value="">No models configured</option>`;
  if (current && names.includes(current)) select.value = current;
}

async function sendPlayground() {
  if (!settings) return;
  const button = $("#playground-send");
  const output = $("#playground-result");
  const state = $("#playground-state");
  const model = $("#playground-model").value;
  const prompt = $("#playground-prompt").value;
  if (!model) { output.textContent = "Pick a model first."; return; }
  if (!prompt.trim()) { output.textContent = "Write a prompt first."; return; }
  button.disabled = true;
  state.textContent = "Sending…";
  output.className = "export-status";
  output.textContent = "Waiting for the upstream reply…";
  try {
    const result = await api("/admin/playground/chat", {
      method: "POST",
      body: JSON.stringify({ model, prompt, system: $("#playground-system").value })
    });
    output.className = `export-status ${result.ok ? "success" : "error"}`;
    const meta = result.ok
      ? `${result.provider || "?"}${result.upstreamModel ? ` · ${result.upstreamModel}` : ""} · ${result.durationMs} ms${result.cached ? " · cached" : ""}`
      : `HTTP ${result.status} · ${result.error || "request failed"}`;
    output.textContent = result.ok ? `${meta}\n\n${result.reply || ""}` : meta;
    state.textContent = "";
  } catch (error) {
    output.className = "export-status error";
    output.textContent = error instanceof Error ? error.message : String(error);
    state.textContent = "";
  } finally {
    button.disabled = false;
  }
}

function renderAll() {
  renderProviders();
  renderModels();
  renderOverview();
  renderServerSettings();
}

function number(value) {
  const count = Number(value) || 0;
  return count >= 1000 ? `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k` : String(count);
}

function renderOverview() {
  const modelEntries = Object.entries(settings.models);
  const providerEntries = Object.entries(settings.providers);
  const enabledProviders = providerEntries.filter(([, provider]) => provider.enabled).length;
  let keys = 0;
  let disabledKeys = 0;
  for (const [name, provider] of providerEntries) {
    keys += provider.apiKeyCount || 0;
    const live = health[name]?.disabledKeys;
    disabledKeys += live && typeof live.count === "number"
      ? live.count
      : (provider.keyStates || []).filter(state => state?.disabled).length;
  }
  $("#stat-models").textContent = modelEntries.length;
  $("#stat-providers").textContent = `${enabledProviders}/${providerEntries.length}`;
  $("#stat-routes").textContent = modelEntries.reduce((count, [, routes]) => count + routes.filter(route => route.enabled).length, 0);
  $("#stat-keys").textContent = disabledKeys ? `${keys} / ${disabledKeys} off` : String(keys);
  $("#stat-provider-caption").textContent = `${enabledProviders} of ${providerEntries.length} providers enabled.`;
  renderDisabledSummary();
  const top = Object.entries(settings.usage?.models || {})
    .sort((a, b) => (b[1].rpd - a[1].rpd) || (b[1].rpm - a[1].rpm) || (b[1].tpd - a[1].tpd))
    .slice(0, 6);
  const head = '<div class="row-head top-model-grid"><span>Model</span><span class="num">RPM</span><span class="num">RPD</span><span class="num">TPD</span><span class="num">Cached</span></div>';
  $("#overview-top-models").innerHTML = head + (top.length ? top.map(([name, usage]) => {
    const cache = settings.usage?.cache?.models?.[name] || {};
    return `<div class="data-row top-model-grid"><span class="strong mono" title="${escapeHtml(name)}">${escapeHtml(name)}</span><span class="num">${number(usage.rpm)}</span><span class="num">${number(usage.rpd)}</span><span class="num">${number(usage.tpd)}</span><span class="num" title="Prompt tokens read from / written to provider cache">${number(cache.cacheRead)} / ${number(cache.cacheWrite)}</span></div>`;
  }).join("") : '<div class="data-empty">No usage yet. Send a request through the proxy.</div>');
  renderCacheSummary();
}

function renderCacheSummary() {
  const cache = settings.usage?.cache?.providers || {};
  const read = Object.values(cache).reduce((total, entry) => total + (entry.cacheRead || 0), 0);
  const write = Object.values(cache).reduce((total, entry) => total + (entry.cacheWrite || 0), 0);
  const element = $("#overview-cache");
  if (element) element.textContent = `Prompt cache today: ${read.toLocaleString()} tokens read · ${write.toLocaleString()} tokens written.`;
}

function disabledKeySummaryByProvider() {
  return Object.fromEntries(Object.entries(settings.providers).map(([name, provider]) => {
    const live = health[name]?.disabledKeys;
    if (live && typeof live.count === "number") {
      return [name, { disabled: live.count, auto: live.auto || 0, manual: live.manual || 0 }];
    }
    const states = provider.keyStates || [];
    const disabled = states.filter(state => state?.disabled).length;
    const auto = states.filter(state => state?.disabled && state.source === "auto").length;
    const manual = disabled - auto;
    return [name, { disabled, auto, manual }];
  }).filter(([, summary]) => summary.disabled > 0));
}

function renderDisabledSummary() {
  const element = $("#overview-disabled");
  if (!element) return;
  const disabled = disabledKeySummaryByProvider();
  const entries = Object.entries(disabled);
  if (!entries.length) {
    element.hidden = true;
    element.textContent = "";
    return;
  }
  const total = entries.reduce((count, [, summary]) => count + summary.disabled, 0);
  element.hidden = false;
  element.textContent = `${total} key${total === 1 ? "" : "s"} disabled right now: ${entries.map(([name, summary]) => `${providerLabel(name)} ${summary.disabled} (${summary.auto} auto, ${summary.manual} manual)`).join(" · ")}.`;
}

function renderOverviewActivity(conversations) {
  const head = '<div class="row-head activity-grid"><span>Time</span><span>Model</span><span>Provider</span><span class="num">Status</span><span class="num">ms</span></div>';
  $("#overview-activity").innerHTML = head + (conversations.length ? conversations.map(chat => {
    const status = Number(chat.status) || 0;
    return `<div class="data-row activity-grid"><span class="dim mono">${escapeHtml(new Date(chat.at).toLocaleTimeString())}</span><span class="strong mono" title="${escapeHtml(chat.preview || "")}">${escapeHtml(chat.model)}</span><span class="dim">${escapeHtml(chat.provider)}</span><span class="num status-code ${status >= 500 || !status ? "bad" : status >= 400 ? "warn" : "ok"}">${status || "ERR"}</span><span class="num">${escapeHtml(chat.durationMs)}</span></div>`;
  }).join("") : '<div class="data-empty">No chats recorded yet.</div>');
}

function renderOverviewErrors(errors) {
  const head = '<div class="row-head overview-error-grid"><span>Status</span><span>Provider</span><span>Message</span><span class="num">Time</span></div>';
  $("#overview-errors").innerHTML = head + (errors.length ? errors.map(error => {
    const status = Number(error.status) || 0;
    return `<div class="data-row overview-error-grid"><span class="status-code ${status >= 500 || !status ? "bad" : "warn"}">${status || "ERR"}</span><span class="dim">${escapeHtml(error.provider || "proxy")}</span><span class="strong" title="${escapeHtml(error.message)}">${escapeHtml(error.message)}</span><span class="num dim">${escapeHtml(new Date(error.timestamp).toLocaleTimeString())}</span></div>`;
  }).join("") : '<div class="data-empty">No errors logged.</div>');
}

let activePollTimer;
let activePolling = false;
let activeRequestsPending = false;
let currentView = "overview";

function activeDuration(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  return value < 10 ? `${value.toFixed(1)}s` : `${Math.round(value)}s`;
}

function renderActiveRequests(snapshot) {
  const requests = Array.isArray(snapshot?.requests) ? snapshot.requests : [];
  const count = Number(snapshot?.count) || requests.length;
  $("#active-count").textContent = `${count} running`;
  $("#overview-active").innerHTML = requests.length ? requests.map(request => {
    const provider = request.provider ? escapeHtml(request.provider) : `<span class="dim">waiting</span>`;
    return `<div class="data-row active-grid"><span class="mono dim" title="${escapeHtml(request.id)}">${escapeHtml(request.id)}</span><span class="strong mono" title="${escapeHtml(request.model)}">${escapeHtml(request.model)}</span><span class="dim">${provider}</span><span class="active-endpoint mono" title="${escapeHtml(request.endpoint)}">${escapeHtml(request.endpoint)}</span><span class="dim">${request.streaming ? "yes" : "no"}</span><span class="num dim">${escapeHtml(activeDuration(request.durationSeconds))}</span></div>`;
  }).join("") : `<div class="data-empty">No requests running.</div>`;
}

async function loadActiveRequests() {
  if (activeRequestsPending) return;
  activeRequestsPending = true;
  try {
    renderActiveRequests(await api("/admin/active"));
  } catch {
    // Keep the last table on a transient poll failure.
  } finally {
    activeRequestsPending = false;
  }
}

function stopActivePolling() {
  if (!activePolling) return;
  clearInterval(activePollTimer);
  activePollTimer = undefined;
  activePolling = false;
}

function syncActivePolling() {
  const shouldPoll = currentView === "overview" && !document.hidden;
  if (shouldPoll && !activePolling) {
    activePolling = true;
    void loadActiveRequests();
    activePollTimer = setInterval(() => { void loadActiveRequests(); }, 1000);
  } else if (!shouldPoll) {
    stopActivePolling();
  }
}

document.addEventListener("visibilitychange", syncActivePolling);

async function loadOverviewData() {
  try {
    const [chats, errors] = await Promise.all([
      api("/admin/conversations?limit=8&offset=0"),
      api("/admin/errors?limit=6")
    ]);
    $("#stat-chats").textContent = number(chats.total);
    $("#stat-errors").textContent = errors.data.length;
    renderOverviewActivity(chats.conversations || []);
    renderOverviewErrors(errors.data || []);
  } catch (error) {
    $("#overview-activity").innerHTML = `<div class="data-empty">Could not load activity: ${escapeHtml(error.message)}</div>`;
  }
}

const STANDARD_LIMIT_KINDS = ["rpm", "rpd", "tpd"];
const KEY_LIMIT_KINDS = ["rpm", "rpd", "tpd", "concurrent"];

function limitInputsHtml(attr, limits = {}, label = "", kinds = STANDARD_LIMIT_KINDS) {
  return `<div class="limit-fields">${kinds.map(kind => {
    const concurrent = kind === "concurrent";
    const title = concurrent ? "Concurrent" : kind.toUpperCase();
    return `<label class="field"><span>${label}${title}</span><input type="number" min="${concurrent ? 0 : 1}" step="1" ${attr}="${kind}" value="${limits[kind] ?? ""}" placeholder="${concurrent ? "no limit" : "inherit"}"></label>`;
  }).join("")}</div>`;
}

function readLimits(container, attr, kinds = STANDARD_LIMIT_KINDS) {
  const limits = {};
  for (const kind of kinds) {
    const raw = $(`[${attr}="${kind}"]`, container).value.trim();
    if (!raw) continue;
    const value = Number(raw);
    const min = kind === "concurrent" ? 0 : 1;
    if (!Number.isInteger(value) || value < min) throw new Error(`${kind.toUpperCase()} must be a positive whole number.`);
    // Concurrent 0 means no limit, so it is not saved.
    if (kind === "concurrent" && value === 0) continue;
    limits[kind] = value;
  }
  return Object.keys(limits).length ? limits : null;
}

function usageText(usage) {
  return `${usage?.rpm || 0}/min · ${usage?.rpd || 0}/day · ${usage?.tpd || 0} tokens/day`;
}

function cacheText(cache) {
  if (!cache || (!cache.cacheRead && !cache.cacheWrite)) return "";
  return `cache ${cache.cacheRead || 0} read · ${cache.cacheWrite || 0} written`;
}

function savedKeyRowHtml(index, state = { disabled: false }) {
  const disabled = Boolean(state.disabled);
  const when = state.disabledAt ? new Date(state.disabledAt).toLocaleString() : "";
  const source = state.source === "auto" ? "automatic" : "manual";
  const cache = cacheText(state.cache);
  return `<div class="key-row ${disabled ? "disabled" : ""}" data-key-index="${index}">
    <span class="key-num">${index + 1}</span>
    <label class="key-replace"><input type="password" data-replace-key autocomplete="new-password" placeholder="Replace key"></label>
    <label class="key-enabled"><input type="checkbox" data-key-enabled ${disabled ? "" : "checked"}> On</label>
    <span class="key-usage mono">${escapeHtml(usageText(state.usage))}${cache ? `<span class="key-cache">${escapeHtml(cache)}</span>` : ""}</span>
    <label class="key-remove"><input type="checkbox" data-remove-key aria-label="Remove key ${index + 1}"> Remove</label>
    ${disabled ? `<span class="key-note">Disabled ${escapeHtml(when)} · ${escapeHtml(source)} · ${escapeHtml(state.reason || "No reason saved.")}</span>` : ""}
    <div class="key-sub">${limitInputsHtml("data-key-limit", state.limits || {}, "", KEY_LIMIT_KINDS)}</div>
  </div>`;
}

function providerStatus(name, provider) {
  if (!provider.enabled) return { dot: "", label: "disabled", pill: "" };
  const state = health[name]?.state || "unknown";
  if (state === "online") return { dot: "online", label: "online", pill: "online" };
  if (state === "warning") return { dot: "warning", label: "errors", pill: "warning" };
  if (state === "offline") return { dot: "offline", label: "check failed", pill: "offline" };
  return { dot: "", label: "not tested", pill: "" };
}

/** Refresh only provider state markup without wiping open editors or unsaved drafts. */
function refreshProviderStatusCells() {
  for (const [name, provider] of Object.entries(settings.providers)) {
    const card = $(`[data-provider-card="${CSS.escape(name)}"]`);
    if (!card) continue;
    const status = providerStatus(name, provider);
    const label = $(".provider-status-cell .status-label", card);
    if (!label) continue;
    const info = health[name] || {};
    const failing = info.failingKeys || 0;
    label.title = !provider.enabled ? "disabled" : failing ? `${failing} of ${info.keys?.enabled ?? provider.apiKeyCount ?? 0} keys failing. ${info.message || ""}`.trim() : info.message || "not tested";
    label.innerHTML = `<span class="status-dot ${status.dot}"></span>${status.label}`;
  }
}

function providerEndpointLabel(provider) {
  if (provider.baseUrl) {
    try { return new URL(provider.baseUrl).host; } catch { return provider.baseUrl; }
  }
  return provider.accountId ? "cloudflare workers ai" : "no endpoint yet";
}

function renderProviders() {
  $("#providers-list").innerHTML = Object.entries(settings.providers).map(([name, provider]) => {
    const label = providerLabel(name);
    const id = safeId(name);
    const status = providerStatus(name, provider);
    const usage = settings.usage?.providers?.[name] || {};
    const cache = settings.usage?.cache?.providers?.[name] || {};
    const disabledKeys = (provider.keyStates || []).filter(state => state?.disabled).length;
    const autoDisabled = (provider.keyStates || []).filter(state => state?.disabled && state.source === "auto").length;
    const healthInfo = health[name] || {};
    const failing = healthInfo.failingKeys || 0;
    const statusDetail = !provider.enabled ? "disabled" : failing ? `${failing} of ${healthInfo.keys?.enabled ?? provider.apiKeyCount ?? 0} keys failing. ${healthInfo.message || ""}`.trim() : healthInfo.message || "not tested";
    const disabledNote = disabledKeys ? `<span class="provider-status-text" title="${escapeHtml(`${autoDisabled} disabled automatically, ${disabledKeys - autoDisabled} by hand`)}"> / ${disabledKeys} off</span>` : "";
    return `<article class="provider-card" data-provider-card="${escapeHtml(name)}">
      <div class="provider-row provider-grid">
        <div class="provider-main"><div><span class="provider-name">${escapeHtml(label)}${provider.hasApiKey ? "" : ' <span class="provider-status-text">key missing</span>'}</span><span class="provider-url">${escapeHtml(providerEndpointLabel(provider))} · ${escapeHtml(name)}</span></div></div>
        <div class="provider-status-cell"><span class="status-label" title="${escapeHtml(statusDetail)}"><span class="status-dot ${status.dot}"></span>${status.label}</span></div>
        <span class="num col-keys">${provider.apiKeyCount || 0}${disabledNote}</span>
        <span class="num col-rpm">${number(usage.rpm)}</span>
        <span class="num col-rpd">${number(usage.rpd)}</span>
        <span class="num col-tpd">${number(usage.tpd)}</span>
        <label class="switch" title="Enable provider"><input type="checkbox" data-field="enabled" aria-label="Enable ${escapeHtml(label)}" ${provider.enabled ? "checked" : ""}><span class="switch-track"></span></label>
        <div class="provider-actions"><button class="button ghost small" data-provider-edit aria-expanded="false" type="button">Edit</button></div>
      </div>
      <div class="provider-editor" hidden>
        <div class="editor-grid">
          <label class="field"><span>Title</span><input data-field="title" maxlength="120" value="${escapeHtml(provider.title || label)}"></label>
          <label class="field"><span>Description</span><input data-field="description" maxlength="2000" value="${escapeHtml(provider.description || "")}"></label>
          <label class="field"><span>Visibility</span><select data-field="visibility"><option value="public" ${provider.visibility !== "private" ? "selected" : ""}>Public · listed</option><option value="private" ${provider.visibility === "private" ? "selected" : ""}>Private · unlisted</option></select></label>
          <label class="field"><span>Upstream API</span><select data-field="upstreamApi"><option value="" ${!provider.upstreamApi ? "selected" : ""}>Any compatible endpoint</option><option value="chat/completions" ${provider.upstreamApi === "chat/completions" ? "selected" : ""}>Chat Completions</option><option value="responses" ${provider.upstreamApi === "responses" ? "selected" : ""}>Responses</option><option value="anthropic" ${provider.upstreamApi === "anthropic" ? "selected" : ""}>Anthropic Messages · translated</option></select></label>
          <label class="field"><span>Authentication</span><select data-field="authHeader"><option value="Bearer" ${provider.authHeader === "Bearer" ? "selected" : ""}>Bearer token</option><option value="None" ${provider.authHeader === "None" ? "selected" : ""}>No authentication</option></select></label>
          <label class="field"><span>Transport</span><select data-field="transport"><option value="" ${provider.transport !== "curl" ? "selected" : ""}>Built-in fetch</option><option value="curl" ${provider.transport === "curl" ? "selected" : ""}>System curl</option></select><small>System curl runs the installed <code>curl</code> binary, uses the OS trust store and honors its proxy environment variables. Useful when fetch cannot reach a provider from this host.</small></label>
          <label class="field"><span>Proxy URL</span><input data-field="proxyUrl" value="${escapeHtml(provider.proxyUrl || "")}" autocomplete="off" spellcheck="false" placeholder="socks5h://user:pass@host:1080 or http://host:3128"><small>Optional. Routes only this provider through a proxy using curl (setting it switches the provider to curl). Supports http, https, socks4, socks4a, socks5 and socks5h. Leave empty for a direct connection.</small></label>
          ${name === "cloudflare"
            ? `<label class="field"><span>Cloudflare account ID</span><input data-field="accountId" value="${escapeHtml(provider.accountId || "")}" autocomplete="off" placeholder="Account ID"><small>The Workers AI URL is generated automatically.</small></label>`
            : `<label class="field"><span>Endpoint URL</span><input data-field="baseUrl" value="${escapeHtml(provider.baseUrl)}" autocomplete="url" spellcheck="false"></label>`}
        </div>
        <label class="toggle-row"><span>Accept Chat Completions and translate to Responses</span><span class="switch"><input type="checkbox" data-field="chatViaResponses" ${provider.chatViaResponses ? "checked" : ""} ${provider.upstreamApi === "responses" ? "" : "disabled"}><span class="switch-track"></span></span></label>
        ${name === "hanzo" ? `<label class="toggle-row"><span>Auto-mint keys for this provider</span><span class="switch"><input type="checkbox" data-field="autoMint" ${provider.autoMint !== false ? "checked" : ""}><span class="switch-track"></span></span></label>` : ""}
        ${provider.fixedModel ? `<div class="locked-model"><span>Fixed model</span><code>${escapeHtml(provider.fixedModel)}</code></div>` : ""}
        <details class="key-pool"><summary class="key-pool-summary">API keys <span class="key-pool-count">${provider.apiKeyCount || 0} saved</span></summary><p class="fine-print">One key is assigned per response and released when it finishes. Concurrent 0 or empty means no limit. Blank replace fields keep saved keys.</p>
        <div class="key-table"><div class="key-head"><span>#</span><span>Key</span><span>Status</span><span>Usage now</span><span></span></div>${Array.from({ length: provider.apiKeyCount || 0 }, (_, index) => savedKeyRowHtml(index, (provider.keyStates || [])[index])).join("")}</div>
        <label class="field"><span>Add keys, one per line</span><textarea data-add-keys rows="2" autocomplete="off" spellcheck="false" placeholder="Paste new keys here"></textarea><small>New keys are not shown again. Up to 1000 keys per provider.</small></label></details>
        <div class="limit-block"><div class="limit-title"><strong>Default limits</strong><span>Used now: ${escapeHtml(usageText(usage))}${cache.cacheRead || cache.cacheWrite ? ` · cache ${escapeHtml(String(cache.cacheRead || 0))} read / ${escapeHtml(String(cache.cacheWrite || 0))} written` : ""}</span></div>${limitInputsHtml("data-provider-limit", provider.limits || {})}<small class="fine-print">A key without its own limit uses the route limit, then these provider defaults.</small></div>
        <div class="provider-warning" data-provider-warning="${escapeHtml(name)}" hidden></div>
        <div class="provider-footer"><button class="button secondary small" data-test-provider="${escapeHtml(name)}" type="button">Test connection</button><span class="connection-result" data-provider-result="${id}">${name === "cloudflare" ? "Tests Cloudflare model search; no generation credits used." : "Tests GET /models; no generation credits used."}</span><button class="button danger small" data-delete-provider="${escapeHtml(name)}" type="button">Remove provider</button></div>
      </div>
    </article>`;
  }).join("");
  updateProviderWarnings();
}

document.addEventListener("click", event => {
  const toggle = event.target.closest("[data-provider-edit]");
  if (!toggle) return;
  const card = toggle.closest("[data-provider-card]");
  const editor = $(".provider-editor", card);
  if (!editor) return;
  editor.hidden = !editor.hidden;
  toggle.textContent = editor.hidden ? "Edit" : "Close";
  toggle.setAttribute("aria-expanded", String(!editor.hidden));
});

document.addEventListener("change", event => {
  if (!event.target.closest(".model-reasoning")) return;
  const card = event.target.closest(".model-card");
  if (card) updateModelReasoningHint(card);
});

function updateProviderWarnings() {
  for (const [name, state] of Object.entries(health)) {
    const element = $(`[data-provider-warning="${CSS.escape(name)}"]`);
    if (!element) continue;
    if ((state.consecutiveErrors || 0) >= 10) {
      const baseUrl = settings.providers[name]?.baseUrl;
      const website = /^https?:\/\//.test(baseUrl || "") ? baseUrl : name === "cloudflare" ? "https://dash.cloudflare.com" : "";
      element.hidden = false;
      element.innerHTML = `<strong>Repeated upstream errors (${state.consecutiveErrors}).</strong> The proxy keeps rotating keys. ${website ? `Check the <a href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer">provider status page</a>.` : "Check the provider’s status page."}`;
    } else {
      element.hidden = true;
      element.textContent = "";
    }
  }
}

function renderServerSettings() {
  $("#server-host").value = settings.server.host;
  $("#server-port").value = settings.server.port;
  $("#server-timeout").value = settings.server.timeoutMs;
  $("#server-rate-limit").value = settings.server.rateLimitRpm || "";
  $("#server-trust-proxy").checked = settings.server.trustProxy === true;
  $("#server-log-conversations").checked = settings.server.logConversations !== false;
  $("#server-answer-cache").value = settings.server.answerCacheTtlSec || "";
  $("#server-cors").value = (settings.server.corsOrigins || []).join(", ");
  $("#server-reasoning").value = settings.server.reasoningEffort || "";
  $("#new-proxy-key").value = "";
  $("#proxy-key-status").textContent = settings.server.hasProxyApiKey ? "A proxy key is currently configured." : "No key is configured; this is only safe on localhost.";
}

function syncModelDraft() {
  const models = {};
  const modelReasoning = {};
  const modelConcurrent = {};
  for (const card of $$(".model-card")) {
    const name = $(".model-public", card).value.trim();
    if (!name) throw new Error("Name your existing public model before adding another.");
    if (Object.hasOwn(models, name)) throw new Error(`Duplicate public model name: ${name}`);
    models[name] = $$(".route-row", card).map(row => {
      const limits = readLimits(row, "data-route-limit");
      return {
        provider: $(".route-provider", row).value,
        model: $(".route-model", row).value.trim(),
        enabled: $(".route-enabled-input", row).checked,
        ...(limits ? { limits } : {})
      };
    });
    const effort = $(".model-reasoning", card)?.value || "";
    if (effort) modelReasoning[name] = effort;
    const concurrent = readModelConcurrent(card);
    if (concurrent) modelConcurrent[name] = concurrent;
  }
  settings.models = models;
  settings.modelReasoning = modelReasoning;
  settings.modelConcurrent = modelConcurrent;
}

function catalogModels(name) {
  const provider = settings.providers[name];
  if (!provider) return [];
  if (provider.fixedModel) return [provider.fixedModel];
  const routedModels = Object.values(settings.models).flat().filter(route => route.provider === name).map(route => route.model);
  return [...new Set([...(discoveredModels[name] || []), ...routedModels, ...Object.keys(settings.modelAvailability?.[name] || {})])].sort();
}

function catalogEnabled(name, model) {
  return settings.modelAvailability?.[name]?.[model] ?? Object.values(settings.models).flat().some(route => route.provider === name && route.model === model && route.enabled);
}

function enableCatalogRoute(name, model) {
  const existing = Object.values(settings.models).flat().filter(route => route.provider === name && route.model === model);
  if (existing.length) { existing.forEach(route => { route.enabled = true; }); return; }
  settings.models[model] ||= [];
  const route = settings.models[model].find(route => route.provider === name && route.model === model);
  if (route) route.enabled = true;
  else settings.models[model].push({ provider: name, model, enabled: true });
}

function renderProviderModelCatalog() {
  if (!Object.keys(settings.providers).length) {
    $("#catalog-tabs").innerHTML = "";
    $("#catalog-summary").textContent = "No providers configured.";
    $("#provider-model-catalog").innerHTML = '<div class="data-empty">Add a provider to start routing models.</div>';
    $("#refresh-catalog").disabled = true;
    return;
  }
  $("#refresh-catalog").disabled = false;
  if (!settings.providers[activeCatalogProvider]) activeCatalogProvider = Object.keys(settings.providers)[0];
  $("#catalog-tabs").innerHTML = Object.keys(settings.providers).map(name => `<button role="tab" aria-selected="${name === activeCatalogProvider}" class="catalog-tab ${name === activeCatalogProvider ? "active" : ""}" data-catalog-provider="${escapeHtml(name)}">${escapeHtml(providerLabel(name))} <span>${catalogModels(name).length}</span></button>`).join("");
  const all = catalogModels(activeCatalogProvider);
  const search = $("#catalog-search").value.toLowerCase();
  const models = all.filter(model => model.toLowerCase().includes(search));
  const enabled = all.filter(model => catalogEnabled(activeCatalogProvider, model)).length;
  $("#catalog-summary").textContent = `${enabled} of ${all.length} models enabled · ${models.length} shown. Bulk buttons affect every model in this provider, including filtered-out models. Save changes to apply.`;
  $("#provider-model-catalog").innerHTML = models.length ? models.map(model => {
    const available = catalogEnabled(activeCatalogProvider, model);
    return `<div class="catalog-model-row"><div><code>${escapeHtml(model)}</code><span class="catalog-model-state">${available ? "Enabled" : "Disabled"}</span></div><button class="button ghost small" data-catalog-rename="${escapeHtml(model)}">Rename public ID</button><button class="button ghost small" data-catalog-route="${escapeHtml(model)}">Add route</button><label class="switch" title="Enable ${escapeHtml(model)}"><input type="checkbox" data-catalog-model="${escapeHtml(model)}" aria-label="Enable ${escapeHtml(model)}" ${available ? "checked" : ""}><span class="switch-track"></span></label></div>`;
  }).join("") : `<div class="data-empty">${all.length ? "No matching models." : "No catalog yet. Add your provider key, then click Fetch models. The provider must support GET /models."}</div>`;
}

function renderCatalogs() {
  $("#model-catalogs").innerHTML = Object.keys(settings.providers).map(name => {
    const models = discoveredModels[name] || [];
    return `<datalist id="models-${safeId(name)}">${models.map(model => `<option value="${escapeHtml(model)}"></option>`).join("")}</datalist>`;
  }).join("");
}

function routeHtml(route = {}) {
  const providerName = route.provider || Object.keys(settings.providers)[0];
  const provider = settings.providers[providerName];
  const model = route.model ?? provider.fixedModel ?? "";
  return `<div class="route-row">
    <div class="route-priority"></div>
    <label class="field route-provider-field"><span>Provider</span><select class="route-provider">${Object.keys(settings.providers).map(name => `<option value="${escapeHtml(name)}" ${name === providerName ? "selected" : ""}>${escapeHtml(providerLabel(name))}</option>`).join("")}</select></label>
    <label class="field route-model-field"><span>Upstream model</span><input class="route-model" value="${escapeHtml(model)}" list="models-${safeId(providerName)}" spellcheck="false" ${provider.fixedModel ? "readonly" : ""}></label>
    <label class="route-enabled"><input type="checkbox" class="route-enabled-input" ${route.enabled !== false ? "checked" : ""}> Enabled</label>
    <div class="route-actions"><button class="mini-button" data-route-action="up" title="Move route up">↑</button><button class="mini-button" data-route-action="down" title="Move route down">↓</button><button class="mini-button delete" data-route-action="delete" title="Delete route">×</button></div>
    <div class="route-limits">${limitInputsHtml("data-route-limit", route.limits || {}, "Route ")}</div>
  </div>`;
}

function updateRoutePriorities(card) {
  $$(".route-row", card).forEach((row, index) => {
    $(".route-priority", row).textContent = String(index + 1).padStart(2, "0");
  });
  const count = $$(".route-row", card).length;
  $(".model-route-count", card).textContent = String(count);
}

const REASONING_CHOICES = [["none", "None"], ["minimal", "Minimal"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra high"], ["max", "Max"]];

function modelReasoningHtml(publicModel) {
  const selected = settings.modelReasoning?.[publicModel] || "";
  const globalDefault = settings.server.reasoningEffort || "";
  const inheritLabel = globalDefault
    ? `Inherit global default · ${globalDefault}`
    : "Inherit global default · provider default";
  const options = [`<option value="">${escapeHtml(inheritLabel)}</option>`,
    ...REASONING_CHOICES.map(([value, label]) => `<option value="${value}" ${value === selected ? "selected" : ""}>${label}</option>`)
  ].join("");
  const hint = selected
    ? `Overrides the global default${globalDefault ? ` (${globalDefault})` : ""}. A request can still override it.`
    : `Using the global default${globalDefault ? ` (${globalDefault})` : " (provider default)"}. A request can still override it.`;
  return `<label class="field model-reasoning-field"><span>Reasoning effort</span><select class="model-reasoning" data-model-reasoning>${options}</select><small class="model-reasoning-hint">${escapeHtml(hint)}</small></label>`;
}

function modelConcurrentHtml(publicModel) {
  const value = settings.modelConcurrent?.[publicModel] ?? "";
  return `<label class="field model-concurrent-field"><span>Concurrent requests</span><input type="number" class="model-concurrent" min="0" step="1" value="${value}" placeholder="no limit"><small>Max requests running at once for this model, across every provider. Empty or 0 means no limit.</small></label>`;
}

function readModelConcurrent(card) {
  const raw = $(".model-concurrent", card)?.value.trim() || "";
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error("Model concurrent requests must be a whole number of 0 or more.");
  return value;
}

function updateModelReasoningHint(card) {
  const select = $(".model-reasoning", card);
  const hint = $(".model-reasoning-hint", card);
  if (!select || !hint) return;
  const globalDefault = settings.server.reasoningEffort || "";
  hint.textContent = select.value
    ? `Overrides the global default${globalDefault ? ` (${globalDefault})` : ""}. A request can still override it.`
    : `Using the global default${globalDefault ? ` (${globalDefault})` : " (provider default)"}. A request can still override it.`;
}

function modelCardHtml(publicModel, routes, index) {
  const usage = settings.usage?.models?.[publicModel] || {};
  return `<article class="model-card">
    <header class="model-card-header"><h3 class="model-title" title="${escapeHtml(publicModel)}">${escapeHtml(publicModel)}</h3><span class="model-route-count"></span><span class="num model-usage">${number(usage.rpm)}</span><span class="num model-usage">${number(usage.rpd)}</span><span class="num model-usage">${number(usage.tpd)}</span><button class="button danger small" data-delete-model type="button">Delete</button></header>
    <div class="model-card-body"><div class="model-meta-fields"><label class="field public-model-field"><span>Public model ID</span><input class="model-public" value="${escapeHtml(publicModel)}" spellcheck="false" placeholder="my-fast-model"><small>Clients send this name in their request.</small></label>${modelReasoningHtml(publicModel)}${modelConcurrentHtml(publicModel)}</div>
      <div class="routes-label"><strong>Fallback routes · first available wins</strong><span>Arrows change priority</span></div>
      <div class="routes-list">${routes.map(route => routeHtml(route)).join("")}</div>
      <div class="model-card-footer"><p>Retries happen only before response streaming starts.</p><button class="button ghost small" data-add-route type="button">Add route</button></div>
    </div>
  </article>`;
}

function renderModels() {
  renderCatalogs();
  renderProviderModelCatalog();
  const entries = Object.entries(settings.models);
  $("#models-list").innerHTML = entries.length ? entries.map(([name, routes], index) => modelCardHtml(name, routes, index)).join("") : `<div class="data-empty">No public models yet. Add one to start routing requests.</div>`;
  $$(".model-card").forEach(updateRoutePriorities);
}

function readProviderCard(name) {
  const card = $(`[data-provider-card="${CSS.escape(name)}"]`);
  const current = settings.providers[name];
  const result = {
    enabled: $("[data-field='enabled']", card).checked,
    authHeader: $("[data-field='authHeader']", card).value,
    baseUrl: current.baseUrl,
    title: $("[data-field='title']", card).value.trim(),
    description: $("[data-field='description']", card).value.trim(),
    visibility: $("[data-field='visibility']", card).value,
    upstreamApi: $("[data-field='upstreamApi']", card).value || null,
    transport: $("[data-field='transport']", card)?.value || null,
    proxyUrl: $("[data-field='proxyUrl']", card)?.value.trim() || null,
    ...($("[data-field='chatViaResponses']", card)?.checked && $("[data-field='upstreamApi']", card).value === "responses" ? { chatViaResponses: true } : {}),
    ...(name === "hanzo" ? { autoMint: $("[data-field='autoMint']", card)?.checked !== false } : {}),
    ...(current.fixedModel ? { fixedModel: current.fixedModel } : {})
  };
  const accountId = $("[data-field='accountId']", card);
  const baseUrl = $("[data-field='baseUrl']", card);
  if (accountId) result.accountId = accountId.value.trim();
  if (baseUrl) Object.assign(result, normalizeEndpoint(baseUrl.value, result.upstreamApi));
  result.limits = readLimits(card, "data-provider-limit");
  const changes = { add: [], replace: {}, remove: [] };
  const keyStatusChanges = {};
  const keyLimitChanges = {};
  for (const row of $$("[data-key-index]", card)) {
    const index = Number(row.dataset.keyIndex);
    if ($("[data-remove-key]", row).checked) changes.remove.push(index);
    else if ($("[data-replace-key]", row).value.trim()) changes.replace[index] = $("[data-replace-key]", row).value.trim();
    const enabled = $("[data-key-enabled]", row).checked;
    const savedDisabled = Boolean((current.keyStates || [])[index]?.disabled);
    if (enabled === savedDisabled) keyStatusChanges[index] = !enabled;
    const savedLimits = (current.keyStates || [])[index]?.limits || null;
    const nextLimits = readLimits(row, "data-key-limit", KEY_LIMIT_KINDS);
    if (JSON.stringify(savedLimits) !== JSON.stringify(nextLimits)) keyLimitChanges[index] = nextLimits;
  }
  changes.add = $("[data-add-keys]", card).value.split(/\r?\n/).map(key => key.trim()).filter(Boolean);
  if (changes.add.length || changes.remove.length || Object.keys(changes.replace).length) result.apiKeyChanges = changes;
  if (Object.keys(keyStatusChanges).length) result.keyStatusChanges = keyStatusChanges;
  if (Object.keys(keyLimitChanges).length) result.keyLimitChanges = keyLimitChanges;
  return result;
}

function collectSettings() {
  const update = {
    revision: settings.revision,
    removeProviders: [...removedProviders],
    server: {
      host: $("#server-host").value.trim(),
      port: Number($("#server-port").value),
      timeoutMs: Number($("#server-timeout").value),
      rateLimitRpm: Number($("#server-rate-limit").value) || 0,
      trustProxy: $("#server-trust-proxy").checked,
      logConversations: $("#server-log-conversations").checked,
      answerCacheTtlSec: Number($("#server-answer-cache").value) || 0,
      corsOrigins: $("#server-cors").value.split(",").map(value => value.trim()).filter(Boolean),
      reasoningEffort: $("#server-reasoning").value || null
    },
    providers: {},
    modelCatalogs: discoveredModels,
    modelAvailability: settings.modelAvailability || {},
    models: {},
    modelReasoning: {},
    modelConcurrent: {}
  };
  const newProxyKey = $("#new-proxy-key").value;
  if (newProxyKey) update.server.proxyApiKey = newProxyKey;
  for (const name of Object.keys(settings.providers)) update.providers[name] = readProviderCard(name);
  for (const card of $$(".model-card")) {
    const publicName = $(".model-public", card).value.trim();
    if (!publicName) throw new Error("Every model needs a public name.");
    if (update.models[publicName]) throw new Error(`Duplicate public model name: ${publicName}`);
    const routes = $$(".route-row", card).map(row => {
      const limits = readLimits(row, "data-route-limit");
      return {
        provider: $(".route-provider", row).value,
        model: $(".route-model", row).value.trim(),
        enabled: $(".route-enabled-input", row).checked,
        ...(limits ? { limits } : {})
      };
    });
    if (!routes.length) throw new Error(`${publicName} needs at least one provider route.`);
    update.models[publicName] = routes;
    const effort = $(".model-reasoning", card)?.value || "";
    if (effort) update.modelReasoning[publicName] = effort;
    const concurrent = readModelConcurrent(card);
    if (concurrent) update.modelConcurrent[publicName] = concurrent;
  }
  return update;
}

async function saveChanges() {
  if (!settings) return;
  const button = $("#save-settings");
  button.disabled = true;
  try {
    const update = collectSettings();
    const saved = await api("/admin/settings", { method: "PUT", body: JSON.stringify(update) });
    // PUT returns no usage; carry the current rolling usage/cache over to the fresh key states.
    const priorProviders = settings.providers || {};
    for (const [name, provider] of Object.entries(saved.providers || {})) {
      if (!provider?.keyStates) continue;
      const prior = priorProviders[name]?.keyStates || [];
      provider.keyStates = provider.keyStates.map((state, index) => ({
        ...state,
        ...(prior[index]?.usage ? { usage: prior[index].usage } : {}),
        ...(prior[index]?.cache ? { cache: prior[index].cache } : {})
      }));
    }
    settings = saved;
    if (update.server.proxyApiKey) sessionStorage.setItem("relay_proxy_key", update.server.proxyApiKey);
    discoveredModels = structuredClone(settings.modelCatalogs || {});
    savedProviderIds = new Set(Object.keys(settings.providers));
    removedProviders.clear();
    renderAll();
    setDirty(false);
    toast("Settings saved. Provider, key, model, and timeout changes are live. Restart only for host/port changes.");
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function testProvider(name, button) {
  const resultElement = $(`[data-provider-result="${safeId(name)}"]`);
  button.disabled = true;
  button.textContent = "Testing…";
  resultElement.className = "connection-result";
  resultElement.textContent = "Connecting to GET /models…";
  try {
    const result = await api(`/admin/providers/${encodeURIComponent(name)}/test`, {
      method: "POST",
      body: JSON.stringify({ provider: readProviderCard(name) })
    });
    health[name] = { state: result.ok ? "online" : "offline", message: result.message };
    discoveredModels[name] = result.models;
    resultElement.classList.add(result.ok ? "success" : "error");
    resultElement.textContent = `${result.message} ${result.latencyMs} ms`;
    if (result.ok) {
      if (settings.providers[name].fixedModel) discoveredModels[name] = [settings.providers[name].fixedModel];
      renderCatalogs();
      renderProviderModelCatalog();
      setDirty();
    }
    renderOverview();
  } catch (error) {
    resultElement.classList.add("error");
    resultElement.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Test connection";
  }
}

const COLLAPSED_ERROR_GROUPS_KEY = "relay_collapsed_error_groups";

function errorProviderName(error) {
  return error && typeof error.provider === "string" && error.provider.trim() ? error.provider : "proxy";
}

/** Group newest-first errors by provider. Group order follows the newest error in each group. */
function groupErrorsByProvider(errors) {
  const groups = new Map();
  for (const error of Array.isArray(errors) ? errors : []) {
    const provider = errorProviderName(error);
    const group = groups.get(provider);
    if (group) group.errors.push(error);
    else groups.set(provider, { provider, errors: [error] });
  }
  return [...groups.values()];
}

function loadCollapsedErrorGroups() {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLLAPSED_ERROR_GROUPS_KEY) || "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter(name => typeof name === "string") : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedErrorGroups(names) {
  try { localStorage.setItem(COLLAPSED_ERROR_GROUPS_KEY, JSON.stringify([...names].sort())); } catch { /* storage can be blocked */ }
}

function errorRowHtml(error) {
  const status = Number(error.status) || 0;
  const cls = status === 0 || status >= 500 ? "bad" : "warn";
  const target = [error.model, error.path].filter(Boolean).join(" · ");
  return `<div class="data-row log-row"><span class="status-code ${cls}">${status || "ERR"}</span><span class="dim">${escapeHtml(errorProviderName(error))}</span><span class="log-model mono dim" title="${escapeHtml(target)}">${escapeHtml(target || "—")}</span><span class="message" title="${escapeHtml(error.message)}">${escapeHtml(error.message)}</span><span class="num when">${escapeHtml(new Date(error.timestamp).toLocaleTimeString())}</span></div>`;
}

function errorGroupHtml(group, collapsed) {
  const count = group.errors.length;
  const id = `error-group-${safeId(group.provider)}`;
  return `<section class="error-group${collapsed ? " collapsed" : ""}" data-error-group="${escapeHtml(group.provider)}">
    <button class="error-group-head" type="button" role="button" aria-expanded="${collapsed ? "false" : "true"}" aria-controls="${id}" data-error-provider="${escapeHtml(group.provider)}"><span class="error-chevron" aria-hidden="true">›</span><span class="error-group-name">${escapeHtml(group.provider)}</span><span class="error-group-count">${count} error${count === 1 ? "" : "s"}</span></button>
    <div class="error-group-rows" id="${id}" ${collapsed ? "hidden" : ""}>${group.errors.map(errorRowHtml).join("")}</div>
  </section>`;
}

function errorGroupsHtml(errors, collapsedNames = new Set()) {
  const groups = groupErrorsByProvider(errors);
  if (!groups.length) return `<div class="data-empty">No errors logged.</div>`;
  return groups.map(group => errorGroupHtml(group, collapsedNames.has(group.provider))).join("");
}

function setErrorGroupCollapsed(group, collapsed) {
  const head = $(".error-group-head", group);
  const rows = $(".error-group-rows", group);
  group.classList.toggle("collapsed", collapsed);
  if (head) head.setAttribute("aria-expanded", String(!collapsed));
  if (rows) rows.hidden = collapsed;
}

function collapsedErrorGroupNames() {
  const names = new Set();
  for (const group of $$(".error-group")) {
    if (!group.classList.contains("collapsed")) continue;
    const provider = $(".error-group-head", group)?.dataset.errorProvider;
    if (provider) names.add(provider);
  }
  return names;
}

function updateErrorGroupToggle() {
  const button = $("#toggle-error-groups");
  if (!button) return;
  const heads = $$(".error-group-head");
  button.hidden = heads.length === 0;
  const allCollapsed = heads.length > 0 && heads.every(head => head.getAttribute("aria-expanded") === "false");
  button.textContent = allCollapsed ? "Expand all" : "Collapse all";
}

function renderErrorGroups(errors) {
  $("#errors-list").innerHTML = errorGroupsHtml(errors, loadCollapsedErrorGroups());
  updateErrorGroupToggle();
}

async function loadErrors() {
  const list = $("#errors-list");
  list.innerHTML = `<div class="data-empty">Loading errors…</div>`;
  try {
    const result = await api("/admin/errors?limit=200");
    renderErrorGroups(result.data);
  } catch (error) {
    list.innerHTML = `<div class="data-empty">Could not load errors: ${escapeHtml(error.message)}</div>`;
  }
}

function chatContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(part => (typeof part === "string" ? part : part?.text ?? JSON.stringify(part))).join("");
  return content == null ? "" : JSON.stringify(content, null, 2);
}

const CHAT_PAGE_SIZE = 25;
let chatsOffset = 0;
let chatsTotal = 0;

function chatBodyHtml(conversation) {
  const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
  const rows = messages.map(message => {
    const role = message && typeof message === "object" ? message.role || "?" : "?";
    const text = message && typeof message === "object" ? chatContentText(message.content) : chatContentText(message);
    return `<div class="chat-msg"><span class="chat-role">${escapeHtml(role)}</span><pre>${escapeHtml(text)}</pre></div>`;
  }).join("");
  const reply = conversation.response || {};
  const out = [
    reply.reasoning ? `<div class="chat-msg"><span class="chat-role">reasoning</span><pre>${escapeHtml(reply.reasoning)}</pre></div>` : "",
    reply.content ? `<div class="chat-msg"><span class="chat-role">assistant</span><pre>${escapeHtml(reply.content)}</pre></div>` : "",
    reply.toolCalls ? `<div class="chat-msg"><span class="chat-role">tool calls</span><pre>(tool calls in reply)</pre></div>` : ""
  ].join("");
  return `${rows}${out || '<div class="data-empty">No reply captured.</div>'}`;
}

function costLabel(conversation) {
  if (typeof conversation.costUsd !== "number") return "—";
  return `$${conversation.costUsd < 0.01 ? conversation.costUsd.toFixed(4) : conversation.costUsd.toFixed(2)}`;
}

function chatSummaryHtml(conversation) {
  const when = new Date(conversation.at).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const status = Number(conversation.status) || 0;
  const cls = status >= 500 || !status ? "bad" : status >= 400 ? "warn" : "ok";
  return `<details class="chat-item" data-chat-id="${escapeHtml(conversation.id)}"><summary><strong title="${escapeHtml(conversation.preview || "")}">${escapeHtml(conversation.model)}</strong><span class="chat-provider">${escapeHtml(conversation.provider)}</span><span class="chat-time">${escapeHtml(when)}</span><span class="chat-stream">${conversation.stream ? "stream" : "sync"}</span><span class="num chat-status status-code ${cls}">${status || "ERR"}</span><span class="num chat-ms">${escapeHtml(conversation.durationMs)}</span><span class="num chat-msgs">${escapeHtml(conversation.messageCount || 0)}</span><span class="num chat-cost">${escapeHtml(costLabel(conversation))}</span></summary><div class="chat-body" data-chat-body>Loading…</div></details>`;
}

async function loadChatBody(details) {
  if (details.dataset.loaded === "true") return;
  const id = details.dataset.chatId;
  const body = $("[data-chat-body]", details);
  if (!id || !body) return;
  details.dataset.loaded = "true";
  try {
    const conversation = await api(`/admin/conversations/${encodeURIComponent(id)}`);
    body.innerHTML = chatBodyHtml(conversation);
  } catch (error) {
    details.dataset.loaded = "";
    body.innerHTML = `<div class="data-empty">Could not load chat: ${escapeHtml(error.message)}</div>`;
  }
}

function updateLoadMoreChats() {
  const button = $("#load-more-chats");
  if (button) button.hidden = chatsOffset >= chatsTotal;
}

async function loadChats() {
  const list = $("#chats-list");
  const summary = $("#chats-summary");
  chatsOffset = 0;
  chatsTotal = 0;
  list.innerHTML = `<div class="data-empty">Loading conversations…</div>`;
  try {
    const data = await api(`/admin/conversations?limit=${CHAT_PAGE_SIZE}&offset=0`);
    chatsOffset = data.count;
    chatsTotal = data.total;
    if (summary) {
      const costs = data.conversations.map(c => c.costUsd).filter(c => typeof c === "number");
      const total = costs.reduce((sum, c) => sum + c, 0);
      const costText = costs.length ? ` · est. $${total < 0.01 ? total.toFixed(4) : total.toFixed(2)} on this page` : "";
      summary.textContent = `${data.total} saved conversation${data.total === 1 ? "" : "s"}${costText} · ${data.file}`;
    }
    list.innerHTML = data.conversations.length ? data.conversations.map(chatSummaryHtml).join("") : `<div class="data-empty">No conversations saved yet.</div>`;
  } catch (error) {
    list.innerHTML = `<div class="data-empty">Could not load conversations: ${escapeHtml(error.message)}</div>`;
  } finally {
    updateLoadMoreChats();
  }
}

async function loadMoreChats() {
  const list = $("#chats-list");
  const button = $("#load-more-chats");
  if (button) button.disabled = true;
  try {
    const data = await api(`/admin/conversations?limit=${CHAT_PAGE_SIZE}&offset=${chatsOffset}`);
    chatsOffset += data.count;
    chatsTotal = data.total;
    if (data.conversations.length) list.insertAdjacentHTML("beforeend", data.conversations.map(chatSummaryHtml).join(""));
    updateLoadMoreChats();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

$("#chats-list").addEventListener("toggle", event => {
  const details = event.target;
  if (details instanceof HTMLDetailsElement && details.open && details.classList.contains("chat-item")) void loadChatBody(details);
}, true);
$("#load-more-chats")?.addEventListener("click", loadMoreChats);

$("#playground-send")?.addEventListener("click", () => { void sendPlayground(); });
$("#refresh-chats")?.addEventListener("click", loadChats);
$("#clear-chats")?.addEventListener("click", async () => {
  if (!confirm("Clear all saved conversations? This cannot be undone.")) return;
  try {
    await api("/admin/conversations", { method: "DELETE" });
    toast("Saved conversations cleared.");
    await loadChats();
  } catch (error) {
    toast(error.message, "error");
  }
});

$("#errors-list").addEventListener("click", event => {
  const head = event.target.closest(".error-group-head");
  if (!head) return;
  const group = head.closest(".error-group");
  if (!group) return;
  setErrorGroupCollapsed(group, head.getAttribute("aria-expanded") !== "false");
  saveCollapsedErrorGroups(collapsedErrorGroupNames());
  updateErrorGroupToggle();
});

$("#toggle-error-groups")?.addEventListener("click", () => {
  const heads = $$(".error-group-head");
  const collapse = heads.some(head => head.getAttribute("aria-expanded") !== "false");
  const names = new Set();
  for (const head of heads) {
    const group = head.closest(".error-group");
    if (group) setErrorGroupCollapsed(group, collapse);
    if (collapse) {
      const provider = head.dataset.errorProvider;
      if (provider) names.add(provider);
    }
  }
  saveCollapsedErrorGroups(names);
  updateErrorGroupToggle();
});

$("#refresh-errors").addEventListener("click", loadErrors);
$("#clear-errors").addEventListener("click", async () => {
  if (!confirm("Clear errors.log? This cannot be undone.")) return;
  try {
    await api("/admin/errors", { method: "DELETE" });
    toast("Error log cleared.");
    await loadErrors();
  } catch (error) {
    toast(error.message, "error");
  }
});

const HF_TOKEN_SOURCES = {
  settings: "A saved token is stored in settings.json (hidden here).",
  env: "Using HF_TOKEN from the server environment.",
  hfnode: "Using the token saved by hfnode.",
  none: "No token found. Set HF_TOKEN, sign in with hfnode, or save a token here."
};
let hfConfig = null;
let hfPollTimer = null;
let hfLoaded = false;

function hfErrorText(message) {
  const text = String(message || "Upload failed.");
  if (/fetch failed|Failed to fetch|ECONNREFUSED|ENOTFOUND|UND_ERR_|ETIMEDOUT|ECONNRESET/i.test(text)) {
    return `Could not reach Hugging Face: ${text}`;
  }
  return text;
}

function renderHfAvailability() {
  const available = hfConfig !== null;
  for (const id of ["#hf-save", "#hf-roll", "#hf-upload"]) {
    const button = $(id);
    if (button) button.disabled = !available;
  }
  const box = $("#hf-export-status");
  if (box && !available) box.textContent = "Hugging Face export is not available on this server build. Restart the proxy to load it.";
}

function renderHfStatus(status) {
  const pill = $("#hf-export-state");
  const box = $("#hf-export-status");
  const button = $("#hf-upload");
  if (!pill || !box || !button) return;
  const labels = { idle: hfConfig?.repoId ? "ready" : "not configured", running: "uploading", success: "uploaded", error: "error" };
  const state = status?.state || "idle";
  pill.className = `state-text${state === "error" ? " bad" : state === "success" ? " good" : ""}`;
  pill.textContent = labels[state] || "idle";
  const running = state === "running";
  button.disabled = running || hfConfig === null;
  button.textContent = running ? "Uploading…" : "Upload conversations";
  box.className = `export-status ${state === "success" ? "success" : state === "error" ? "error" : ""}`;
  if (running) {
    box.textContent = status.message || "Uploading conversations.jsonl…";
    return;
  }
  if (state === "success" && status.result) {
    const result = status.result;
    const url = /^https?:\/\//.test(result.url || "") ? result.url : "";
    box.innerHTML = `${escapeHtml(status.message || "Upload finished.")}${url ? ` <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open on Hugging Face</a>` : ""}<span class="export-hint">${escapeHtml(result.path)} · ${escapeHtml(String(result.bytes))} bytes${result.commit ? ` · commit ${escapeHtml(result.commit.slice(0, 12))}` : ""}${result.created ? " · repo created" : ""}</span>`;
    return;
  }
  if (state === "error") {
    box.textContent = hfErrorText(status.message);
    return;
  }
  box.textContent = hfConfig?.repoId ? "Ready. The upload runs in the background and does not block requests." : "Set a dataset repo, then upload.";
}

function renderHfRoll(roll) {
  const line = $("#hf-roll-status");
  if (!line) return;
  if (!roll) { line.textContent = ""; return; }
  const prefix = roll.prefix || "";
  const when = roll.lastArchivedAt ? ` · last batch ${new Date(roll.lastArchivedAt).toLocaleTimeString()}` : "";
  const busy = roll.state === "rolling" ? " A roll-up is running now." : "";
  const count = roll.archived ? ` ${roll.archived} batch${roll.archived === 1 ? "" : "es"} archived.` : "";
  const error = roll.lastError ? ` Last roll error: ${hfErrorText(roll.lastError)}` : "";
  line.textContent = `Automatic batches: every ${roll.batch} conversations, the oldest ${roll.batch} are moved and uploaded as ${prefix}00001.jsonl, ${prefix}00002.jsonl, … ${roll.enabled ? "Automatic archiving is on." : "Save a dataset repo and token to turn it on."}${count}${when}.${busy}${error}`;
}

function applyHfConfig(config) {
  hfConfig = config;
  hfLoaded = true;
  if (settings && typeof config.revision === "number") settings.revision = config.revision;
  $("#hf-repo").value = config.repoId || "";
  $("#hf-path").value = config.path || "conversations.jsonl";
  $("#hf-create").checked = config.create !== false;
  $("#hf-private").checked = config.private !== false;
  $("#hf-token").value = "";
  const clearRow = $("#hf-clear-token-row");
  const clearBox = $("#hf-clear-token");
  if (clearBox) clearBox.checked = false;
  if (clearRow) clearRow.hidden = config.tokenSource !== "settings";
  $("#hf-token-source").textContent = HF_TOKEN_SOURCES[config.tokenSource] || HF_TOKEN_SOURCES.none;
  renderHfStatus(config.status);
  renderHfRoll(config.roll);
}

function startHfPolling(failures = 0) {
  clearTimeout(hfPollTimer);
  hfPollTimer = setTimeout(async () => {
    try {
      const config = await api("/admin/export/huggingface");
      hfConfig = config;
      if (settings && typeof config.revision === "number") settings.revision = config.revision;
      renderHfStatus(config.status);
      renderHfRoll(config.roll);
      const state = config.status?.state || "idle";
      if (state === "running") {
        startHfPolling(0);
      } else if (state === "success") {
        toast("Chat log uploaded to Hugging Face.");
      } else if (state === "error") {
        toast(hfErrorText(config.status.message), "error");
      }
    } catch (error) {
      // Keep polling through transient failures so the upload button cannot get stuck.
      if (failures < 8) {
        startHfPolling(failures + 1);
      } else {
        toast(`Could not refresh the Hugging Face upload status: ${error.message}`, "error");
        await loadHfExport(false);
      }
    }
  }, 1500);
}

async function loadHfExport(applyFields = true) {
  try {
    const config = await api("/admin/export/huggingface");
    if (applyFields) applyHfConfig(config);
    else {
      hfConfig = config;
      if (settings && typeof config.revision === "number") settings.revision = config.revision;
      renderHfStatus(config.status);
      renderHfRoll(config.roll);
    }
    if (config.status?.state === "running") startHfPolling();
  } catch (error) {
    hfConfig = null;
    hfLoaded = false;
    if (error.status === 404) {
      renderHfAvailability();
      return;
    }
    if (applyFields) toast(`Could not load Hugging Face settings: ${error.message}`, "error");
  }
}

$("#hf-save")?.addEventListener("click", async () => {
  const button = $("#hf-save");
  button.disabled = true;
  try {
    const token = $("#hf-token").value.trim();
    const clearToken = Boolean($("#hf-clear-token")?.checked) && !token;
    const config = await api("/admin/export/huggingface", { method: "PUT", body: JSON.stringify({
      repoId: $("#hf-repo").value.trim(),
      path: $("#hf-path").value.trim() || "conversations.jsonl",
      create: $("#hf-create").checked,
      private: $("#hf-private").checked,
      ...(token ? { token } : {}),
      ...(clearToken ? { token: "" } : {})
    }) });
    applyHfConfig(config);
    toast("Hugging Face export settings saved.");
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#hf-roll")?.addEventListener("click", async () => {
  if (!hfConfig?.repoId) return toast("Save a dataset repo before archiving a batch.", "error");
  if (!hfConfig.hasToken) return toast("Save a Hugging Face token before archiving a batch.", "error");
  const button = $("#hf-roll");
  const statusLine = $("#hf-roll-status");
  const previous = statusLine ? statusLine.textContent : "";
  button.disabled = true;
  const label = button.textContent;
  button.textContent = "Archiving…";
  if (statusLine) statusLine.textContent = "Archiving one batch of conversations to Hugging Face…";
  try {
    const result = await api("/admin/export/huggingface/roll", { method: "POST" });
    if (result.roll) renderHfRoll(result.roll);
    toast(result.message || "Batch finished.");
    await loadChats();
  } catch (error) {
    toast(hfErrorText(error.message), "error");
    if (statusLine) statusLine.textContent = previous;
    await loadHfExport(false);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

$("#hf-upload")?.addEventListener("click", async () => {
  if (!hfConfig?.repoId) return toast("Save a dataset repo before uploading.", "error");
  const button = $("#hf-upload");
  button.disabled = true;
  try {
    await api("/admin/export/huggingface", { method: "POST" });
    renderHfStatus({ state: "running", message: `Uploading conversations.jsonl to ${hfConfig.repoId}…` });
    startHfPolling();
  } catch (error) {
    button.disabled = false;
    toast(error.message, "error");
    // A 409 means another tab/job is uploading: attach to its polling.
    if (error.status === 409) { await loadHfExport(false); startHfPolling(); }
  }
});

function showView(name) {
  if (!viewMeta[name]) name = "overview";
  currentView = name;
  if (name === "overview") void loadOverviewData();
  if (name === "errors") void loadErrors();
  if (name === "audit") void loadAudit();
  if (name === "proxies") void loadProxies();
  if (name === "chats") { void loadChats(); void loadHfExport(); }
  if (name === "playground") renderPlaygroundModels();
  $$(".view").forEach(view => { view.hidden = view.id !== `view-${name}`; });
  $$(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.viewTarget === name));
  const [title, description] = viewMeta[name];
  $("#page-title").textContent = title;
  $("#page-description").textContent = description;
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  syncActivePolling();
}

$("#login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("#login-form button[type='submit']");
  button.disabled = true;
  sessionStorage.setItem("relay_proxy_key", $("#login-key").value);
  await loadSettings();
  button.disabled = false;
});

$("#logout").addEventListener("click", () => {
  sessionStorage.removeItem("relay_proxy_key");
  location.reload();
});

$("#add-provider").addEventListener("click", () => {
  $("#add-provider-form").hidden = false;
  $("#provider-id").focus();
});
$("#cancel-provider").addEventListener("click", () => { $("#add-provider-form").hidden = true; });
$("#add-provider-form").addEventListener("submit", event => {
  event.preventDefault();
  const name = $("#provider-id").value.trim();
  if (Object.hasOwn(settings.providers, name) || ["constructor", "prototype", "__proto__"].includes(name)) return toast("Choose a unique provider ID.", "error");
  if (removedProviders.has(name)) return toast("Save the deletion before reusing this provider ID.", "error");
  let endpoint;
  try { endpoint = normalizeEndpoint($("#provider-url").value, $("#provider-upstream").value); } catch (error) { return toast(error.message, "error"); }
  // Preserve all existing fields, including unsaved key edits, when adding a card.
  const draftCards = $$("[data-provider-card]").map(card => card.cloneNode(true));
  settings.providers[name] = { enabled: true, ...endpoint, title: $("#provider-title").value.trim() || name, description: $("#provider-description").value.trim(), visibility: $("#provider-visibility").value, authHeader: $("#provider-auth").value, ...(endpoint.upstreamApi === "responses" && $("#provider-chat-translation").checked ? { chatViaResponses: true } : {}), ...($("#provider-transport").value === "curl" ? { transport: "curl" } : {}), ...($("#provider-proxy").value.trim() ? { proxyUrl: $("#provider-proxy").value.trim() } : {}), hasApiKey: false, apiKeyCount: 0 };
  renderProviders();
  for (const draft of draftCards) {
    const fresh = $(`[data-provider-card="${CSS.escape(draft.dataset.providerCard)}"]`);
    fresh.replaceWith(draft);
  }
  renderCatalogs();
  renderProviderModelCatalog();
  renderOverview();
  $("#add-provider-form").reset();
  $("#add-provider-form").hidden = true;
  setDirty();
  toast("Provider added. Add its keys and save before testing the connection.");
});

$("#export-settings").addEventListener("click", async () => {
  const button = $("#export-settings");
  button.disabled = true;
  try {
    const data = await api("/admin/settings/export");
    const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `relay-settings-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    toast("Settings downloaded. The file has no keys or tokens.");
  } catch (error) {
    toast(`Could not export settings: ${error.message}`, "error");
  } finally {
    button.disabled = false;
  }
});

$("#generate-proxy-key").addEventListener("click", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = "sk-" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  $("#new-proxy-key").value = key;
  $("#new-proxy-key").type = "text";
  setDirty();
  toast("Copy your new key now, then save. This one key works for every enabled model.");
});
$("#restart-server")?.addEventListener("click", async () => {
  if (!confirm("Restart the proxy? In-flight requests finish first, then this page reconnects.")) return;
  const button = $("#restart-server");
  button.disabled = true;
  button.textContent = "Restarting…";
  $("#dirty-indicator").textContent = "Restarting server…";
  try {
    await api("/admin/restart", { method: "POST" });
  } catch (error) {
    toast(`Restart request failed: ${error.message}`, "error");
    button.disabled = false;
    button.textContent = "Restart";
    return;
  }
  toast("Restarting. Waiting for the server to answer…");
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const response = await fetch("/health", { cache: "no-store" });
      if (response.ok) {
        location.reload();
        return;
      }
    } catch { /* the server is expected to be down for a moment */ }
  }
  toast("The server did not answer after the restart. Check the server logs.", "error");
  button.disabled = false;
  button.textContent = "Restart";
  $("#dirty-indicator").textContent = "Restart did not complete";
});
$("#save-settings").addEventListener("click", saveChanges);
$("#add-model").addEventListener("click", () => {
  try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
  const provider = Object.keys(settings.providers).find(name => settings.providers[name].enabled) || Object.keys(settings.providers)[0];
  if (!provider) return toast("Add a provider first.", "error");
  const fixedModel = settings.providers[provider].fixedModel;
  let counter = Object.keys(settings.models).length + 1;
  let name = `my-model-${counter}`;
  while (Object.hasOwn(settings.models, name)) name = `my-model-${++counter}`;
  settings.models[name] = [{ provider, model: fixedModel || name, enabled: true }];
  renderModels();
  setDirty();
  showView("models");
  const input = $$(".model-public").at(-1);
  input?.focus();
  input?.select();
});

function updateManualModelProvider() {
  const provider = settings.providers[$("#manual-model-provider").value];
  const input = $("#manual-model-id");
  input.readOnly = Boolean(provider?.fixedModel);
  input.value = provider?.fixedModel || "";
}

$("#add-model-id").addEventListener("click", () => {
  if (!Object.keys(settings.providers).length) return toast("Add a provider first.", "error");
  $("#manual-model-provider").innerHTML = Object.keys(settings.providers).map(name => `<option value="${escapeHtml(name)}" ${name === activeCatalogProvider ? "selected" : ""}>${escapeHtml(providerLabel(name))}</option>`).join("");
  updateManualModelProvider();
  $("#add-model-id-form").hidden = false;
  $("#manual-model-id").focus();
});
$("#manual-model-provider").addEventListener("change", updateManualModelProvider);
$("#cancel-model-id").addEventListener("click", () => { $("#add-model-id-form").hidden = true; });
$("#add-model-id-form").addEventListener("submit", event => {
  event.preventDefault();
  const provider = $("#manual-model-provider").value;
  const model = $("#manual-model-id").value.trim();
  const publicId = $("#manual-public-id").value.trim() || model;
  const enabled = $("#manual-model-enabled").checked;
  if (!settings.providers[provider]) return toast("Select an existing provider.", "error");
  if (!model || !publicId || ["__proto__", "constructor", "prototype"].includes(publicId)) return toast("Enter a valid model ID.", "error");
  if (settings.providers[provider].fixedModel && model !== settings.providers[provider].fixedModel) return toast("This provider is locked to its specified model.", "error");
  try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
  discoveredModels[provider] = [...new Set([...(discoveredModels[provider] || []), model])];
  settings.modelAvailability ||= {};
  settings.modelAvailability[provider] ||= {};
  settings.modelAvailability[provider][model] = enabled;
  settings.models[publicId] ||= [];
  const existing = settings.models[publicId].find(route => route.provider === provider && route.model === model);
  if (existing) existing.enabled = enabled;
  else settings.models[publicId].push({ provider, model, enabled });
  activeCatalogProvider = provider;
  $("#add-model-id-form").reset();
  $("#add-model-id-form").hidden = true;
  renderModels();
  renderOverview();
  setDirty();
  toast("Model ID added. Save changes to apply.");
});

$("#catalog-search").addEventListener("input", renderProviderModelCatalog);
$("#refresh-catalog").addEventListener("click", async () => {
  const providerButton = $(`[data-test-provider="${CSS.escape(activeCatalogProvider)}"]`);
  const button = $("#refresh-catalog");
  button.disabled = true;
  try {
    await testProvider(activeCatalogProvider, providerButton);
    const result = $(`[data-provider-result="${safeId(activeCatalogProvider)}"]`);
    toast(result.textContent, result.classList.contains("error") ? "error" : "success");
  } finally { button.disabled = false; }
});

document.addEventListener("click", async event => {
  const deleteProvider = event.target.closest("[data-delete-provider]");
  if (deleteProvider) {
    const name = deleteProvider.dataset.deleteProvider;
    if (!confirm(`Remove ${providerLabel(name)}? Its keys, catalog, and routes will be deleted when you save. Models without remaining routes are also removed.`)) return;
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    if (savedProviderIds.has(name)) removedProviders.add(name);
    delete settings.providers[name];
    delete discoveredModels[name];
    delete settings.modelCatalogs?.[name];
    delete settings.modelAvailability?.[name];
    for (const [model, routes] of Object.entries(settings.models)) {
      settings.models[model] = routes.filter(route => route.provider !== name);
      if (!settings.models[model].length) delete settings.models[model];
    }
    deleteProvider.closest(".provider-card").remove();
    renderModels();
    renderOverview();
    setDirty();
    toast("Provider marked for removal. Save changes to apply.");
  }
  const tab = event.target.closest("[data-catalog-provider]");
  if (tab) { activeCatalogProvider = tab.dataset.catalogProvider; $("#catalog-search").value = ""; renderProviderModelCatalog(); }
  const globalBulk = event.target.closest("[data-global-models]");
  if (globalBulk) {
    if (globalBulk.dataset.globalModels === "false" && !confirm("Disable every known model across all providers?")) return;
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    settings.modelAvailability ||= {};
    for (const name of Object.keys(settings.providers)) {
      settings.modelAvailability[name] ||= {};
      for (const model of catalogModels(name)) {
        settings.modelAvailability[name][model] = globalBulk.dataset.globalModels === "true";
        if (globalBulk.dataset.globalModels === "true") enableCatalogRoute(name, model);
      }
    }
    renderModels();
    setDirty();
  }
  const bulk = event.target.closest("[data-bulk-models]");
  if (bulk) {
    const models = catalogModels(activeCatalogProvider);
    if (!models.length) return toast("Fetch the provider model catalog first.", "error");
    settings.modelAvailability ||= {};
    settings.modelAvailability[activeCatalogProvider] ||= {};
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    for (const model of models) {
      settings.modelAvailability[activeCatalogProvider][model] = bulk.dataset.bulkModels === "true";
      if (bulk.dataset.bulkModels === "true") enableCatalogRoute(activeCatalogProvider, model);
    }
    renderModels();
    setDirty();
  }
  const renameModel = event.target.closest("[data-catalog-rename]");
  if (renameModel) {
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    const upstreamModel = renameModel.dataset.catalogRename;
    const existing = Object.entries(settings.models).find(([, routes]) => routes.some(route => route.provider === activeCatalogProvider && route.model === upstreamModel));
    const publicId = prompt(`Public model ID for ${upstreamModel}. The upstream model ID stays unchanged.`, existing?.[0] || upstreamModel)?.trim();
    if (!publicId) return;
    if (publicId.length > 300 || ["__proto__", "constructor", "prototype"].includes(publicId)) return toast("Choose a valid public model ID of at most 300 characters.", "error");
    if (existing && existing[0] !== publicId && Object.hasOwn(settings.models, publicId)) return toast("That public ID already exists. Edit its fallback chain instead.", "error");
    if (existing && existing[0] !== publicId) {
      settings.models[publicId] = existing[1];
      delete settings.models[existing[0]];
    } else if (!existing) {
      settings.models[publicId] ||= [];
      if (!settings.models[publicId].some(route => route.provider === activeCatalogProvider && route.model === upstreamModel)) settings.models[publicId].push({ provider: activeCatalogProvider, model: upstreamModel, enabled: true });
    }
    renderModels();
    setDirty();
    toast(`Clients will request ${publicId}. Save changes to apply the rename.`);
  }
  const catalogRoute = event.target.closest("[data-catalog-route]");
  if (catalogRoute) {
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    const model = catalogRoute.dataset.catalogRoute;
    settings.models[model] ||= [];
    if (!settings.models[model].some(route => route.provider === activeCatalogProvider && route.model === model)) {
      settings.models[model].push({ provider: activeCatalogProvider, model, enabled: true });
      renderModels();
      setDirty();
      toast("Added provider route. Save changes to expose this model.");
    } else toast("This route is already configured.");
  }
  const viewButton = event.target.closest("[data-view-target]");
  if (viewButton) showView(viewButton.dataset.viewTarget);
  const testButton = event.target.closest("[data-test-provider]");
  if (testButton) await testProvider(testButton.dataset.testProvider, testButton);
  const copyButton = event.target.closest("[data-copy]");
  if (copyButton) {
    await navigator.clipboard.writeText($(`#${copyButton.dataset.copy}`).value);
    toast("Base URL copied to clipboard.");
  }
  const deleteModel = event.target.closest("[data-delete-model]");
  if (deleteModel && confirm("Delete this public model and all of its routes?")) {
    deleteModel.closest(".model-card").remove();
    setDirty();
  }
  const addRoute = event.target.closest("[data-add-route]");
  if (addRoute) {
    const card = addRoute.closest(".model-card");
    const publicName = $(".model-public", card).value.trim();
    const provider = Object.keys(settings.providers)[0];
    $(".routes-list", card).insertAdjacentHTML("beforeend", routeHtml({ provider, model: settings.providers[provider].fixedModel || publicName, enabled: true }));
    updateRoutePriorities(card);
    setDirty();
  }
  const routeAction = event.target.closest("[data-route-action]");
  if (routeAction) {
    const row = routeAction.closest(".route-row");
    const card = row.closest(".model-card");
    if (routeAction.dataset.routeAction === "up" && row.previousElementSibling) row.previousElementSibling.before(row);
    if (routeAction.dataset.routeAction === "down" && row.nextElementSibling) row.nextElementSibling.after(row);
    if (routeAction.dataset.routeAction === "delete") {
      if ($$(".route-row", card).length === 1) return toast("A public model needs at least one route.", "error");
      row.remove();
    }
    updateRoutePriorities(card);
    setDirty();
  }
});

document.addEventListener("input", event => {
  if (!settings || !event.target.closest("#dashboard")) return;
  if (event.target.closest("#hf-export-panel")) return;
  if (event.target.id === "catalog-search") return;
  if (event.target.matches(".model-public")) {
    event.target.closest(".model-card").querySelector(".model-title").textContent = event.target.value || "Untitled model";
  }
  setDirty();
});

document.addEventListener("change", event => {
  if (!settings || !event.target.closest("#dashboard")) return;
  if (event.target.closest("#hf-export-panel")) return;
  if (event.target.id === "catalog-search") return;
  if (event.target.matches("[data-catalog-model]")) {
    settings.modelAvailability ||= {};
    settings.modelAvailability[activeCatalogProvider] ||= {};
    const model = event.target.dataset.catalogModel;
    const enabled = event.target.checked;
    try { syncModelDraft(); } catch (error) { return toast(error.message, "error"); }
    settings.modelAvailability[activeCatalogProvider][model] = enabled;
    if (enabled) enableCatalogRoute(activeCatalogProvider, model);
    renderModels();
  }
  if (event.target.matches("[data-field='upstreamApi']")) {
    const card = event.target.closest(".provider-card");
    const toggle = $("[data-field='chatViaResponses']", card);
    toggle.disabled = event.target.value !== "responses";
    if (toggle.disabled) toggle.checked = false;
  }
  if (event.target.matches(".route-provider")) {
    const row = event.target.closest(".route-row");
    const name = event.target.value;
    const fixedModel = settings.providers[name].fixedModel;
    const modelInput = $(".route-model", row);
    modelInput.readOnly = Boolean(fixedModel);
    if (fixedModel) modelInput.value = fixedModel;
    modelInput.setAttribute("list", `models-${safeId(name)}`);
  }
  setDirty();
});

window.addEventListener("beforeunload", event => {
  if (dirty) event.preventDefault();
});

setInterval(async () => {
  if (!settings || document.hidden) return;
  try {
    health = await api("/admin/status");
    updateProviderWarnings();
    refreshProviderStatusCells();
    renderDisabledSummary();
  } catch {
    // Keep the current status when a background refresh fails.
  }
}, 15_000);

let auditFilter = "";
const AUDIT_OUTCOMES = {
  success: ["ok", "succeeded"],
  interrupted: ["warn", "stream interrupted"],
  failed: ["bad", "failed"],
  client_error: ["bad", "client error"],
  key_limits: ["warn", "key limits"],
  no_provider: ["warn", "no provider"]
};

function auditRowHtml(entry) {
  const outcomeKey = Object.hasOwn(AUDIT_OUTCOMES, entry.outcome) ? AUDIT_OUTCOMES[entry.outcome] : ["", entry.outcome || "unknown"];
  const [tone, label] = outcomeKey;
  const route = [entry.provider, entry.upstreamModel].filter(Boolean).join(" · ");
  const key = Number.isInteger(entry.keyIndex) ? ` · key ${entry.keyIndex + 1}` : "";
  const tokens = entry.tokens?.total ? number(entry.tokens.total) : "—";
  const cache = entry.tokens?.cacheRead || entry.tokens?.cacheWrite
    ? `${number(entry.tokens.cacheRead || 0)} / ${number(entry.tokens.cacheWrite || 0)}`
    : "—";
  const status = Number(entry.status) || 0;
  const statusClass = status >= 500 || !status ? "bad" : status >= 400 ? "warn" : "ok";
  const attempts = (entry.attempts || []).length;
  const stream = entry.stream ? " · stream" : "";
  const title = `${entry.model}${route ? ` → ${route}${key}` : ""}${entry.endpoint ? ` · ${entry.endpoint}` : ""}${stream} · ${entry.latencyMs} ms · ${attempts} attempt${attempts === 1 ? "" : "s"}${entry.error ? ` · ${entry.error}` : ""}`;
  const errorText = entry.error ? `<span class="audit-error" title="${escapeHtml(entry.error)}">${escapeHtml(entry.error)}</span>` : "";
  return `<div class="data-row audit-row" title="${escapeHtml(title)}"><span class="dim mono">${escapeHtml(new Date(entry.at).toLocaleTimeString())}</span><span class="audit-id" title="${escapeHtml(entry.requestId)}">${escapeHtml((entry.requestId || "—").slice(0, 12))}</span><span class="strong mono">${escapeHtml(entry.model)}</span><span class="audit-route mono">${escapeHtml(route || "—")}${escapeHtml(key)}</span><span class="audit-outcome ${tone}">${escapeHtml(label)}${errorText}</span><span class="num status-code ${statusClass}">${status || "—"}</span><span class="num">${escapeHtml(entry.latencyMs ?? 0)}</span><span class="num">${tokens}</span><span class="num">${cache}</span></div>`;
}

let auditSequence = 0;
async function loadAudit() {
  const list = $("#audit-list");
  if (!list) return;
  const sequence = ++auditSequence;
  list.innerHTML = `<div class="data-empty">Loading requests…</div>`;
  try {
    const query = new URLSearchParams({ limit: "500" });
    if (auditFilter) query.set("outcome", auditFilter);
    const result = await api(`/admin/audit?${query}`);
    if (sequence !== auditSequence) return;
    const entries = result.data || [];
    const summary = $("#audit-summary");
    if (summary) summary.textContent = entries.length
      ? `${entries.length} request${entries.length === 1 ? "" : "s"} shown · newest first · up to 500 kept in memory`
      : "";
    list.innerHTML = entries.length ? entries.map(auditRowHtml).join("") : `<div class="data-empty">No requests recorded yet${auditFilter ? " for this outcome" : ""}.</div>`;
  } catch (error) {
    if (sequence !== auditSequence) return;
    list.innerHTML = `<div class="data-empty">Could not load requests: ${escapeHtml(error.message)}</div>`;
  }
}

$("#refresh-audit")?.addEventListener("click", loadAudit);
$("#audit-filter")?.addEventListener("change", event => {
  auditFilter = event.target.value;
  void loadAudit();
});
$("#clear-audit")?.addEventListener("click", async () => {
  if (!confirm("Clear the request trail?")) return;
  try {
    await api("/admin/audit/reset", { method: "POST" });
    toast("Request trail cleared.");
    await loadAudit();
  } catch (error) {
    toast(error.message, "error");
  }
});

// One shared status refresh: live provider health, the disabled-key summary and
// the settings revision (so background key auto-disable does not cause a stale-revision 409).
setInterval(async () => {
  if (!settings || document.hidden) return;
  try {
    const [statuses, revision] = await Promise.all([
      api("/admin/status"),
      api("/admin/revision").catch(() => null)
    ]);
    health = statuses;
    if (revision && typeof revision.revision === "number") settings.revision = revision.revision;
    updateProviderWarnings();
    refreshProviderStatusCells();
    renderDisabledSummary();
    renderOverview();
  } catch {
    // Keep the current status when a background refresh fails.
  }
}, 15_000);

let proxyInfo = null;
let proxyPollTimer = null;

async function loadProxies() {
  try {
    proxyInfo = await api("/admin/proxies");
    renderProxies();
    const running = Object.values(proxyInfo.jobs || {}).some(job => job.state === "running")
      || proxyInfo.autoMint?.running;
    if (running) scheduleProxyPoll();
    // Keep the background-checker summary fresh while the view is open.
    if (proxyInfo.checker?.enabled && !running) {
      clearTimeout(proxyPollTimer);
      proxyPollTimer = setTimeout(async () => {
        if (!$("#view-proxies") || $("#view-proxies").hidden) return;
        await loadProxies();
      }, 10_000);
    }
  } catch (error) {
    toast(error.message, "error");
  }
}

function proxyJobsHtml(jobs) {
  const labels = { check: "Check", import: "Import", mint: "Mint" };
  const parts = [];
  for (const [name, job] of Object.entries(jobs || {})) {
    if (!job || job.state === "idle") continue;
    const when = job.finishedAt ? new Date(job.finishedAt).toLocaleTimeString() : "running";
    const result = job.state === "success" && job.result
      ? name === "check" ? `${job.result.alive} alive / ${job.result.dead} dead`
        : name === "import" ? `${job.result.added} added, ${job.result.total} total`
          : `minted ${job.result.minted?.length ?? 0}, capped ${job.result.capped?.length ?? 0}, errors ${job.result.errors?.length ?? 0}`
      : "";
    parts.push(`${labels[name] || name}: ${job.state}${result ? ` · ${result}` : ""}${job.message && job.state !== "success" ? ` · ${job.message}` : ""} (${when})`);
  }
  return parts.join("  ·  ");
}

function scheduleProxyPoll() {
  clearTimeout(proxyPollTimer);
  proxyPollTimer = setTimeout(async () => {
    if (!$("#view-proxies") || $("#view-proxies").hidden) return;
    await loadProxies();
    const stillRunning = Object.values(proxyInfo?.jobs || {}).some(job => job.state === "running") || proxyInfo?.autoMint?.running;
    if (stillRunning) scheduleProxyPoll();
  }, 1200);
}

function renderProxies() {
  const list = $("#proxy-list");
  if (!list || !proxyInfo) return;
  const { proxies, state, keys, jobs, autoMint } = proxyInfo;
  const summary = $("#proxy-summary");
  if (summary) summary.textContent = `${proxies.length} proxies · ${keys.total} keys (${keys.healthy} healthy, target ${keys.target})`;
  const autoMintLine = $("#proxy-automint");
  if (autoMintLine) {
    const parts = [];
    if (!autoMint.enabled) parts.push("Auto-mint is off (environment switch).");
    else if (!autoMint.providerConfigured) parts.push("Auto-mint is idle: no hanzo provider configured.");
    else if (!autoMint.providerEnabled) parts.push("Auto-mint is idle: the hanzo provider is disabled.");
    else if (!autoMint.providerAutoMint) parts.push("Auto-mint is off for the hanzo provider (toggle it in Providers).");
    else parts.push(`Auto-mint runs every minute · target ${keys.target} healthy keys.`);
    if (autoMint.running) parts.push("A mint run is in progress.");
    else if (autoMint.lastOutcome && autoMint.lastOutcome !== "idle") {
      const when = autoMint.lastFinishedAt ? new Date(autoMint.lastFinishedAt).toLocaleTimeString() : "";
      parts.push(`Last run ${when}: ${autoMint.lastOutcome}${autoMint.lastMessage ? ` · ${autoMint.lastMessage}` : ""}`);
    } else parts.push("No auto-mint run has finished yet.");
    if (autoMint.enabled && autoMint.providerConfigured && autoMint.providerEnabled && autoMint.providerAutoMint && keys.healthy === 0 && keys.total > 0) {
      parts.push(`All ${keys.total} saved Hanzo keys are disabled or spent, so minting is not healthy-key limited until new keys arrive.`);
    }
    autoMintLine.textContent = parts.join(" ");
    autoMintLine.classList.toggle("warn", !autoMint.enabled || !autoMint.providerAutoMint || (keys.total > 0 && keys.healthy === 0));
  }
  const checkerLine = $("#proxy-checker");
  if (checkerLine && proxyInfo.checker) {
    const checker = proxyInfo.checker;
    if (!checker.enabled) checkerLine.textContent = "Background checker is off (environment switch). Use Check all to refresh proxies.";
    else {
      const last = checker.lastFinishedAt ? ` · last sweep ${new Date(checker.lastFinishedAt).toLocaleTimeString()} (${checker.lastAlive} alive / ${checker.lastDead} dead)` : " · no sweep finished yet";
      checkerLine.textContent = `Background checker every ${Math.round(checker.intervalMs / 1000)} s · ${checker.due ?? 0} due · ${checker.concurrency} at a time${last}${checker.lastMessage ? ` · ${checker.lastMessage}` : ""}`;
    }
  }
  const jobsLine = $("#proxy-jobs");
  if (jobsLine) {
    const text = proxyJobsHtml(jobs);
    jobsLine.hidden = !text;
    jobsLine.textContent = text ? `Background jobs  ·  ${text}` : "";
  }
  const now = Date.now();
  list.innerHTML = proxies.length ? proxies.map(proxy => {
    const entry = (state.proxies || {})[proxy] || {};
    const cappedMs = (entry.cappedUntil || 0) - now;
    const capped = cappedMs > 0;
    const dot = capped ? "warning" : entry.alive === true ? "online" : entry.alive === false ? "offline" : "unknown";
    const label = capped ? `capped ${Math.ceil(cappedMs / 60000)}m` : entry.alive === true ? "alive" : entry.alive === false ? "dead" : "unchecked";
    return `<div class="data-row proxy-row"><span class="proxy-name mono" title="${escapeHtml(proxy)}">${escapeHtml(proxy)}</span><span class="proxy-status status-label"><span class="status-dot ${dot}"></span>${escapeHtml(label)}</span><span class="num">${entry.alive === true ? `${escapeHtml(entry.latencyMs ?? "?")} ms` : "—"}</span><span class="num">${escapeHtml(entry.mintedToday ?? 0)}/10</span><span class="num proxy-meta">${entry.checkedAt ? escapeHtml(new Date(entry.checkedAt).toLocaleTimeString()) : "—"}</span><button class="button ghost small" data-proxy-remove="${escapeHtml(proxy)}" type="button">Remove</button></div>`;
  }).join("") : `<div class="data-empty">No proxies yet. Add some above or import from the public lists.</div>`;
}

async function proxyAction(path, body, okMessage) {
  try {
    const result = await api(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
    if (okMessage) toast(typeof okMessage === "function" ? okMessage(result) : okMessage);
    await loadProxies();
    if (result?.proxies) { settings.proxies = result.proxies; }
    return result;
  } catch (error) {
    toast(error.message, "error");
  }
}

document.addEventListener("click", async event => {
  if (!settings) return;
  if (event.target.closest("#proxy-add")) {
    const lines = $("#proxy-input").value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (!lines.length) return toast("Enter at least one proxy address.", "error");
    const result = await proxyAction("/admin/proxies", { add: lines }, r => `${r.proxies.length} proxies in the list.`);
    if (result) $("#proxy-input").value = "";
    return;
  }
  const removeButton = event.target.closest("[data-proxy-remove]");
  if (removeButton) {
    await proxyAction("/admin/proxies", { remove: [removeButton.dataset.proxyRemove] }, "Proxy removed.");
    return;
  }
  if (event.target.closest("#proxy-clear")) {
    if (!confirm("Remove every proxy from the list?")) return;
    await proxyAction("/admin/proxies", { clear: true }, "Proxy list cleared.");
    return;
  }
  if (event.target.closest("#proxy-check")) {
    await runProxyJob("check", "/admin/proxies/check", null, result => `${result.alive} of ${result.proxies.length} proxies alive.`);
    return;
  }
  if (event.target.closest("#proxy-import")) {
    await runProxyJob("import", "/admin/proxies/import", { source: "both" }, result => `Imported ${result.added} new proxies (${result.total} total).`);
    return;
  }
  if (event.target.closest("#proxy-import-socks")) {
    await runProxyJob("import", "/admin/proxies/import", { source: "socks" }, result => `Imported ${result.added} new SOCKS proxies (${result.total} total).`);
    return;
  }
  if (event.target.closest("#proxy-mint")) {
    await runProxyJob("mint", "/admin/proxies/mint", { perProxy: 10, limit: 10 }, result => `Minted ${result.minted.length} keys · ${result.capped.length} capped · ${result.errors.length} errors.`);
    return;
  }
});

/** Start one of the slow proxy jobs, which answer at once, then poll until it finishes. */
async function runProxyJob(name, path, body, messageOf) {
  try {
    let started;
    try {
      started = await api(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (error) {
      // A 409 means the job is already running elsewhere: attach to it instead of failing.
      if (error.status !== 409) throw error;
    }
    if (started?.state === "running") {
      toast(started.message || "Job started in the background…");
      renderJobLine({ ...(proxyInfo?.jobs || {}), [name]: started });
    }
    const finished = await waitForProxyJob(name);
    if (finished.state === "success") {
      toast(messageOf(finished.result));
    } else if (finished.state === "error") {
      toast(finished.message || "The job failed.", "error");
    }
    await loadProxies();
  } catch (error) {
    toast(error.message, "error");
  }
}

function renderJobLine(jobs) {
  const line = $("#proxy-jobs");
  if (!line) return;
  const text = proxyJobsHtml(jobs);
  line.hidden = !text;
  line.textContent = text ? `Background jobs  ·  ${text}` : "";
}

async function waitForProxyJob(name) {
  const deadline = Date.now() + 180_000;
  let idleTicks = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    try {
      const jobs = await api("/admin/proxies/jobs");
      const job = jobs[name];
      renderJobLine(jobs);
      if (job && job.state !== "running") return job;
      // A missing/idle job right after starting is treated as pending for a short grace period.
      if (!job || job.state === "idle") idleTicks += 1;
      if (idleTicks > 10) return { state: "error", message: "The background job did not start or its status was lost." };
    } catch {
      // keep polling until the deadline
    }
  }
  return { state: "error", message: "Timed out waiting for the background job. Check the Proxies page again." };
}

if (sessionStorage.getItem("relay_proxy_key")) loadSettings();
else showLogin();
