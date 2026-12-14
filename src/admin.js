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
  overview: ["WORKSPACE", "Overview", "Everything you need to run your AI gateway."],
  providers: ["CONNECTIONS", "Providers", "Connect your upstream AI services."],
  models: ["ROUTING", "Models", "One public name, multiple resilient routes."],
  errors: ["OBSERVABILITY", "Errors", "Recent upstream and server failures."],
  settings: ["CONFIGURATION", "Settings", "Control access and server behavior."]
};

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
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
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

function renderAll() {
  renderProviders();
  renderModels();
  renderOverview();
  renderServerSettings();
}

function renderOverview() {
  const modelEntries = Object.entries(settings.models);
  $("#stat-models").textContent = modelEntries.length;
  const enabledProviders = Object.values(settings.providers).filter(provider => provider.enabled).length;
  $("#stat-providers").textContent = enabledProviders;
  $("#stat-provider-caption").textContent = `of ${Object.keys(settings.providers).length} providers enabled`;
  $("#stat-routes").textContent = modelEntries.reduce((count, [, routes]) => count + routes.filter(route => route.enabled).length, 0);
  $("#base-url").value = `${location.origin}/v1`;
  $("#overview-providers").innerHTML = Object.entries(settings.providers).map(([name, provider]) => {
    const state = health[name]?.state || "unknown";
    const message = !provider.enabled ? "Disabled" : health[name]?.message || "No connection test yet";
    const label = !provider.enabled ? "Disabled" : state === "online" ? "Online" : state === "warning" ? "Repeated errors" : state === "offline" ? "Check failed" : "Not tested";
    return `<div class="health-item"><span class="status-dot ${provider.enabled ? state : "unknown"}"></span><div><strong>${escapeHtml(providerLabel(name))}</strong><small title="${escapeHtml(message)}">${escapeHtml(message)}</small></div><span class="health-state">${label}</span></div>`;
  }).join("");
}

function renderProviders() {
  $("#providers-list").innerHTML = Object.entries(settings.providers).map(([name, provider]) => {
    const label = providerLabel(name);
    const initials = providerLabels[name]?.[1] || name.slice(0, 2).toUpperCase();
    const id = safeId(name);
    return `<article class="provider-card" data-provider-card="${escapeHtml(name)}">
      <div class="provider-header"><div class="provider-logo">${escapeHtml(initials)}</div><div class="provider-title"><h3>${escapeHtml(label)}</h3><span>${name === "cloudflare" ? "Account-scoped OpenAI-compatible API" : "OpenAI-compatible provider"}</span></div><span class="key-badge ${provider.hasApiKey ? "" : "missing"}">${provider.hasApiKey ? "KEY SAVED" : "KEY MISSING"}</span></div>
      <label class="toggle-row"><span>Enable this provider</span><span class="switch"><input type="checkbox" data-field="enabled" ${provider.enabled ? "checked" : ""}><span class="switch-track"></span></span></label>
      <label class="field"><span>Title</span><input data-field="title" maxlength="120" value="${escapeHtml(provider.title || label)}"></label>
      <label class="field"><span>Description · optional</span><textarea data-field="description" rows="2" maxlength="2000">${escapeHtml(provider.description || "")}</textarea></label>
      <div class="form-grid two"><label class="field"><span>Visibility</span><select data-field="visibility"><option value="public" ${provider.visibility !== "private" ? "selected" : ""}>Public · listed</option><option value="private" ${provider.visibility === "private" ? "selected" : ""}>Private · unlisted</option></select></label><label class="field"><span>Upstream API</span><select data-field="upstreamApi"><option value="" ${!provider.upstreamApi ? "selected" : ""}>Any compatible endpoint</option><option value="chat/completions" ${provider.upstreamApi === "chat/completions" ? "selected" : ""}>Chat Completions</option><option value="responses" ${provider.upstreamApi === "responses" ? "selected" : ""}>Responses</option><option value="anthropic" ${provider.upstreamApi === "anthropic" ? "selected" : ""}>Anthropic Messages · translated</option></select></label></div>
      <label class="toggle-row"><span>Accept Chat Completions · translate to Responses</span><input type="checkbox" data-field="chatViaResponses" ${provider.chatViaResponses ? "checked" : ""} ${provider.upstreamApi === "responses" ? "" : "disabled"}></label>
      ${provider.fixedModel ? `<div class="locked-model"><span>EXCLUSIVELY LOCKED MODEL</span><code>${escapeHtml(provider.fixedModel)}</code></div>` : ""}
      ${name === "cloudflare" ? `<label class="field"><span>Cloudflare account ID</span><input data-field="accountId" value="${escapeHtml(provider.accountId || "")}" autocomplete="off" placeholder="Your Cloudflare account ID"><small>The OpenAI-compatible Workers AI URL is generated automatically.</small></label>` : `<label class="field"><span>Endpoint URL or base URL</span><input data-field="baseUrl" value="${escapeHtml(provider.baseUrl)}" autocomplete="url" spellcheck="false"></label>`}
      <div class="key-pool"><span class="key-pool-title">API key pool · ${provider.apiKeyCount || 0} saved</span><p class="fine-print">One key is assigned per response and released when it finishes. Concurrent responses rotate across keys; if every key is busy, the least-busy key is still assigned without waiting. Blank fields preserve saved keys.</p>
      <div class="saved-key-list">${Array.from({ length: provider.apiKeyCount || 0 }, (_, index) => `<div class="saved-key-row" data-key-index="${index}"><label class="field"><span>Key ${index + 1} · saved</span><input type="password" data-replace-key autocomplete="new-password" placeholder="Replace saved key (optional)"></label><label class="key-remove"><input type="checkbox" data-remove-key> Remove</label></div>`).join("")}</div>
      <label class="field"><span>Add API keys · one per line</span><textarea data-add-keys rows="3" autocomplete="off" spellcheck="false" placeholder="Paste new keys here"></textarea><small>New keys are not shown again after saving. Up to 32 keys per provider.</small></label></div>
      <label class="field"><span>Authentication</span><select data-field="authHeader"><option value="Bearer" ${provider.authHeader === "Bearer" ? "selected" : ""}>Bearer token</option><option value="None" ${provider.authHeader === "None" ? "selected" : ""}>No authentication</option></select></label>
      <div class="provider-warning" data-provider-warning="${escapeHtml(name)}" hidden></div>
      <div class="provider-footer"><button class="button secondary small" data-test-provider="${escapeHtml(name)}">Test connection</button><span class="connection-result" data-provider-result="${id}">${name === "cloudflare" ? "Tests Cloudflare model search; no generation credits used." : "Tests GET /models; no generation credits used."}</span></div>
      <div class="provider-delete"><button class="button danger small" data-delete-provider="${escapeHtml(name)}">Remove provider</button><small>Also removes its routes and catalog when saved.</small></div>
    </article>`;
  }).join("");
  updateProviderWarnings();
}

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
  $("#new-proxy-key").value = "";
  $("#proxy-key-status").textContent = settings.server.hasProxyApiKey ? "A proxy key is currently configured." : "No key is configured; this is only safe on localhost.";
}

function syncModelDraft() {
  const models = {};
  for (const card of $$(".model-card")) {
    const name = $(".model-public", card).value.trim();
    if (!name) throw new Error("Name your existing public model before adding another.");
    if (Object.hasOwn(models, name)) throw new Error(`Duplicate public model name: ${name}`);
    models[name] = $$(".route-row", card).map(row => ({
      provider: $(".route-provider", row).value,
      model: $(".route-model", row).value.trim(),
      enabled: $(".route-enabled-input", row).checked
    }));
  }
  settings.models = models;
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
    $("#provider-model-catalog").innerHTML = '<div class="empty-state">Add a provider to start routing models.</div>';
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
  }).join("") : `<div class="empty-state">${all.length ? "No matching models." : "No catalog yet. Add your provider key, then click Fetch models. The provider must support GET /models."}</div>`;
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
  </div>`;
}

function updateRoutePriorities(card) {
  $$(".route-row", card).forEach((row, index) => {
    $(".route-priority", row).textContent = String(index + 1).padStart(2, "0");
  });
  const count = $$(".route-row", card).length;
  $(".model-route-count", card).textContent = `${count} route${count === 1 ? "" : "s"} · first available wins`;
}

function modelCardHtml(publicModel, routes, index) {
  return `<article class="model-card">
    <header class="model-card-header"><span class="model-index">${String(index + 1).padStart(2, "0")}</span><div class="model-heading"><h3 class="model-title">${escapeHtml(publicModel)}</h3><span class="model-route-count"></span></div><button class="button danger small" data-delete-model>Delete</button></header>
    <div class="model-card-body"><label class="field public-model-field"><span>Public model ID · rename for users</span><input class="model-public" value="${escapeHtml(publicModel)}" spellcheck="false" placeholder="e.g. my-fast-model"><small>Clients send this name in their OpenAI-compatible request.</small></label>
      <div class="routes-label"><strong>Provider fallback chain</strong><span>Use arrows to change priority</span></div>
      <div class="routes-list">${routes.map(route => routeHtml(route)).join("")}</div>
      <div class="model-card-footer"><p>Retries happen only before response streaming starts.</p><button class="button ghost small" data-add-route>+ Add fallback</button></div>
    </div>
  </article>`;
}

function renderModels() {
  renderCatalogs();
  renderProviderModelCatalog();
  const entries = Object.entries(settings.models);
  $("#models-list").innerHTML = entries.length ? entries.map(([name, routes], index) => modelCardHtml(name, routes, index)).join("") : `<div class="empty-state">No public models yet. Add one to start routing requests.</div>`;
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
    ...($("[data-field='chatViaResponses']", card)?.checked && $("[data-field='upstreamApi']", card).value === "responses" ? { chatViaResponses: true } : {}),
    ...(current.fixedModel ? { fixedModel: current.fixedModel } : {})
  };
  const accountId = $("[data-field='accountId']", card);
  const baseUrl = $("[data-field='baseUrl']", card);
  if (accountId) result.accountId = accountId.value.trim();
  if (baseUrl) Object.assign(result, normalizeEndpoint(baseUrl.value, result.upstreamApi));
  const changes = { add: [], replace: {}, remove: [] };
  for (const row of $$("[data-key-index]", card)) {
    const index = Number(row.dataset.keyIndex);
    if ($("[data-remove-key]", row).checked) changes.remove.push(index);
    else if ($("[data-replace-key]", row).value.trim()) changes.replace[index] = $("[data-replace-key]", row).value.trim();
  }
  changes.add = $("[data-add-keys]", card).value.split(/\r?\n/).map(key => key.trim()).filter(Boolean);
  if (changes.add.length || changes.remove.length || Object.keys(changes.replace).length) result.apiKeyChanges = changes;
  return result;
}

function collectSettings() {
  const update = {
    revision: settings.revision,
    removeProviders: [...removedProviders],
    server: {
      host: $("#server-host").value.trim(),
      port: Number($("#server-port").value),
      timeoutMs: Number($("#server-timeout").value)
    },
    providers: {},
    modelCatalogs: discoveredModels,
    modelAvailability: settings.modelAvailability || {},
    models: {}
  };
  const newProxyKey = $("#new-proxy-key").value;
  if (newProxyKey) update.server.proxyApiKey = newProxyKey;
  for (const name of Object.keys(settings.providers)) update.providers[name] = readProviderCard(name);
  for (const card of $$(".model-card")) {
    const publicName = $(".model-public", card).value.trim();
    if (!publicName) throw new Error("Every model needs a public name.");
    if (update.models[publicName]) throw new Error(`Duplicate public model name: ${publicName}`);
    const routes = $$(".route-row", card).map(row => ({
      provider: $(".route-provider", row).value,
      model: $(".route-model", row).value.trim(),
      enabled: $(".route-enabled-input", row).checked
    }));
    if (!routes.length) throw new Error(`${publicName} needs at least one provider route.`);
    update.models[publicName] = routes;
  }
  return update;
}

async function saveChanges() {
  if (!settings) return;
  const button = $("#save-settings");
  button.disabled = true;
  try {
    const update = collectSettings();
    settings = await api("/admin/settings", { method: "PUT", body: JSON.stringify(update) });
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

async function loadErrors() {
  const list = $("#errors-list");
  list.innerHTML = `<div class="empty-state">Loading errors…</div>`;
  try {
    const result = await api("/admin/errors?limit=200");
    list.innerHTML = result.data.length ? result.data.map(error => {
      const status = Number(error.status) || 0;
      const level = status === 0 || status >= 500 ? "error" : status === 429 ? "warning" : "neutral";
      return `<article class="error-entry">
        <span class="error-status ${level}">${status || "ERR"}</span>
        <div class="error-main"><div class="error-meta"><strong>${escapeHtml(error.provider || "proxy")}</strong>${error.model ? ` · <code>${escapeHtml(error.model)}</code>` : ""}${error.path ? ` · ${escapeHtml(error.path)}` : ""}<time>${escapeHtml(new Date(error.timestamp).toLocaleString())}</time></div><p>${escapeHtml(error.message)}</p>${error.requestId ? `<small>Request ${escapeHtml(error.requestId)}</small>` : ""}</div>
      </article>`;
    }).join("") : `<div class="empty-state">No errors logged. That’s a good thing.</div>`;
  } catch (error) {
    list.innerHTML = `<div class="empty-state">Could not load errors: ${escapeHtml(error.message)}</div>`;
  }
}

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

function showView(name) {
  if (!viewMeta[name]) name = "overview";
  if (name === "errors") void loadErrors();
  $$(".view").forEach(view => { view.hidden = view.id !== `view-${name}`; });
  $$(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.viewTarget === name));
  const [eyebrow, title, description] = viewMeta[name];
  $("#page-eyebrow").textContent = eyebrow;
  $("#page-title").textContent = title;
  $("#page-description").textContent = description;
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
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
  settings.providers[name] = { enabled: true, ...endpoint, title: $("#provider-title").value.trim() || name, description: $("#provider-description").value.trim(), visibility: $("#provider-visibility").value, authHeader: $("#provider-auth").value, ...(endpoint.upstreamApi === "responses" && $("#provider-chat-translation").checked ? { chatViaResponses: true } : {}), hasApiKey: false, apiKeyCount: 0 };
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

$("#generate-proxy-key").addEventListener("click", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = "sk-" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  $("#new-proxy-key").value = key;
  $("#new-proxy-key").type = "text";
  setDirty();
  toast("Copy your new key now, then save. This one key works for every enabled model.");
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
  if (event.target.id === "catalog-search") return;
  if (event.target.matches(".model-public")) {
    event.target.closest(".model-card").querySelector(".model-title").textContent = event.target.value || "Untitled model";
  }
  setDirty();
});

document.addEventListener("change", event => {
  if (!settings || !event.target.closest("#dashboard")) return;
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
    renderOverview();
  } catch {
    // Keep the current status when a background refresh fails.
  }
}, 15_000);

if (sessionStorage.getItem("relay_proxy_key")) loadSettings();
else showLogin();
