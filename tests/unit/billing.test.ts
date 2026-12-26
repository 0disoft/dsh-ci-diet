import { repositoryCosts } from "../../src/core/billing/evidence.ts";
import { usageScope } from "../../src/core/billing/usage-cache.ts";
import { ReviewService } from "../../src/dsh/host/review.ts";
import { engineSettingsOf, defaultPluginSettings } from "../../src/core/config/plugin-settings.ts";
import { costAdvice } from "../../src/core/analysis/cost-advice.ts";
import { billingBreakdown } from "../../src/core/analysis/impact.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { reportIdFor } from "../../src/core/analysis/report-id.ts";
import { billingAccountOf, readGithubUsage } from "../../src/core/billing/github-usage.ts";
import { parseUsageDecimal, usageDecimal } from "../../src/core/billing/decimal.ts";
import { reconcileGithubUsage } from "../../src/core/billing/reconcile.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import type { HistoryBundle, HistoryJob } from "../../src/core/history/model.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { computeReportMetrics } from "../../src/core/savings/report-metrics.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { isolatedEnv } from "../helpers/test-env.ts";
import { digestOf } from "../../src/shared/cdj1.ts";

const CLI = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const run = promisify(execFile);
const account = billingAccountOf("organization:ACME")!;
const scope = { account, repository: "acme/app", from: "2026-10-20", to: "2026-10-21" };
const header = "date,product,sku,quantity,unit_type,applied_cost_per_quantity,gross_amount,discount_amount,net_amount,"
  + "username,user_id,organization,repository,workflow_path,cost_center_name";

function row(input: Partial<{
  date: string; product: string; sku: string; quantity: string; unit: string; gross: string; discount: string; net: string;
  organization: string; repository: string; costCenter: string;
}> = {}): string {
  return [input.date ?? "2026-10-20", input.product ?? "Actions", input.sku ?? "actions_linux", input.quantity ?? "1",
    input.unit ?? "minutes", "0.006", input.gross ?? ".006", input.discount ?? "0", input.net ?? ".006",
    "private-user", "123456", input.organization ?? "Acme", input.repository ?? "Acme/App", ".github/workflows/ci.yml",
    input.costCenter ?? "private cost center"].map((field) => '"' + field.replaceAll('"', '""') + '"').join(",");
}

const csv = Buffer.from("\uFEFF" + [
  header,
  row({ discount: ".006", net: "0", repository: "App", costCenter: 'Operations, "internal"\r\nconfidential' }),
  row({ sku: "Actions Linux", quantity: "2", gross: ".012", discount: ".002", net: ".010" }),
  row({ sku: "actions_macos", gross: ".062", net: ".062" }),
  row({ sku: "actions_windows", quantity: "2", gross: ".020", discount: ".010", net: ".010" }),
  row({ sku: "actions_linux_16_core", gross: ".080", net: ".080" }),
  row({ sku: "actions_storage", unit: "GB", gross: ".015", net: ".015" }),
  row({ organization: "Other", repository: "Other/App", gross: ".060", net: ".060" }),
  row({ repository: "Acme/Other", gross: ".003", net: ".003" }),
  row({ repository: "", gross: ".004", net: ".004" }),
  row({ product: "Packages", gross: ".005", net: ".005" }),
  row({ date: "2026-10-19", gross: ".006", net: ".006" }),
  row({ date: "2026-10-21", sku: "actions_linux_arm", gross: ".005", net: ".005" }),
].join("\r\n") + "\r\n");

function model(root: string, windowsStart = "2026-10-20T23:59:00Z") {
  const binding = createLocalBinding(root, "2026-10-22T01:00:00Z", { repositoryFullName: "acme/app" }).binding;
  const job = (jobId: string, sku: string, startedAt: string, durationMillis: number): HistoryJob => ({
    jobId, sku, runId: "100", attempt: 1, name: jobId, workflowPath: ".github/workflows/ci.yml", startedAt, durationMillis,
    completedAt: new Date(Date.parse(startedAt) + durationMillis).toISOString(),
    conclusion: "success", labels: ["ubuntu-latest"], runnerName: null,
  });
  const jobs = [
    job("1", "actions_linux", "2026-10-20T04:00:00Z", 90_000),
    job("2", "actions_linux", "2026-10-19T23:01:00-05:00", 30_000),
    job("3", "actions_macos", "2026-10-20T04:00:00Z", 35_000),
    job("4", "actions_windows", windowsStart, 120_000),
    job("5", "actions_windows", "2026-10-20T04:00:00Z", 90_000),
    job("6", "actions_linux", "2026-10-21T04:00:00Z", 30_000),
  ];
  const requestedFrom = "2026-10-19T00:00:00Z", requestedTo = "2026-10-22T00:00:00Z";
  const coverage = buildCoverage({ apiVersion: "2026-03-10", ghVersion: "gh 2.0.0", requestedFrom, requestedTo }, {});
  const history: HistoryBundle = {
    repositoryId: "1", repositoryFullName: "acme/app", defaultBranch: "main", requestedFrom, requestedTo,
    collectionScope: { source: "github-actions", runTimeField: "created_at", workflows: "all", events: "all", attempts: "all",
      limits: { maxRuns: 100, maxRequests: 400 } },
    coverage, missingScopes: [], pulls: new Map(), workflows: [], retention: null, protection: null, artifacts: [],
    runs: [{ runId: "100", headSha: "a".repeat(40), headBranch: "main", event: "push", createdAt: requestedFrom,
      workflowPath: jobs[0]!.workflowPath, workflowName: "CI", attempt: 1, conclusion: "success",
      pullRequestNumbers: [], jobs, definition: null, definitionResolution: "unresolved" }],
  };
  const built = buildHistoryReport({ binding, history, workflows: [], config: DEFAULT_CONFIG, generatedAt: binding.createdAt,
    enabledRules: [] }).report;
  const inputs = built.normalizedInputs.jobs.map((job) => job.jobId === "1"
    ? { ...job, removals: [{ startMillis: 0, endMillis: 45_000, findingId: "fixture-saving" }] } : job);
  const { reportId: _id, ...rest } = built;
  const changed = { ...rest, normalizedInputs: { ...built.normalizedInputs, jobs: inputs },
    metrics: computeReportMetrics(inputs, { unavailableReason: "HISTORY_EMPTY" }).metrics };
  return { binding, history, report: { ...changed, reportId: reportIdFor(changed) } };
}

test("reconciles discounted and fully covered usage, mixed SKUs, and every source dollar exactly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-billing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = model(root);
  const result = reconcileGithubUsage(readGithubUsage(csv), scope, evidence);
  assert.equal(result.scope.account.name, "acme");
  assert.equal(result.source.total.netUsd, "0.26");
  assert.equal(result.source.matched.netUsd, "0.072");
  const breakdown = billingBreakdown(result);
  assert.equal(usageDecimal(breakdown.skus.reduce((sum,row)=>sum+parseUsageDecimal(row.netUsd)!,0n)), "0.072");
  assert.equal(result.source.unmatched.netUsd, "0.015");
  assert.equal(result.source.inScope.netUsd, "0.087");
  const monetary = [result.source.matched, result.source.unmatched, ...result.source.excluded];
  for (const field of ["grossUsd", "discountUsd", "netUsd"] as const) {
    assert.equal(usageDecimal(monetary.reduce((sum, item) => sum + parseUsageDecimal(item[field])!, 0n)), result.source.total[field]);
  }
  assert.equal(monetary.reduce((sum, item) => sum + item.rows, 0), result.source.total.rows);
  assert.equal(result.source.total.rows, 12);
  assert.deepEqual(result.source.amountMismatchLines, []);
  assert.deepEqual(result.source.excluded.map(({ reason }) => reason), [
    "ACCOUNT_SCOPE_UNVERIFIED", "OTHER_PRODUCT", "OTHER_REPOSITORY", "OUTSIDE_DATE_RANGE", "REPOSITORY_MISSING", "SKU_UNSUPPORTED", "UNIT_UNSUPPORTED",
  ]);
  assert.deepEqual(result.source.excluded.find(({ reason }) => reason === "SKU_UNSUPPORTED")?.sourceLines, [7]);
  const linux = result.buckets.find((row) => row.date === "2026-10-20" && row.sku === "actions_linux")!;
  assert.equal(linux.status, "compared");
  assert.deepEqual(linux.source, { quantityMinutes: "3", rows: 2, grossUsd: "0.018", discountUsd: "0.008", netUsd: "0.01" });
  assert.deepEqual(linux.model, { jobs: 2, baselineMinutes: 3, scenarioMinutes: 2, baselineListUsd: "0.018", estimatedListSavingsUsd: "0.006" });
  assert.equal(linux.reportedMinusModeledMinutes, "0");
  assert.equal(result.buckets.find(({ sku }) => sku === "actions_windows")?.reason, "MODEL_JOB_CROSSES_UTC_DAY");
  assert.equal(result.buckets.find(({ sku }) => sku === "actions_windows")?.reportedMinusModeledMinutes, null);
  assert.equal(result.buckets.find(({ sku }) => sku === "actions_linux_arm")?.reason, "NO_OBSERVED_MODEL_USAGE");
  assert.equal(result.buckets.find(({ date, sku }) => date === "2026-10-21" && sku === "actions_linux")?.status, "model-only");
  assert.equal(result.model?.pricingSnapshotHash, evidence.report.pricingSnapshot.contentHash);
  assert.equal(result.model?.reportListSavingsUsd.value, "0.006000");
  assert.equal(evidence.report.metrics.actualBilledUsd.value, null);
  assert.doesNotMatch(JSON.stringify(result), /private-user|123456|private cost center|confidential/);

  const { pricingSnapshot: current, reportId: _reportId, ...report } = evidence.report;
  const rateRows = current.rows.map((row) => row.sku === "actions_linux" ? { ...row, usdPerMinuteMicro: 12_000 } : row);
  const pinned = { pricingSnapshotId: "earlier-fixture", observedAt: current.observedAt, rows: rateRows };
  const archived = { ...report, pricingSnapshot: { ...current, ...pinned, contentHash: digestOf(pinned) } };
  const replay = reconcileGithubUsage(readGithubUsage(csv), scope,
    { ...evidence, report: { ...archived, reportId: reportIdFor(archived) } });
  assert.equal(replay.model?.pricingSnapshotId, "earlier-fixture");
  assert.equal(replay.buckets.find(({ sku, date }) => sku === "actions_linux" && date === scope.from)?.model?.estimatedListSavingsUsd, "0.012");
  assert.deepEqual(replay.source, result.source);
});

test("preserves report amounts when dates or collection evidence cannot support comparison", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-billing-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = model(root);
  const input = readGithubUsage(Buffer.from([header, row(), row({ date: "2026-10-22" })].join("\n")));
  const dates = { ...scope, to: "2026-10-22" };
  const current = reconcileGithubUsage(input, dates, evidence);
  assert.equal(current.source.matched.netUsd, "0.006");
  assert.equal(current.source.unmatched.netUsd, "0.006");
  assert.equal(current.buckets.find(({ date }) => date === "2026-10-22")?.reason, "MODEL_DAY_NOT_FULLY_COVERED");
  const legacy = { ...evidence, history: { ...evidence.history, collectionScope: undefined } };
  const older = reconcileGithubUsage(input, dates, legacy);
  assert.equal(older.source.unmatched.netUsd, "0.012");
  assert.ok(older.buckets.every(({ reason }) => reason === "MODEL_COLLECTION_UNVERIFIED"));
  assert.ok(older.buckets.every(({ reportedMinusModeledMinutes }) => reportedMinusModeledMinutes === null));
});

test("keeps unsupported SKUs and unverified account rows outside comparisons", () => {
  const scopeForEnterprise = { ...scope, account: billingAccountOf("enterprise:example")! };
  const input = readGithubUsage(Buffer.from([header,
    row({ organization: "", repository: "acme/app" }),
    row({ repository: "another/app" }),
    row({ sku: "actions_linux_2_core_arm" }), row({ sku: "actions_linux_arm", unit: "normalized minutes" }),
    row({ quantity: "1e-10", gross: "-0.0000000001", discount: "0", net: "-0.000000000099999999" }),
  ].join("\n")));
  const result = reconcileGithubUsage(input, scopeForEnterprise, null);
  assert.equal(result.model, null);
  assert.equal(result.source.matched.rows, 0);
  assert.equal(result.source.inScope.netUsd, "-0.000000000099999999");
  assert.deepEqual(result.source.amountMismatchLines, [6]);
  assert.equal(result.buckets[0]?.reason, "MODEL_EVIDENCE_UNAVAILABLE");
  assert.deepEqual(result.source.excluded.map(({ reason }) => reason), [
    "ACCOUNT_SCOPE_UNVERIFIED", "REPOSITORY_OWNER_MISMATCH", "SKU_UNSUPPORTED", "UNIT_UNSUPPORTED",
  ]);
  assert.throws(() => reconcileGithubUsage(input, { ...scope, repository: "other/app" }, null), /BILLING_ACCOUNT_REPOSITORY_MISMATCH/);
  assert.throws(() => readGithubUsage(Buffer.from(header + "\n" + row({ date: "2026-02-30" }))), /BILLING_CSV_DATE/);
  assert.throws(() => readGithubUsage(Buffer.from(header + "\n" + row({ net: "oops" }))), /BILLING_CSV_NUMBER net_amount/);
  assert.throws(() => readGithubUsage(Buffer.from(header + "\n\"unfinished")), /BILLING_CSV_QUOTING/);
  assert.throws(() => readGithubUsage(Buffer.from(header + ",currency\n" + row() + ",EUR")), /BILLING_CSV_CURRENCY/);
});

test("offline CLI reconciliation reuses the same immutable result under concurrent imports", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-billing-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const usagePath = join(root, "usage.csv");
  writeFileSync(usagePath, csv);
  const evidence = model(root);
  const store = PatchStore.open(stateDir);
  store.saveHistorySnapshot(evidence.binding, evidence.history, evidence.report);
  const newer = buildHistoryReport({ binding: evidence.binding, history: evidence.history, config: DEFAULT_CONFIG,
    workflows: [], generatedAt: "2026-10-22T02:00:00Z", enabledRules: [] }).report;
  store.saveHistorySnapshot(evidence.binding, evidence.history, newer);
  const args = ["billing", "reconcile", "--state-dir", stateDir, "--usage", usagePath, "--account", "organization:acme",
    "--from", scope.from, "--to", scope.to, "--report", evidence.report.reportId];
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], { cwd: root, env: isolatedEnv(), encoding: "utf8" });
  const [first, second] = await Promise.all([cli(...args), cli(...args)]);
  assert.equal(first.stdout, second.stdout);
  const result = JSON.parse(first.stdout);
  assert.equal(result.model.reportId, evidence.report.reportId);
  const record = result.reconciliationId + ".json";
  assert.deepEqual(readdirSync(join(stateDir, "billing")), [record]);
  const saved = join(stateDir, "billing", record);
  if (process.platform !== "win32") assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.equal((await cli("billing", "report", "--id", result.reconciliationId, "--state-dir", stateDir)).stdout, first.stdout);
  assert.equal(readFileSync(saved, "utf8"), first.stdout);
  const current = JSON.parse((await cli(...args.slice(0, -2))).stdout);
  assert.equal(current.model.reportId, newer.reportId);
  assert.notEqual(current.reconciliationId, result.reconciliationId);
  assert.deepEqual(current.source.total, result.source.total);
  assert.equal(readdirSync(join(stateDir, "billing")).length, 2);

  assert.equal(store.prune(new Date("2027-03-01T00:00:00Z"), { reportDays: 1, planDays: 1, cacheDays: 1 }).removedReports, 2);
  assert.equal((await cli("billing", "report", "--id", result.reconciliationId, "--state-dir", stateDir)).stdout, first.stdout);

  const bad = join(root, "bad.csv");
  const unused = join(root, "unused-state");
  writeFileSync(bad, header + "\n" + row({ net: "invalid" }));
  await assert.rejects(cli("billing", "reconcile", "--usage", bad, "--account", "organization:acme", "--repository", "acme/app",
    "--from", scope.from, "--to", scope.to, "--state-dir", unused), /BILLING_CSV_NUMBER/);
  assert.equal(existsSync(unused), false);
  writeFileSync(saved, JSON.stringify({ ...result, source: { ...result.source, total: { ...result.source.total, netUsd: "99" } } }));
  await assert.rejects(cli("billing", "report", "--id", result.reconciliationId, "--state-dir", stateDir), /STATE_INVALID/);
});

test("billing breakdown accepts totals wider than a single CSV field", t => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-billing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const large = row({ quantity: "5e29", gross: "5e29", net: "5e29" });
  const usage = readGithubUsage(Buffer.from([header, large, large].join("\n")));
  const breakdown = billingBreakdown(reconcileGithubUsage(usage, scope, model(root)));
  const total = "1" + "0".repeat(30);
  assert.equal(breakdown.skus[0]?.minutes, total);
  assert.equal(breakdown.skus[0]?.netUsd, total);
  assert.throws(() => readGithubUsage(Buffer.from(header + "\n" + row({ net: total }))), /BILLING_CSV_NUMBER/);
});

test("a job ending at UTC midnight consumes minutes only on the preceding day", t => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-billing-midnight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dates = { ...scope, from: "2026-10-19", to: "2026-10-20" };
  const usage = readGithubUsage(Buffer.from([header, ...[dates.from, dates.to].map(date =>
    row({ date, sku: "actions_windows", quantity: "2" }))].join("\n")));
  const compare = (start: string) => reconcileGithubUsage(usage, dates, model(root, start)).buckets
    .filter(bucket => bucket.sku === "actions_windows");
  const exact = compare("2026-10-19T23:58:00Z");
  assert.deepEqual(exact.map(b => [b.date, b.status, b.model?.baselineMinutes]), [
    [dates.from, "compared", 2], [dates.to, "compared", 2],
  ]);
  const crossing = compare("2026-10-19T23:58:00.001Z");
  assert.deepEqual(crossing.map(b => b.reason), ["MODEL_JOB_CROSSES_UTC_DAY", "MODEL_JOB_CROSSES_UTC_DAY"]);
});

test("opted-in cost evidence selects only a matching repository and UTC period and never adds CSV to API totals", async t => {
  const root = mkdtempSync(join(tmpdir(), "diet-cost-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = PatchStore.open(join(root, "state"));
  const saved = model(root);
  const evidence = { ...saved, history: { ...saved.history, repositoryOwnerType: "Organization" as const, repositoryOwnerId: "42" } };
  const now = new Date("2026-10-22T09:00:00Z");
  const input = readGithubUsage(Buffer.from([header, row(), row({ repository: "acme/other" })].join("\n")));
  const save = (to: string) => {
    const result = reconcileGithubUsage(input, { ...scope, to }, evidence);
    store.billing.save(result);
    const at = new Date("2026-10-22T07:00:00Z");
    utimesSync(join(store.root, "billing", result.reconciliationId + ".json"), at, at);
  };
  save("2026-10-21");
  save("2026-10-20");
  const read = (date = now) => repositoryCosts(store.billing, evidence, date, true);
  assert.deepEqual(repositoryCosts(store.billing, evidence, now, false), {});
  assert.deepEqual(read(), { csvUsage: { from: scope.from, to: scope.to, savedAt: "2026-10-22T07:00:00.000Z", netUsd: "0.006" } });
  assert.deepEqual(read(new Date("2026-11-01T00:00:00Z")), {});
  assert.deepEqual(read(new Date("2026-10-22T06:00:00Z")), {});
  for (const mismatch of [{ repositoryOwnerId: "43" }, { repositoryId: "2" }, { repositoryOwnerType: "User" as const }]) {
    assert.deepEqual(repositoryCosts(store.billing, { ...evidence, history: { ...evidence.history, ...mismatch } }, now, true), {});
  }
  store.saveHistorySnapshot(evidence.binding, evidence.history, evidence.report);
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir: store.root });
  for (const enabled of [false, true]) {
    const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false, billingUsage: enabled }));
    const result = await service.execute({ sessionId: "s", action: "load", costs: true }, "browser", new AbortController().signal);
    const advice = costAdvice(store, evidence, now, 524288, enabled);
    const expected = enabled ? read().csvUsage : undefined;
    assert.deepEqual("csvUsage" in result ? result.csvUsage : undefined, expected);
    assert.deepEqual(advice.csvUsage, expected);
    assert.equal(advice.discountShare, null);
    assert.equal("monthlyUsage" in result, false);
  }
  const permission = { status: "permission" as const, month: "2026-10", collectedAt: now.toISOString() };
  const scopeKey = usageScope(evidence.history)!;
  const signal = new AbortController().signal;
  await store.billing.usage.collect(scopeKey, now, signal, async () => permission);
  assert.deepEqual(read().monthlyUsage, permission);
  assert.equal(read().csvUsage?.netUsd, "0.006");
  const api = { month: "2026-10", collectedAt: now.toISOString(), status: "available" as const,
    minutes: "20", grossUsd: "2", discountUsd: "1", netUsd: "1" };
  await store.billing.usage.collect(scopeKey, now, signal, async () => api);
  assert.deepEqual(read(), { monthlyUsage: api });
  assert.deepEqual(repositoryCosts(store.billing, evidence, now, false), {});
  const newer = { ...api, collectedAt: "2026-10-22T09:01:00Z", netUsd: "0" };
  const withSnapshot = { ...evidence, history: { ...evidence.history, monthlyUsage: newer } };
  assert.deepEqual(repositoryCosts(store.billing, withSnapshot, now, true), { monthlyUsage: api });
  assert.deepEqual(repositoryCosts(store.billing, withSnapshot, new Date(newer.collectedAt), true), { monthlyUsage: newer });
});
