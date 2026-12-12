import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const registry = "https://registry.npmjs.org";

export async function publishedBytes(name, version, tested, request = fetch) {
  const response = await request(registry + "/" + name + "/" + version, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("Registry metadata HTTP " + response.status);
  const metadata = await response.json();
  if (metadata.name !== name || metadata.version !== version) throw new Error("Published identity mismatch");
  const integrity = "sha512-" + createHash("sha512").update(tested).digest("base64");
  if (metadata.dist?.integrity !== integrity) throw new Error("Published integrity mismatch");
  const url = new URL(metadata.dist.tarball);
  if (url.origin !== registry) throw new Error("Unexpected tarball registry");
  const archive = await request(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!archive.ok) throw new Error("Registry archive HTTP " + archive.status);
  const bytes = Buffer.from(await archive.arrayBuffer());
  if (!tested.equals(bytes)) throw new Error("Downloaded archive differs from tested archive");
  return bytes;
}

async function verify(path) {
  const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
  const tested = readFileSync(path);
  const dir = mkdtempSync(join(tmpdir(), "ci-diet-published-"));
  try {
    const file = join(dir, name + "-" + version + ".tgz");
    for (let attempt = 0; ; attempt++) {
      try {
        writeFileSync(file, await publishedBytes(name, version, tested));
        break;
      } catch (error) {
        if (attempt >= 4 || /mismatch|differs|Unexpected tarball/.test(error.message)) throw error;
        await delay(3000 * (attempt + 1));
      }
    }
    execFileSync("npm", ["run", "smoke:package", "--", "--tarball", file, "--evidence", "published-evidence.json"],
      { stdio: "inherit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await verify(process.argv[2]);
