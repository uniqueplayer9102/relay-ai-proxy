import { spawn } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { flushConversationWrites } from "./conversations.js";
import { ErrorLog } from "./error-log.js";
import { loadPlugins } from "./plugins.js";
import { flushPoolState } from "./proxy-pool.js";
import { loadSettings, SettingsStore } from "./settings.js";
import { loadTlsOptions } from "./tls.js";

const store = new SettingsStore(await loadSettings());
const settings = store.get();
const tls = await loadTlsOptions();
const plugins = await loadPlugins();
const errorLog = new ErrorLog();
const port = process.env.PORT === undefined ? settings.server.port : Number(process.env.PORT);
const host = process.env.AI_PROXY_HOST || settings.server.host;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
if (!["localhost", "127.0.0.1", "::1"].includes(host) && !settings.server.proxyApiKey) throw new Error("A proxy API key is required for a network listener.");

let app: FastifyInstance;
let restarting = false;

/**
 * Flush queued writes, close the listener so the port is free, then start the
 * same Node command detached with the same arguments, working directory and
 * environment. The old process exits only after the child has spawned.
 */
async function restart(): Promise<void> {
  if (restarting) return;
  restarting = true;
  app.log.info("Restart: flushing pending writes");
  try {
    await Promise.all([
      flushConversationWrites(),
      store.flush(),
      errorLog.flush(),
      flushPoolState()
    ]);
  } catch (error) {
    app.log.error({ message: error instanceof Error ? error.message : String(error) }, "Restart: could not flush every pending write");
  }

  app.log.info("Restart: closing the server to release the port");
  try {
    await app.close();
  } catch (error) {
    app.log.error({ message: error instanceof Error ? error.message : String(error) }, "Restart: server close failed");
  }

  const args = [...process.execArgv, ...process.argv.slice(1)];
  try {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    child.unref();
    app.log.info({ pid: child.pid }, "Restart: new process started, exiting old process");
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Restart failed: could not start ${process.execPath}: ${message}`);
    app.log.error({ message }, "Restart failed: could not start a new process");
    process.exit(1);
  }
}

app = await buildApp(store, { tls, plugins, errorLog, onRestart: restart });

await app.listen({ host, port });
const displayHost = host.includes(":") ? `[${host}]` : host;
app.log.info(`Admin dashboard: ${tls ? "https" : "http"}://${displayHost}:${port}/admin`);
app.log.info({ plugins: plugins.list().map((plugin) => plugin.name) }, "Loaded local plugins");

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "Shutting down");
  await Promise.all([flushConversationWrites(), store.flush(), errorLog.flush(), flushPoolState()]).catch(() => undefined);
  await app.close();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
