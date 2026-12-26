import { costPresentation } from "../../src/shared/runner-cost.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digestOf } from "../../src/shared/cdj1.ts";
import { loadPricingSnapshot, PRICING_SNAPSHOT } from "../../src/core/data/index.ts";
import { pricingAt, selectPricing } from "../../src/core/data/pricing-catalog.ts";
import { defaultPluginSettings, engineSettingsOf } from "../../src/core/config/plugin-settings.ts";
import { runStaticScan } from "../../src/core/scan/scan.ts";
import { computeReportMetrics } from "../../src/core/savings/report-metrics.ts";
import { knownString } from "../../src/core/savings/metrics.ts";
import { allocateCredit } from "../../src/core/billing/allocation.ts";
import { parseUsageTotal } from "../../src/core/billing/decimal.ts";
import { ReviewService } from "../../src/dsh/host/review.ts";
import { diagnoseWorkspace } from "../../src/dsh/host/diagnose.ts";
import { GitHubError } from "../../src/adapters/github/errors.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "diet-start-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".github/workflows/ci.yml"), "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
  return { root, stateDir };
}

const from = "2026-12-01T00:00:00Z", to = "2027-01-01T00:00:00Z";
const rows = PRICING_SNAPSHOT.rows.map(row => ({ ...row, usdPerMinuteMicro: 8000 }));
const model = { pricingSnapshotId: "fixture-v2", observedAt: from, rows };
const snapshot = { ...PRICING_SNAPSHOT, ...model, contentHash: digestOf(model) };
const entry = { from, to, snapshot };

test("local pricing selects half-open windows, keeps archived reports reproducible and prices at the selected rate", t => {
  const { root, stateDir } = setup(t);
  assert.equal(pricingAt(stateDir, from), PRICING_SNAPSHOT);
  mkdirSync(stateDir);
  const file = join(stateDir, "pricing-catalog.json");
  writeFileSync(file, JSON.stringify([entry]));
  assert.deepEqual(pricingAt(stateDir, from), snapshot);
  assert.equal(pricingAt(stateDir, to), PRICING_SNAPSHOT);
  const { report } = runStaticScan({ workspaceRoot: root, stateDir, generatedAt: from });
  rmSync(file);
  const saved = loadPricingSnapshot(JSON.stringify(report.pricingSnapshot));
  assert.equal(saved.pricingSnapshotId, "fixture-v2");
  const metrics = computeReportMetrics([{ jobId: "1", durationMillis: 61000,
    sku: knownString("actions_linux", "fixture"), removals: [{ findingId: "f", startMillis: 0, endMillis: 61000 }] }],
    { pricingSnapshot: saved, unavailableReason: "none" }).metrics;
  assert.equal(metrics.listPriceUsd.value, "0.016000");
  assert.equal(pricingAt(stateDir, from), PRICING_SNAPSHOT);
});

test("invalid, overlapping or incomplete price schedules are rejected", () => {
  const duplicate = { ...model, rows: [rows[0], ...rows] };
  for (const catalog of [[entry,entry], [{ ...entry, to: from }], [{ ...entry, snapshot: { ...snapshot, sourceUrl: "https://example.com" } }],
    [{ ...entry, snapshot: { ...snapshot, ...duplicate, contentHash: digestOf(duplicate) } }],
    [{ ...entry, snapshot: { ...snapshot, rows: PRICING_SNAPSHOT.rows } }], [{ ...entry, from: "2026-02-30T00:00:00Z" }]]) {
    assert.throws(() => selectPricing(JSON.stringify(catalog), from));
  }
});

test("credit is consumed once, retains direct costs and reserves the share outside the portfolio", () => {
  const a = { repository: "a", grossUsd: "1", netUsd: "0" };
  const b = { repository: "b", grossUsd: "1", netUsd: "1" };
  const result = allocateCredit([b,a], parseUsageTotal("4"), parseUsageTotal("2"));
  assert.equal(result?.unallocatedUsd, "1");
  assert.equal(result?.repositories[0]?.directNetUsd, "0");
  assert.equal(result?.repositories[0]?.estimatedNetUsd, "0.5");
  assert.equal(allocateCredit([a,b], parseUsageTotal("2"), parseUsageTotal("5"))?.estimatedNetUsd, "0");
  assert.equal(allocateCredit([a,a], parseUsageTotal("2"), 0n), null);
  assert.equal(allocateCredit([a,b], parseUsageTotal("1"), 0n), null);
});

test("review previews without writes, then saves a local report without network", async t => {
  const { root, stateDir } = setup(t);
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir, networkEnabled: false });
  const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false }));
  const call = (payload: object) => service.execute({ sessionId: "s", ...payload }, "browser", new AbortController().signal);
  const preview = await call({ action: "load", compact: true });
  assert.ok(preview && typeof preview === "object" && "diagnosis" in preview && preview.diagnosis?.workflows === 1);
  assert.equal(existsSync(stateDir), false);
  await assert.rejects(call({ action: "diagnose", cwd: "/" }), /INVALID_REQUEST/);
  const result = await call({ action: "diagnose" });
  assert.ok(result && typeof result === "object" && "diagnosis" in result && result.diagnosis?.status === "offline");
  assert.ok("report" in result && result.report?.mode === "static");
  assert.equal(existsSync(join(stateDir, "reports")), true);
});

test("failed GitHub sync retains the local report, respects billing opt-in and propagates cancellation", async t => {
  const { root, stateDir } = setup(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/test.git"], { cwd: root });
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
  const controller = new AbortController();
  const result = await diagnoseWorkspace(root, stateDir, engine, false, controller.signal, false, async (_root, _flows, opts) => {
    assert.equal(opts.billingUsage, false);
    assert.equal(opts.owner, "example");
    throw new GitHubError("AUTH_REQUIRED", "auth");
  });
  assert.equal(result.status, "denied");
  assert.equal(existsSync(join(stateDir, "reports")), true);
  controller.abort();
  await assert.rejects(diagnoseWorkspace(root, stateDir, engine, false, controller.signal, false), { name: "AbortError" });
});

test("a valid price can exceed safe integer microdollars when multiplied by saved minutes", () => {
  const max = { ...model, rows: rows.map(row => ({ ...row, usdPerMinuteMicro: Number.MAX_SAFE_INTEGER })) };
  const pricingSnapshot = selectPricing(JSON.stringify([{ from, to, snapshot: { ...snapshot, ...max, contentHash: digestOf(max) } }]), from);
  const { metrics } = computeReportMetrics([{ jobId: "1", durationMillis: 120000,
    sku: knownString("actions_linux", "fixture"), removals: [{ findingId: "f", startMillis: 0, endMillis: 120000 }] }],
    { pricingSnapshot, unavailableReason: "none", billing: { includedMinutes: 1, accountMinutesUsed: 2 } });
  assert.equal(metrics.listPriceUsd.value, "18014398509.481982");
  assert.equal(metrics.estimatedMarginalUsd.value, "9007199254.740991");
});

test("diagnosis distinguishes a failed Git lookup from a missing GitHub origin and keeps local results", async t => {
  const { root, stateDir } = setup(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://example.org/example/test.git"], { cwd: root });
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir, networkEnabled: true });
  const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false }));
  const call = (payload: object) => service.execute({ sessionId: "s", ...payload }, "browser", new AbortController().signal);
  const local = await call({ action: "load", compact: true });
  assert.ok(local && typeof local === "object" && "diagnosis" in local && local.diagnosis?.status === "local");
  writeFileSync(join(root, ".git", "config"), "[invalid\n");
  const preview = await call({ action: "load", compact: true });
  assert.ok(preview && typeof preview === "object" && "diagnosis" in preview);
  assert.equal(preview.diagnosis?.status, "gitUnavailable");
  assert.equal(existsSync(stateDir), false);
  const result = await call({ action: "diagnose" });
  assert.ok(result && typeof result === "object" && "diagnosis" in result);
  assert.equal(result.diagnosis?.status, "gitUnavailable");
  assert.ok("report" in result && result.report?.mode === "static");
  assert.equal(existsSync(join(stateDir, "reports")), true);
});

test("cost presentation preserves observed work, overlapping intervals, manual zero and unknown allowance", () => {
  const now = new Date("2026-10-20T06:00:00Z");
  const usage = { status: "available" as const, month: "2026-10", collectedAt: "2026-10-20T00:00:00Z",
    minutes: "900", grossUsd: "10", discountUsd: "5", netUsd: "5" };
  const jobs = [{ jobId: "j", durationMillis: 120000, sku: knownString("actions_linux", "fixture"),
    removals: [{ findingId: "a", startMillis: 0, endMillis: 90000 }, { findingId: "b", startMillis: 30000, endMillis: 120000 }] }];
  const metrics = (category: "free" | "mixed" | "standard", accountMinutesUsed?: number) =>
    computeReportMetrics(jobs, { pricingSnapshot: snapshot, category, unavailableReason: "none",
      billing: accountMinutesUsed === undefined ? null : { includedMinutes: 0, accountMinutesUsed } }).metrics;
  const report = metrics("standard");
  const view = costPresentation(report, usage, undefined, now);
  assert.equal(view.stale, true);
  assert.equal(costPresentation(report, usage, undefined, new Date(+now - 1)).stale, false);
  assert.equal(view.notes.estimatedMarginalUsd, "cost.standard");
  assert.equal(report.observedRunnerSeconds.value, 120);
  assert.equal(report.candidateRemovableSeconds.value, 120);
  assert.equal(report.listPriceUsd.value, "0.016000");
  assert.equal(report.estimatedMarginalUsd.value, null);
  assert.equal(report.actualBilledUsd.value, null);
  assert.equal(metrics("standard", 0).estimatedMarginalUsd.value, "0.000000");
  const manual = costPresentation(metrics("standard", 0), usage, undefined, now);
  assert.equal(manual.notes.estimatedMarginalUsd, "cost.allowance");
  assert.deepEqual(manual.allowance, { saved: "2", over: "0", included: "0" });
  const unknown = { ...report, estimatedMarginalUsd: { ...report.estimatedMarginalUsd, reason: "UNKNOWN_SKU" } };
  assert.equal(costPresentation(unknown, usage, undefined, now).notes.estimatedMarginalUsd, "cost.missingRate");
  assert.equal(metrics("standard", 2).estimatedMarginalUsd.value, "0.016000");
  assert.equal(costPresentation(metrics("mixed", 2), usage, undefined, now).notes.estimatedMarginalUsd, "cost.mixed");
  assert.equal(metrics("mixed", 2).estimatedMarginalUsd.value, null);
  assert.equal(metrics("free", 2).estimatedMarginalUsd.value, "0.000000");
  assert.equal(costPresentation(metrics("free"), usage, undefined, now).notes.estimatedMarginalUsd, "cost.free");
});
