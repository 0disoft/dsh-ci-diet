import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const registry = "https://registry.npmjs.org";

// Metadata and archive URLs can each cache a 404 for five minutes.
const maxWaitMinutes = 15;
const maxWaitMs = maxWaitMinutes * 60_000;

class RegistryUnavailable extends Error {
  constructor(message, retryAfterMs = 0, cause) {
    super(message, { cause });
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(header) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function cachedMissMs(response) {
  if (response.status !== 404) return 0;
  const control = response.headers.get("cache-control") ?? "";
  const ttl = /(?:^|,)\s*max-age=(\d+)/i.exec(control)?.[1];
  const age = response.headers.get("age");
  if (!ttl || !age || !/^\d+$/.test(age)) return 0;
  return Math.max(0, Math.min(300, Number(ttl) - Number(age))) * 1000;
}

async function readRegistry(request, url, kind, deadline) {
  const timeout = AbortSignal.timeout(kind === "metadata" ? 15000 : 30000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  try {
    const response = await request(url, { signal, redirect: "error", cache: "no-store" });
    if (!response.ok) {
      const status = response.status;
      const message = "Registry " + kind + " HTTP " + status;
      await response.body?.cancel();
      if ([404, 408, 429].includes(status) || (status >= 500 && status < 600)) {
        const wait = Math.max(cachedMissMs(response), retryAfterMs(response.headers.get("retry-after")));
        throw new RegistryUnavailable(message, wait);
      }
      throw new Error(message);
    }
    return kind === "metadata" ? await response.json() : Buffer.from(await response.arrayBuffer());
  } catch (error) {
    const code = error.cause?.code ?? error.code;
    if (timeout.aborted || error.name === "TimeoutError" ||
      ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"].includes(code)) {
      throw new RegistryUnavailable("Registry " + kind + " " + (code ?? "timeout"), 0, error);
    }
    throw error;
  }
}

export async function publishedBytes(name, version, tested, request = fetch, deadline) {
  const metadata = await readRegistry(request, registry + "/" + name + "/" + version, "metadata", deadline);
  if (metadata.name !== name || metadata.version !== version) throw new Error("Published identity mismatch");
  const integrity = "sha512-" + createHash("sha512").update(tested).digest("base64");
  if (metadata.dist?.integrity !== integrity) throw new Error("Published integrity mismatch");
  const url = new URL(metadata.dist.tarball);
  if (url.origin !== registry) throw new Error("Unexpected tarball registry");
  const bytes = await readRegistry(request, url, "archive", deadline);
  if (!tested.equals(bytes)) throw new Error("Downloaded archive differs from tested archive");
  return bytes;
}

export async function waitForPublication(name, version, tested, {
  request = fetch, sleep = delay, now = () => performance.now(), log = console.warn,
} = {}) {
  const end = now() + maxWaitMs;
  const deadline = AbortSignal.timeout(maxWaitMs);
  let backoff = 5000;
  let lastError;
  for (let attempt = 1; now() < end && !deadline.aborted; attempt++) {
    try {
      return await publishedBytes(name, version, tested, request, deadline);
    } catch (error) {
      if (!(error instanceof RegistryUnavailable) && !deadline.aborted) throw error;
      lastError = error;
      const wait = Math.max(backoff, error.retryAfterMs ?? 0);
      if (deadline.aborted || now() + wait >= end) break;
      log(name + "@" + version + " verification attempt " + attempt + ": " + error.message
        + ". Retrying in " + Math.ceil(wait / 1000) + "s.");
      await sleep(wait);
      backoff = Math.min(30_000, backoff * 2);
    }
  }
  throw new Error("Post-publish verification could not finish within " + maxWaitMinutes + " minutes for " + name + "@" + version
    + ". Check registry availability and rerun the failed verification job.", { cause: lastError });
}

async function verify(path) {
  const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
  const tested = readFileSync(path);
  const dir = mkdtempSync(join(tmpdir(), "ci-diet-published-"));
  try {
    const file = join(dir, name + "-" + version + ".tgz");
    writeFileSync(file, await waitForPublication(name, version, tested));
    execFileSync("npm", ["run", "smoke:package", "--", "--tarball", file, "--evidence", "published-evidence.json"],
      { stdio: "inherit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await verify(process.argv[2]);
