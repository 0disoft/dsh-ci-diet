import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PatchStore } from "../../src/core/patch/store.ts";
import { usageScope, USAGE_TTL_MS } from "../../src/core/billing/usage-cache.ts";
import { parseArgs } from "../../src/cli/options.ts";
import { processContext } from "../../src/cli/context.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "diet-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return () => new PatchStore(root).billing.usage;
}
const identity = { repositoryOwnerType: "Organization", repositoryOwnerId: "9",
  repositoryId: "123", repositoryFullName: "Team/One" } as const;
const scope = usageScope(identity)!;
const now = new Date("2026-12-31T16:00:00Z");
const signal = new AbortController().signal;
function data(date: Date, value = "1") {
  return { status: "available" as const, month: date.toISOString().slice(0, 7), collectedAt: date.toISOString(),
    minutes: "20", grossUsd: value, discountUsd: "0", netUsd: value };
}

test("30 concurrent reads share one request, with separate account, repository and owner IDs", async t => {
  const cache = fixture(t);
  let calls = 0;
  const load = async () => { calls++; return data(now); };
  await Promise.all(Array.from({ length: 30 }, (_, i) => cache().collect(usageScope({
    ...identity, repositoryId: String(i), repositoryFullName: "Team/r" + i }, true)!, now, signal, load)));
  assert.equal(calls, 1);
  for (const key of [scope, usageScope({ ...identity, repositoryId: "456" })!,
    usageScope({ ...identity, repositoryOwnerId: "10" }, true)!]) await cache().collect(key, now, signal, load);
  assert.equal(calls, 4);
  assert.equal(usageScope({ ...identity, repositoryOwnerId: undefined }, true), null);
});

test("fresh reads survive reopening, expire at six hours and reset across UTC months", async t => {
  const cache = fixture(t);
  let calls = 0;
  const read = (at: Date, force = false) => cache().collect(scope, at, signal, async () => {
    calls++; return data(at, String(calls));
  }, force);
  const initial = await read(now);
  assert.deepEqual(await read(new Date(+now + USAGE_TTL_MS - 1)), initial);
  await read(new Date(+now + USAGE_TTL_MS));
  assert.equal(calls, 2);
  await read(new Date("2026-12-31T23:59:59Z"), true);
  assert.equal(calls, 3);
  await read(new Date("2027-01-01T00:00:00Z"));
  assert.equal(calls, 4);
  await read(now, true);
  assert.deepEqual(cache().read(scope, "2026-12"), data(new Date("2026-12-31T23:59:59Z"), "3"));
});

test("denials are retried, and a cancelling waiter leaves the writer intact", async t => {
  const cache = fixture(t);
  const result = await cache().collect(scope, now, signal, async () => ({ ...data(now), status: "permission" }));
  assert.equal(result.status, "permission");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = cache().collect(scope, now, signal, async () => { await gate; return data(now); });
  const controller = new AbortController();
  const second = cache().collect(scope, now, controller.signal, async () => assert.fail("duplicate dispatch"));
  controller.abort();
  await assert.rejects(second, { name: "AbortError" });
  release();
  assert.deepEqual(await first, data(now));
});

test("account scope and standalone refresh are explicit network-only actions", () => {
  const parse = (...argv: string[]) => parseArgs(processContext(), argv);
  assert.equal(parse("sync", "--network", "--billing-only").billingOnly, true);
  assert.equal(parse("portfolio", "--network", "--account-usage").accountUsage, true);
  assert.throws(() => parse("sync", "--billing-only"));
  assert.throws(() => parse("sync", "--network", "--account-usage"));
  assert.throws(() => parse("portfolio", "--account-usage"));
});
