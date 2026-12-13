import { readFile } from "node:fs/promises";
import { createSecureContext, type SecureContextOptions } from "node:tls";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const tlsConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "tls.json");

/** TLS paths are deployment settings, not browser-editable settings. */
export async function loadTlsOptions(
  environment: NodeJS.ProcessEnv = process.env,
  configPath = tlsConfigPath
): Promise<SecureContextOptions | undefined> {
  let certPath = environment.AI_PROXY_TLS_CERT?.trim();
  let keyPath = environment.AI_PROXY_TLS_KEY?.trim();
  if (!certPath && !keyPath) {
    let raw: string;
    try {
      raw = await readFile(configPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Unable to read tls.json.");
    }
    let config: { enabled?: unknown; certFile?: unknown; keyFile?: unknown };
    try { config = JSON.parse(raw); } catch { throw new Error("tls.json must contain valid JSON."); }
    if (!config || typeof config !== "object" || Array.isArray(config) || typeof config.enabled !== "boolean") throw new Error("tls.json requires enabled: true or false.");
    if (!config.enabled) return undefined;
    if (typeof config.certFile !== "string" || !config.certFile.trim() || typeof config.keyFile !== "string" || !config.keyFile.trim()) throw new Error("Enabled tls.json requires certFile and keyFile paths.");
    certPath = resolve(dirname(configPath), config.certFile);
    keyPath = resolve(dirname(configPath), config.keyFile);
  }
  if (!certPath || !keyPath) {
    throw new Error("HTTPS requires both AI_PROXY_TLS_CERT and AI_PROXY_TLS_KEY file paths.");
  }
  let cert: Buffer;
  let key: Buffer;
  try {
    [cert, key] = await Promise.all([
      readFile(resolve(certPath)),
      readFile(resolve(keyPath))
    ]);
  } catch {
    throw new Error("Unable to read HTTPS certificate/key files. Check TLS paths and file permissions.");
  }
  const options: SecureContextOptions = { cert, key, minVersion: "TLSv1.2" };
  try {
    createSecureContext(options);
  } catch {
    throw new Error("Invalid HTTPS certificate/key pair. Use matching PEM files and an unencrypted private key.");
  }
  return options;
}
