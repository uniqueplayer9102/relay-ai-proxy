// Curl-backed transport for upstream provider calls.
//
// Some hosts can reach a provider with the system curl binary (which uses the
// OS trust store and honors http(s)_proxy / ALL_PROXY / NO_PROXY) but not with
// Node's bundled fetch. Providers with "transport": "curl" or a "proxyUrl" send
// their /models test and proxied requests through this fetch-compatible shim.
import { spawn } from "node:child_process";

const BINARY = process.env.AI_PROXY_CURL_BIN?.trim() || "curl";
const CONNECT_TIMEOUT_SECONDS = (() => {
  const parsed = Number(process.env.AI_PROXY_CURL_CONNECT_TIMEOUT ?? 20);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
})();
const MAX_STDERR_BYTES = 8_192;
const USER_AGENT = "relay-ai-proxy/2.0 (curl)";

interface ParsedHead {
  status: number;
  statusText: string;
  headers: Headers;
  rest: Buffer;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted.", "AbortError");
}

/** Find the end of one header block. Returns undefined when more bytes are needed. */
function findHeadEnd(buffer: Buffer): { index: number; length: number } | undefined {
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  if (crlf < 0 && lf < 0) return undefined;
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

/** Parse the first header block, or return "interim" for 1xx blocks that precede the real response. */
function parseHead(buffer: Buffer): ParsedHead | "need-more" | { interim: Buffer } {
  const end = findHeadEnd(buffer);
  if (!end) return "need-more";
  const lines = buffer.subarray(0, end.index).toString("latin1").split(/\r?\n/);
  const statusLine = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(lines[0] || "");
  if (!statusLine) return "need-more";
  const status = Number(statusLine[1]);
  const rest = buffer.subarray(end.index + end.length);
  if (status >= 100 && status < 200) return { interim: rest };
  const headers = new Headers();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    // curl -i reports the wire headers after de-chunking; drop frame headers so
    // the Response does not advertise a length/encoding that no longer matches.
    if (/^(content-length|transfer-encoding)$/i.test(name)) continue;
    try {
      headers.append(name, value);
    } catch {
      // Ignore malformed upstream headers; fetch would reject them too.
    }
  }
  return { status, statusText: statusLine[2].trim(), headers, rest };
}

function requestBodyBuffer(body: RequestInit["body"], headers: Headers): Promise<Buffer | undefined> | Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return Buffer.from(body.toString(), "utf8");
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return body.arrayBuffer().then((buffer) => Buffer.from(buffer));
  return new Response(body).arrayBuffer().then((buffer) => Buffer.from(buffer));
}

/**
 * Fetch-compatible transport that runs the system curl binary.
 * When proxyUrl is given curl sends the request through that proxy
 * (http://, https://, socks4://, socks4a://, socks5:// or socks5h://).
 */
export function createCurlFetch(proxyUrl?: string): typeof fetch {
  return (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Promise<Response>((resolve, reject) => {
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      void (async () => {
        let body: Buffer | undefined;
        try {
          const headers = new Headers(init.headers);
          body = await requestBodyBuffer(init.body, headers);
          if (signal?.aborted) throw abortError(signal);
          const args = [
            "-sS", "-N", "--no-buffer", "-i", "--suppress-connect-headers",
            "--connect-timeout", String(CONNECT_TIMEOUT_SECONDS),
            "-X", (init.method || "GET").toUpperCase()
          ];
          if (proxyUrl) {
            if (/[\r\n]/.test(proxyUrl)) throw new Error("Invalid proxy URL.");
            args.push("--proxy", proxyUrl, "--noproxy", "");
          }
          if (!headers.has("user-agent")) args.push("-A", USER_AGENT);
          for (const [name, value] of headers) {
            if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) throw new Error("Invalid header value.");
            if (name.toLowerCase() === "expect") continue;
            args.push("-H", `${name}: ${value}`);
          }
          if (body !== undefined) args.push("--data-binary", "@-");
          args.push("--url", url);
          runCurl(args, body, signal, resolve, reject);
        } catch (error) {
          reject(error);
        }
      })();
    });
  };
}

/** Default curl transport (honors curl's proxy environment variables). */
export const curlFetch: typeof fetch = createCurlFetch();

function runCurl(
  args: string[],
  body: Buffer | undefined,
  signal: AbortSignal | undefined,
  resolve: (response: Response) => void,
  reject: (error: unknown) => void
): void {
  const child = spawn(BINARY, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let settled = false;
  let headDone = false;
  let headBuffer: Buffer = Buffer.alloc(0);
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let stderr = "";
  let abortReason: unknown;

  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    reject(error);
  };
  const failStream = (error: unknown) => {
    if (!headDone) fail(error);
    else try { controller?.error(error); } catch { /* stream already closed */ }
  };
  const describe = (prefix: string): Error => {
    const detail = stderr.trim().replace(/\s+/g, " ").slice(-500);
    return new Error(detail ? `${prefix}: ${detail}` : prefix);
  };

  child.on("error", (error: NodeJS.ErrnoException) => {
    const message = error.code === "ENOENT"
      ? `curl was not found (${BINARY}). Install curl or set AI_PROXY_CURL_BIN.`
      : `curl failed to start: ${error.message}`;
    failStream(new Error(message));
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES);
  });
  child.stdin.on("error", () => { /* curl may exit before reading the whole body */ });
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      if (!headDone) {
        headBuffer = Buffer.concat([headBuffer, chunk]);
        for (;;) {
          const parsed = parseHead(headBuffer);
          if (parsed === "need-more") return;
          if ("interim" in parsed) {
            headBuffer = parsed.interim;
            continue;
          }
          headDone = true;
          headBuffer = parsed.rest;
          if (settled) return;
          settled = true;
          const nullBody = [101, 204, 205, 304].includes(parsed.status);
          if (nullBody) {
            resolve(new Response(null, { status: parsed.status, statusText: parsed.statusText, headers: parsed.headers }));
            return;
          }
          const stream = new ReadableStream<Uint8Array>({
            start(streamController) { controller = streamController; },
            cancel() { child.kill(); }
          });
          resolve(new Response(stream, { status: parsed.status, statusText: parsed.statusText, headers: parsed.headers }));
          if (parsed.rest.length) controller?.enqueue(new Uint8Array(parsed.rest));
          headBuffer = Buffer.alloc(0);
          return;
        }
      }
      controller?.enqueue(new Uint8Array(chunk));
    } catch (error) {
      child.kill();
      failStream(error);
    }
  });
  child.on("close", (code, termSignal) => {
    if (abortReason !== undefined) {
      failStream(abortReason);
    } else if (code === 0) {
      if (!headDone) fail(describe("curl exited without a response"));
      else try { controller?.close(); } catch { /* already closed */ }
    } else {
      failStream(describe(`curl exited with ${termSignal ? `signal ${termSignal}` : `code ${code}`}`));
    }
  });
  if (signal) {
    const onAbort = () => {
      abortReason = abortError(signal);
      child.kill();
      failStream(abortReason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("close", () => signal.removeEventListener("abort", onAbort));
  }
  if (body !== undefined) child.stdin.end(body);
  else child.stdin.end();
}
