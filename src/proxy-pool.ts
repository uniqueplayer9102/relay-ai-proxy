// Proxy pool helpers: health-check proxies, mint Hanzo free accounts through them,
// and remember per-proxy cap state so capped proxies are retried once the wait is over.
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { readFile, writeFile, rename, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";
import { settingsPath } from "./settings.js";
import { normalizeProxy } from "./providers.js";

export { normalizeProxy };

export interface ProxyStatus {
  alive?: boolean;
  latencyMs?: number;
  checkedAt?: string;
  cappedUntil?: number;
  mintedToday?: number;
  mintedDay?: string;
  lastError?: string;
}

export interface KeyStatus {
  used?: number;
  limit?: number;
  spent?: boolean;
  checkedAt?: string;
}

export interface PoolState {
  proxies: Record<string, ProxyStatus>;
  keys: Record<string, KeyStatus>;
  lastKeyRefresh?: number;
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 200);
  const parts = [error.message];
  let cause = (error as { cause?: { code?: string; message?: string; cause?: unknown } }).cause;
  for (let depth = 0; cause && depth < 3; depth += 1) {
    parts.push([cause.code, cause.message].filter(Boolean).join(" ") || "cause");
    cause = cause.cause as typeof cause;
  }
  return parts.join(" · ").slice(0, 240);
}

export type FetchWithDispatcher = (url: string, init?: RequestInit & { dispatcher?: unknown }) => Promise<Response>;

const SIGNUP = "https://hanzo.ai";
const API = "https://api.hanzo.ai/v1";
const NONCE_PROBE = `${SIGNUP}/v1/iam/web3/nonce?chain=solana&address=Bemk4PgRTrNVVhwD6si4MYsBeb93Z6aQm5ZhoNzmZTa5`;
const PER_PROXY_DAILY = 10;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function statePath(): string {
  return resolve(process.env.AI_PROXY_POOL_STATE || resolve(dirname(settingsPath), "proxies-state.json"));
}

function base58(buffer: Buffer): string {
  let n = BigInt("0x" + buffer.toString("hex"));
  let out = "";
  while (n > 0n) { out = BASE58[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of buffer) { if (byte) break; out = "1" + out; }
  return out;
}

// NOTE: proxied calls must use undici's own fetch, not the global fetch.
// Node's built-in fetch bundles an older undici and rejects an external
// ProxyAgent with UND_ERR_INVALID_ARG (invalid onRequestStart method).
const fetchD = undiciFetch as unknown as FetchWithDispatcher;

interface SocksTarget { hostname?: string; host?: string; protocol?: string; port?: number | string; servername?: string }

type SocksCallback = (error: Error | null, socket?: net.Socket) => void;

/** Buffered reader for the SOCKS handshake; leftover bytes belong to the tunneled stream. */
class SocketReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private waiters: Array<{ n: number; resolve: (data: Buffer) => void; reject: (error: Error) => void }> = [];
  private failure: Error | null = null;

  constructor(private socket: net.Socket) {
    socket.on("data", (chunk) => {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      this.pump();
    });
    socket.once("error", (error) => this.fail(error));
    socket.once("close", () => this.fail(new Error("connection closed during SOCKS handshake")));
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  private pump(): void {
    while (this.waiters.length && this.buffered >= this.waiters[0].n) {
      const waiter = this.waiters.shift() as { n: number; resolve: (data: Buffer) => void };
      const parts: Buffer[] = [];
      let remaining = waiter.n;
      while (remaining > 0) {
        const head = this.chunks[0];
        if (head.length <= remaining) {
          parts.push(head);
          this.chunks.shift();
          remaining -= head.length;
        } else {
          parts.push(head.subarray(0, remaining));
          this.chunks[0] = head.subarray(remaining);
          remaining = 0;
        }
      }
      this.buffered -= waiter.n;
      waiter.resolve(Buffer.concat(parts, waiter.n));
    }
  }

  read(n: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({ n, resolve, reject });
      this.pump();
    });
  }

  /** Detach handshake listeners and return any tunneled bytes already read. */
  leftover(): Buffer {
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("close");
    const rest = Buffer.concat(this.chunks, this.buffered);
    this.chunks = [];
    this.buffered = 0;
    this.socket.pause();
    return rest;
  }
}

function ipv4Bytes(host: string): Buffer {
  return Buffer.from(host.split(".").map((part) => Number(part) & 0xff));
}

async function socks5Handshake(socket: net.Socket, reader: SocketReader, proxyUrl: URL, host: string, port: number): Promise<void> {
  const username = decodeURIComponent(proxyUrl.username || "");
  const password = decodeURIComponent(proxyUrl.password || "");
  const methods = username ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const greeting = await reader.read(2);
  if (greeting[0] !== 0x05) throw new Error("SOCKS5: bad greeting reply");
  if (greeting[1] === 0x02) {
    if (!username) throw new Error("SOCKS5: server requires auth but none provided");
    const user = Buffer.from(username);
    const pass = Buffer.from(password);
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await reader.read(2);
    if (auth[1] !== 0x00) throw new Error(`SOCKS5: auth rejected (${auth[1]})`);
  } else if (greeting[1] !== 0x00) {
    throw new Error(`SOCKS5: unsupported auth method (${greeting[1]})`);
  }
  let address: Buffer;
  if (net.isIP(host) === 4) {
    address = Buffer.concat([Buffer.from([0x01]), ipv4Bytes(host)]);
  } else {
    const name = Buffer.from(host);
    address = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port, 0);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]));
  const head = await reader.read(4);
  if (head[1] !== 0x00) throw new Error(`SOCKS5: connect failed (code ${head[1]})`);
  if (head[3] === 0x01) await reader.read(4);
  else if (head[3] === 0x03) { const len = (await reader.read(1))[0]; await reader.read(len); }
  else if (head[3] === 0x04) await reader.read(16);
  else throw new Error(`SOCKS5: unexpected reply type (${head[3]})`);
  await reader.read(2);
}

async function socks4Handshake(socket: net.Socket, reader: SocketReader, proxyUrl: URL, host: string, port: number): Promise<void> {
  const userid = Buffer.from(decodeURIComponent(proxyUrl.username || ""));
  const remoteDns = proxyUrl.protocol === "socks4a:" || net.isIP(host) !== 4;
  if (!remoteDns && net.isIP(host) !== 4) throw new Error("SOCKS4: IPv6 targets need socks4a");
  const header = Buffer.alloc(8);
  header[0] = 0x04;
  header[1] = 0x01;
  header.writeUInt16BE(port, 2);
  if (remoteDns) header.set([0, 0, 0, 1], 4);
  else ipv4Bytes(host).copy(header, 4);
  const parts = [header, userid, Buffer.from([0x00])];
  if (remoteDns) parts.push(Buffer.from(host), Buffer.from([0x00]));
  socket.write(Buffer.concat(parts));
  const reply = await reader.read(8);
  if (reply[1] !== 0x5a) throw new Error(`SOCKS4: connect failed (code ${reply[1]})`);
}

function socksConnect(proxyUrl: URL, opts: SocksTarget, callback: SocksCallback): void {
  const targetHost = String(opts.servername || opts.hostname || opts.host || "").replace(/^\[|\]$/g, "").replace(/:\d+$/, "");
  const targetPort = Number(opts.port) || (opts.protocol === "https:" ? 443 : 80);
  const socket = net.connect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) || 1080 });
  const reader = new SocketReader(socket);
  let settled = false;
  const onSocketError = (error: Error) => done(error);
  const timer = setTimeout(() => done(new Error("SOCKS handshake timed out")), 15_000);
  timer.unref?.();
  function done(error: Error | null, established?: net.Socket): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.removeListener("error", onSocketError);
    if (error) { socket.destroy(); callback(error); }
    else callback(null, established as net.Socket);
  }
  socket.once("error", onSocketError);
  socket.once("connect", () => {
    void (async () => {
      try {
        if (proxyUrl.protocol.startsWith("socks5")) await socks5Handshake(socket, reader, proxyUrl, targetHost, targetPort);
        else await socks4Handshake(socket, reader, proxyUrl, targetHost, targetPort);
        const rest = reader.leftover();
        if (rest.length) socket.unshift(rest);
        if (opts.protocol === "https:") {
          const secure = tls.connect({ socket, servername: opts.servername || targetHost, ALPNProtocols: ["http/1.1"] });
          secure.once("secureConnect", () => done(null, secure));
          secure.once("error", (error) => done(error));
        } else {
          done(null, socket);
        }
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
}

/** undici dispatcher that tunnels each connection through a SOCKS4/5 proxy. */
function socksDispatcher(proxyUrl: URL) {
  return new Agent({
    allowH2: false,
    connect: ((opts: SocksTarget, callback: SocksCallback) => socksConnect(proxyUrl, opts, callback)) as never
  });
}

function isSocksProxy(proxy: string): boolean {
  try { return new URL(normalizeProxy(proxy)).protocol.startsWith("socks"); } catch { return false; }
}

function call(url: string, proxy: string | undefined, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
  const options: RequestInit & { dispatcher?: unknown } = { ...init, signal: AbortSignal.timeout(timeoutMs) };
  let dispatcher: { close(): Promise<void> } | undefined;
  if (proxy) {
    const uri = normalizeProxy(proxy);
    dispatcher = isSocksProxy(proxy)
      ? socksDispatcher(new URL(uri))
      : new ProxyAgent({ uri, connect: { timeout: 6_000 } });
    options.dispatcher = dispatcher;
  }
  const pending = (proxy ? fetchD(url, options) : fetch(url, options)) as Promise<Response>;
  if (!dispatcher) return pending;
  // Dispose the per-request agent once the response head arrives so continuous
  // checking does not leak sockets/agents. Body streams keep their own sockets alive.
  const closeLater = (): void => { void dispatcher?.close().catch(() => undefined); };
  return pending.then((response) => { closeLater(); return response; }, (error) => { closeLater(); throw error; });
}

export async function loadPoolState(): Promise<PoolState> {
  try {
    const raw = JSON.parse(await readFile(statePath(), "utf8")) as Partial<PoolState>;
    return { proxies: raw.proxies || {}, keys: raw.keys || {}, lastKeyRefresh: raw.lastKeyRefresh };
  } catch {
    return { proxies: {}, keys: {} };
  }
}

let saveQueue: Promise<void> = Promise.resolve();

async function writeState(state: PoolState): Promise<void> {
  const file = statePath();
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(state, null, 1)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Writes are serialized: parallel mint workers all trigger saves on the same file. */
export function savePoolState(state: PoolState): Promise<void> {
  saveQueue = saveQueue.then(() => writeState(state), () => writeState(state));
  return saveQueue;
}

let poolChain: Promise<unknown> = Promise.resolve();

/**
 * Serialize full load → mutate → save sections (check sweep, mint run, auto-mint,
 * background checker) so one writer never saves a stale snapshot over another's
 * updates. Keep the critical section as short as practical.
 */
export function withPoolLock<T>(task: () => Promise<T>): Promise<T> {
  const run = poolChain.then(task, task);
  poolChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Wait for queued proxy-pool writes before a restart or shutdown. */
export async function flushPoolState(): Promise<void> {
  await saveQueue.catch(() => undefined);
}

/** Probe each proxy against Hanzo's free nonce endpoint and record liveness + latency. */
export async function checkProxies(
  proxies: string[],
  state: PoolState,
  options: { concurrency?: number; timeoutMs?: number; signal?: AbortSignal; onResult?: (proxy: string, entry: ProxyStatus) => void } = {}
): Promise<void> {
  const queue = [...proxies];
  const workers = Array.from({ length: Math.min(options.concurrency ?? 60, Math.max(1, queue.length)) }, async () => {
    while (queue.length) {
      const proxy = queue.shift();
      if (!proxy || options.signal?.aborted) return;
      const started = Date.now();
      const entry = (state.proxies[proxy] ||= {});
      entry.checkedAt = new Date().toISOString();
      try {
        const timeoutMs = options.timeoutMs ?? 8_000;
        const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const response = await call(NONCE_PROBE, proxy, { signal }, timeoutMs);
        entry.alive = response.ok;
        entry.latencyMs = Date.now() - started;
        if (response.ok) delete entry.lastError;
        else entry.lastError = `HTTP ${response.status}`;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (options.signal?.aborted) return;
        entry.alive = false;
        entry.latencyMs = Date.now() - started;
        entry.lastError = describeError(error);
      }
      options.onResult?.(proxy, entry);
    }
  });
  await Promise.all(workers);
}

/** Mint one free account through a proxy. Returns its key, or reports the cap wait. */
export async function mintAccount(proxy: string): Promise<{ key?: string; address?: string; capped?: boolean; retryAfter?: number }> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const address = base58(publicKey.export({ type: "spki", format: "der" }).subarray(12));

  const nonce = await (await call(`${SIGNUP}/v1/iam/web3/nonce?chain=solana&address=${address}`, proxy)).json() as { data?: Record<string, string>; msg?: string; code?: string };
  if (!nonce.data) throw new Error(`nonce: ${nonce.msg || nonce.code || "failed"}`);
  const d = nonce.data;
  const message = `${d.domain} wants you to sign in with your Solana account:\n${address}\n\n${d.statement}\n\nURI: ${d.uri}\nVersion: ${d.version}\nNonce: ${d.nonce}\nIssued At: ${d.issuedAt}\nExpiration Time: ${d.expirationTime}`;
  const signature = crypto.sign(null, Buffer.from(message), privateKey).toString("base64");
  const verifier = crypto.randomBytes(32).toString("hex");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  const verified = await (await call(`${SIGNUP}/v1/iam/web3/verify`, proxy, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: "hanzo-ai", chain: "solana", scheme: "ed25519", address, message, signature,
      type: "code", redirectUri: "http://localhost:3000/callback",
      scope: "openid profile email", codeChallenge: challenge, codeChallengeMethod: "S256"
    })
  })).json() as { data?: unknown; code?: string; msg?: string };
  if (verified.code === "wallet_signup_capped") {
    const retryAfter = Number((verified.data as { retryAfter?: number } | undefined)?.retryAfter) || 3600;
    return { capped: true, retryAfter };
  }
  if (typeof verified.data !== "string") throw new Error(`verify: ${verified.msg || verified.code || "failed"}`);

  const token = await (await call(`${SIGNUP}/v1/iam/oauth/token`, proxy, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: "hanzo-ai", code: verified.data,
      code_verifier: verifier, redirect_uri: "http://localhost:3000/callback"
    }).toString()
  })).json() as { access_token?: string };
  if (!token.access_token) throw new Error("token exchange failed");

  // The API now lives at https://api.hanzo.ai/v1/account/keys (the old base path returns 404).
  const createdResponse = await call(`${API}/account/keys`, proxy, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
    body: JSON.stringify({ name: "minted", type: "secret" })
  });
  const created = await createdResponse.json() as { key?: string; detail?: string; code?: string; msg?: string };
  if (!created.key) throw new Error(`key: ${created.detail || created.code || created.msg || `HTTP ${createdResponse.status}`}`);
  return { key: created.key, address };
}

/** Import elite/anonymous proxies from ProxyScrape and Geonode (transparent ones leak your IP). */
export async function importProxyLists(source: "proxyscrape" | "geonode" | "both" = "both"): Promise<string[]> {
  const found = new Set<string>();
  if (source !== "geonode") {
    try {
      const json = await (await fetch("https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=json", { signal: AbortSignal.timeout(40_000) })).json() as { proxies?: Array<{ ip?: string; port?: number; anonymity?: string }> };
      for (const item of json.proxies || []) {
        if (item.anonymity !== "transparent" && item.ip && item.port) found.add(`${item.ip}:${item.port}`);
      }
    } catch { /* source down */ }
  }
  if (source !== "proxyscrape") {
    for (let page = 1; page <= 8; page += 1) {
      try {
        const json = await (await fetch(`https://proxylist.geonode.com/api/proxy-list?limit=500&page=${page}&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps`, { signal: AbortSignal.timeout(30_000) })).json() as { data?: Array<{ ip?: string; port?: number; anonymityLevel?: string }> };
        const rows = json.data || [];
        for (const item of rows) {
          if (item.anonymityLevel !== "transparent" && item.ip && item.port) found.add(`${item.ip}:${item.port}`);
        }
        if (rows.length < 500) break;
      } catch { break; }
    }
  }
  return [...found];
}

const SOCKS_SOURCES: Array<{ url: string; scheme: string }> = [
  { url: "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt", scheme: "socks5" },
  { url: "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks4/data.txt", scheme: "socks4" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt", scheme: "socks4" }
];

/** Scrape SOCKS4/5 lists from public proxy sites (Proxifly refreshed hourly, Monosans curated). */
export async function importSocksLists(): Promise<string[]> {
  const found = new Set<string>();
  await Promise.all(SOCKS_SOURCES.map(async ({ url, scheme }) => {
    try {
      const text = await (await fetch(url, { signal: AbortSignal.timeout(60_000) })).text();
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const candidate = /^[a-z0-9+.-]+:\/\//i.test(line) ? line : `${scheme}://${line}`;
        try {
          const parsed = new URL(candidate);
          if (!parsed.hostname || !parsed.port || !parsed.protocol.startsWith("socks")) continue;
          found.add(candidate);
        } catch { /* malformed line */ }
      }
    } catch { /* source down */ }
  }));
  return [...found];
}

/** Ask Hanzo how much free allowance each key still has. Costs nothing. */
export async function refreshKeyStatus(keys: string[], state: PoolState): Promise<void> {
  for (const key of keys) {
    const entry = (state.keys[key] ||= {});
    try {
      // Hanzo's allowance route is `/v1/allowance`; `/allowance` alone answers 404.
      const response = await fetch(`${API}/allowance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
      // Only 401/403 means the key itself is rejected. A 401 that says the route needs a
      // different credential (for example "a validated principal is required") is an API
      // change, not a dead key, so it must not mark the whole pool as spent.
      if (response.status === 401 || response.status === 403) {
        const detail = await response.text().catch(() => "");
        entry.checkedAt = new Date().toISOString();
        if (/principal is required|sign in to/i.test(detail) || response.status === 403) continue;
        entry.spent = true;
        continue;
      }
      if (!response.ok) continue;
      const usage = await response.json() as { used?: number; limit?: number; spent?: boolean };
      entry.used = usage.used;
      entry.limit = usage.limit;
      entry.spent = usage.spent === true || (typeof usage.used === "number" && usage.used >= (usage.limit ?? 50));
      entry.checkedAt = new Date().toISOString();
    } catch { /* leave usable */ }
  }
  state.lastKeyRefresh = Date.now();
}

export function healthyKeyCount(keys: string[], state: PoolState): number {
  return keys.filter((key) => {
    const entry = state.keys[key];
    return !entry?.spent && (entry?.used ?? 0) < (entry?.limit ?? 50);
  }).length;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Mint through the given proxies. Capped proxies are parked until their retryAfter
 * passes, then become candidates again on a later run.
 */
export async function mintFromProxies(
  proxies: string[],
  state: PoolState,
  options: { perProxy?: number; limit?: number; onKey: (key: string, proxy: string) => Promise<void>; onProgress?: () => Promise<void> }
): Promise<{ minted: Array<{ key: string; proxy: string }>; capped: Array<{ proxy: string; retryAfter?: number }>; errors: Array<{ proxy: string; message: string }> }> {
  const now = Date.now();
  const perProxy = options.perProxy ?? PER_PROXY_DAILY;
  const cap = options.limit ?? Infinity;
  const minted: Array<{ key: string; proxy: string }> = [];
  const capped: Array<{ proxy: string; retryAfter?: number }> = [];
  const errors: Array<{ proxy: string; message: string }> = [];

  const save = async () => { try { await options.onProgress?.(); } catch { /* a failed save must not stop minting */ } };
  // Alive/unchecked proxies first, ones last check marked dead last -- but
  // never excluded outright: a stale "dead" mark must not zero out a mint.
  const rank = (proxy: string): number => {
    const entry = state.proxies[proxy];
    if (entry?.alive === true) return 0;
    if (entry?.alive === undefined) return 1;
    return 2;
  };
  const candidates = proxies
    .filter((proxy) => (state.proxies[proxy]?.cappedUntil ?? 0) <= now)
    .sort((a, b) => rank(a) - rank(b));
  const queue = [...candidates];

  const workers = Array.from({ length: Math.min(12, Math.max(1, queue.length)) }, async () => {
    while (queue.length && minted.length < cap) {
      const proxy = queue.shift();
      if (!proxy) return;
      const entry = (state.proxies[proxy] ||= {});
      if (entry.mintedDay !== today()) { entry.mintedDay = today(); entry.mintedToday = 0; }
      for (let made = 0; made < perProxy && minted.length < cap; made += 1) {
        if ((entry.mintedToday ?? 0) >= PER_PROXY_DAILY) break;
        try {
          const result = await mintAccount(proxy);
          if (result.capped) {
            entry.cappedUntil = Date.now() + (result.retryAfter || 3600) * 1000;
            entry.alive = true;
            capped.push({ proxy, retryAfter: result.retryAfter });
            await save();
            break;
          }
          if (!result.key) break;
          entry.mintedToday = (entry.mintedToday ?? 0) + 1;
          entry.lastError = undefined;
          minted.push({ key: result.key, proxy });
          await options.onKey(result.key, proxy);
          await save();
        } catch (error) {
          entry.lastError = describeError(error);
          errors.push({ proxy, message: entry.lastError });
          await save();
          break;
        }
      }
    }
  });
  await Promise.all(workers);
  return { minted, capped, errors };
}
