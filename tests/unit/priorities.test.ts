import assert from "node:assert/strict";
import test from "node:test";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { prioritize } from "../../src/core/analysis/priorities.ts";
import type { Finding } from "../../src/core/contracts/schema.ts";
import { knownSeconds, unknownSeconds } from "../../src/core/savings/metrics.ts";

const meta = { apiVersion: "v1", ghVersion: "2", requestedFrom: "2026-01-01", requestedTo: "2026-01-08" };
const coverage = buildCoverage(meta, {});
function finding(id: string, overrides: Partial<Finding> = {}): Finding {
  return {
    findingId: id, fingerprint: id, ruleId: "CD001", ruleVersion: "1", workflowPath: "ci.yml", workflowHash: "same",
    evidenceLevel: "observed", patchability: "eligible", title: id, renderedText: id, assumptions: [], blockers: [],
    evidenceRefs: ["run:" + id, "run:replacement"], standaloneRunnerSeconds: knownSeconds(100, "scenario"), ...overrides,
  };
}

test("priority uses distinct affected runs, keeps deterministic ties and leaves report inputs untouched", () => {
  const findings = [finding("b"), finding("a"), finding("c", { workflowPath: "other.yml" }),
    finding("duplicate", { evidenceRefs: ["run:b"], standaloneRunnerSeconds: knownSeconds(0.125, "scenario") })];
  const rows = prioritize({ findings, coverage });
  assert.deepEqual(rows.map(r => r.finding.findingId), ["a", "b", "c", "duplicate"]);
  assert.deepEqual(rows.map(r => r.priority.runs), [2, 2, 1, 2]);
  assert.equal(rows[0]?.priority.score?.toFixed(1), "82.5");
  assert.equal(rows[3]?.priority.seconds, 0.125);
  assert.deepEqual(findings.map(f => f.findingId), ["b", "a", "c", "duplicate"]);
});

test("blocked, zero and unknown effects are never ranked and reduced evidence lowers priority", () => {
  const findings = [finding("blocked", { blockers: ["REQUIRED_CHECK_PENDING_RISK"] }),
    finding("unknown", { standaloneRunnerSeconds: unknownSeconds("none", "NO_RUN") }),
    finding("zero", { standaloneRunnerSeconds: knownSeconds(0, "none") }),
    finding("inferred", { evidenceLevel: "inferred" }), finding("observed"), finding("manual", { patchability: "review-only" })];
  const rows = prioritize({ findings, coverage });
  assert.deepEqual(rows.slice(0, 3).map(r => r.finding.findingId), ["observed", "manual", "inferred"]);
  assert.deepEqual(rows.slice(3).map(r => r.priority.score), [null, null, null]);
  assert.equal(rows.find(row => row.finding.findingId === "unknown")?.priority.seconds, null);
  const partial = prioritize({ findings, coverage: buildCoverage(meta, { history: { status: "partial" } }) });
  assert.ok((partial[0]!.priority.score ?? 0) < rows[0]!.priority.score!);
});

test("goals use separate tiers and expose shared run evidence without adding savings", () => {
  const report = { coverage, findings: [finding("run"), finding("matrix", { ruleId: "CD004", evidenceRefs: ["run:run#job"] }),
    finding("artifact", { ruleId: "CD008" }), finding("cache", { ruleId: "CD006" })] };
  assert.equal(prioritize(report, "storage")[0]?.finding.ruleId, "CD008");
  assert.equal(prioritize(report, "quick-wins")[0]?.finding.ruleId, "CD006");
  const first = prioritize(report, "latency")[0]!;
  assert.equal(first.finding.ruleId, "CD004");
  assert.deepEqual(first.priority.sharedRuns, ["run:run"]);
});

import { PRICING_SNAPSHOT } from "../../src/core/data/index.ts";
import { knownString, unknownString } from "../../src/core/savings/metrics.ts";
test("cost uses saved SKU prices and rounds each job only once", () => {
  const sku = PRICING_SNAPSHOT.rows[0]!;
  const jobs = [{jobId:"1",durationMillis:61000,sku:knownString(sku.sku,"fixture"),removals:[
    {findingId:"short",startMillis:0,endMillis:2000},{findingId:"short",startMillis:0,endMillis:2000}]},
    {jobId:"2",durationMillis:60000,sku:unknownString("fixture","NO_RATE"),removals:[{findingId:"other",startMillis:0,endMillis:60000}]}];
  const rows = prioritize({findings:[finding("other"),finding("short")],coverage,normalizedInputs:{jobs,sourceRefs:[]},pricingSnapshot:PRICING_SNAPSHOT});
  assert.equal(rows[0]?.priority.modeledMicroUsd,sku.usdPerMinuteMicro);
  assert.equal(rows[1]?.priority.modeledMicroUsd,null);
});

import { combinedSavings } from "../../src/core/analysis/cost-advice.ts";

test("automatic cost modelling unions overlaps, excludes blocked and suppressed actions and rounds once", () => {
  const rate = PRICING_SNAPSHOT.rows[0]!;
  const jobs = [{ jobId: "1", durationMillis: 121000, sku: knownString(rate.sku,"fixture"), removals: [
    { findingId: "a", startMillis: 0, endMillis: 40000 },
    { findingId: "b", startMillis: 20000, endMillis: 60000 },
    { findingId: "blocked", startMillis: 60000, endMillis: 121000 },
    { findingId: "hidden", startMillis: 60000, endMillis: 121000 },
  ] }];
  const report = { normalizedInputs: { jobs, sourceRefs: [] }, pricingSnapshot: PRICING_SNAPSHOT, coverage,
    findings: [finding("a"), finding("b"), finding("blocked", { blockers: ["blocked"] }), finding("hidden")] };
  const hidden = new Set(["hidden"]);
  const combined = combinedSavings(report, hidden);
  assert.deepEqual(combined.candidates.map(c => c.findingId), ["a", "b"]);
  assert.equal(combined.sharedJobs, 1);
  assert.equal(combined.seconds, 60);
  assert.equal(combined.roundedMinutes, 1);
  assert.equal(combined.listMicroUsd, rate.usdPerMinuteMicro);
  assert.equal(combined.candidates.reduce((n, c) => n + c.standaloneMicroUsd!, 0), rate.usdPerMinuteMicro * 2);
  const unknown = combinedSavings({ ...report, normalizedInputs: { sourceRefs: [], jobs: [
    { ...jobs[0]!, sku: unknownString("unknown", "UNKNOWN_SKU") }] } }, hidden);
  assert.equal(unknown.seconds, 60);
  assert.equal(unknown.listMicroUsd, null);
});

test("timeout evidence shares later runs once without counting replacement runs or matrix legs twice", () => {
  const timeout = finding("timeout", { ruleId: "CD005", evidenceRefs: [
    "run:replacement#job:one", "run:shared#job:two", "run:shared#job:three", "run:solo#job:four", "run:solo#job:five",
  ], standaloneRunnerSeconds: unknownSeconds("no savings", "NO_RUN") });
  const rows = prioritize({ coverage, findings: [finding("shared"), timeout] });
  assert.deepEqual(rows.map(row => row.priority.sharedRuns), [["run:shared"], ["run:shared"]]);
  assert.deepEqual(rows.map(row => row.priority.runs), [1, 3]);
});
