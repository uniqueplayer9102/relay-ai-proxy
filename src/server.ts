import { buildApp } from "./app.js";
import { loadSettings, SettingsStore } from "./settings.js";
import { loadTlsOptions } from "./tls.js";

const store = new SettingsStore(await loadSettings());
const settings = store.get();
const tls = await loadTlsOptions();
const app = await buildApp(store, { tls });
const port = process.env.PORT === undefined ? settings.server.port : Number(process.env.PORT);
const host = process.env.AI_PROXY_HOST || settings.server.host;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
if (!["localhost", "127.0.0.1", "::1"].includes(host) && !settings.server.proxyApiKey) throw new Error("A proxy API key is required for a network listener.");

await app.listen({ host, port });
const displayHost = host.includes(":") ? `[${host}]` : host;
app.log.info(`Admin dashboard: ${tls ? "https" : "http"}://${displayHost}:${port}/admin`);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "Shutting down");
  await app.close();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
