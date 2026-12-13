import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const path = resolve(process.env.AI_PROXY_SETTINGS || "settings.json");
const settings = JSON.parse(await readFile(path, "utf8"));
const key = `sk-${randomBytes(32).toString("hex")}`;
settings.server.proxyApiKey = key;
const temporary = `${path}.${process.pid}.tmp`;
await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
await rename(temporary, path);
console.log("One new proxy key has been saved to settings.json. Restart the server to activate it.");
console.log("Read server.proxyApiKey in that file and use it for the dashboard and all enabled models.");
console.log("The previous key will no longer work after restarting. Provider keys were not changed.");
