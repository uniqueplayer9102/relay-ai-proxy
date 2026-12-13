import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

await mkdir(resolve("dist"), { recursive: true });
for (const asset of ["admin.html", "admin.css", "admin.js"]) {
  await copyFile(resolve("src", asset), resolve("dist", asset));
}
