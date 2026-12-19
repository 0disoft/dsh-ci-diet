import { missingScope } from "../../src/core/history/collect-jobs.ts";
import { readLocalWorkflowCalls } from "../../src/adapters/github/workflow-evidence.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyseHistoryTimings, workflowTimingKey } from "../../src/core/analysis/history-timings.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import type { Dimension } from "../../src/core/contracts/schema.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import type { HistoryBundle, HistoryRun } from "../../src/core/history/model.ts";
import { localizedFinding } from "../../src/core/report/localize.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { attributeWorkflowJobs } from "../../src/core/workflow/attribution.ts";
import { historyFromRecord, historyRecord } from "../../src/core/history/storage.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";

const path = ".github/workflows/ci.yml";
const stamp = (seconds: number) => new Date(Date.UTC(2026, 10, 10, 0, 0, seconds)).toISOString();
const job = (name: string, start: number, end: number, index: number) => ({
  jobId: String(index), runId: "100", attempt: 1, name, workflowPath: path, conclusion: "success",
  startedAt: stamp(start), completedAt: stamp(end), durationMillis: (end - start) * 1000,
  labels: ["ubuntu-latest"], runnerName: "hosted", sku: "actions_linux",
});
const matrixWorkflow = parseWorkflow(path, `on: push
jobs:
  start:
    runs-on: ubuntu-latest
  build:
    name: build \${{ matrix.node }}
    needs: start
    strategy:
      matrix:
        node: [18, 20, 21, 22, 23, 24]
    runs-on: ubuntu-latest
  lint:
    needs: start
    runs-on: ubuntu-latest
  finish:
    needs: [build, lint]
    runs-on: ubuntu-latest
`);
const matrixJobs = [job("start", 10, 20, 1), ...[18, 20, 21, 22, 23, 24].map((node, i) =>
  job("build " + node, 25, 40 + 2 * i, 2 + i)), job("lint", 20, 45, 8), job("finish", 55, 61, 9)];
const baseline = {
  runId: "100", workflowPath: path, workflowName: "CI", headSha: "a".repeat(40), headBranch: "main", event: "push",
  createdAt: stamp(0), attempt: 1, conclusion: "success", pullRequestNumbers: [],
  timing: { startedAt: stamp(10), status: "completed" }, jobs: matrixJobs, definition: matrixWorkflow,
  definitionResolution: "resolved", definitionEvidence: { kind: "commit", refs: ["a".repeat(40)] },
} satisfies HistoryRun;

function evidence(runs: readonly HistoryRun[]): HistoryBundle {
  const complete: Dimension = { status: "complete", scope: "repo", fetched: runs.length, expected: runs.length, reasons: [], missingScopes: [] };
  return { repositoryId: "0", repositoryFullName: "owner/repo", defaultBranch: "main", requestedFrom: stamp(0), requestedTo: stamp(120),
    runs, pulls: new Map(), workflows: [], artifacts: [], retention: null, protection: null,
    coverage: { history: complete, workflowDefinitions: complete, changedFiles: complete, protectionRules: complete, retentionPolicy: complete },
    missingScopes: [] };
}

test("reports queue, elapsed execution and tied critical paths independently of total runner work", () => {
  const history = evidence([baseline]);
  const { metrics, byDefinition } = analyseHistoryTimings(history);
  assert.equal(metrics.queueSeconds.value, 10);
  assert.equal(metrics.executionSpanSeconds.value, 51);
  assert.equal(metrics.criticalPathWorkSeconds.value, 41);
  const paths = byDefinition.get(workflowTimingKey(matrixWorkflow));
  assert.equal(paths?.runs, 1);
  assert.deepEqual(Object.fromEntries(paths?.occurrences ?? []), { start: 1, build: 1, lint: 1, finish: 1 });
  const binding = createLocalBinding(process.cwd(), stamp(0), { repositoryFullName: "owner/repo" }).binding;
  const { report } = buildHistoryReport({ binding, workflows: [matrixWorkflow], history, config: DEFAULT_CONFIG,
    generatedAt: stamp(120), enabledRules: ["CD004"] });
  assert.equal(report.metrics.observedRunnerSeconds.value, 161);
  assert.equal(report.metrics.estimatedUserWaitReductionSeconds.status, "unknown");
  const finding = report.findings[0]!;
  assert.equal(finding.message?.params?.criticalRuns, 1);
  assert.match(localizedFinding(finding, "en").text, /critical path in 1 of 1/);
});

test("keeps separate sample coverage for retries, missing jobs and unsupported dependency graphs", () => {
  const retry = { ...baseline, runId: "101", attempt: 2 };
  const missingLeg = { ...baseline, runId: "102", jobs: matrixJobs.slice(1) };
  const known = analyseHistoryTimings(evidence([baseline, retry, missingLeg])).metrics;
  assert.match(known.queueSeconds.basis, /2\/3/);
  assert.match(known.executionSpanSeconds.basis, /2\/3/);
  assert.match(known.criticalPathWorkSeconds.basis, /1\/3/);
  assert.equal(analyseHistoryTimings(evidence([missingLeg])).metrics.criticalPathWorkSeconds.reason, "MISSING_JOB_INSTANCES");
  for (const [text, reason] of [
    ["    if: success()\n    runs-on: ubuntu-latest", "CONDITIONAL_JOB"],
    ["    uses: owner/repo/.github/workflows/ci.yml@main", "REUSABLE_JOB"],
    ["    needs: ${{ inputs.prerequisites }}\n    runs-on: ubuntu-latest", "UNVERIFIED_NEEDS"],
    ["    needs: build\n    runs-on: ubuntu-latest", "CYCLIC_JOB_DEPENDENCIES"],
    ["    strategy:\n      matrix: ${{ fromJSON(inputs.matrix) }}\n    runs-on: ubuntu-latest", "UNRESOLVED_MATRIX"],
  ] as const) {
    const definition = parseWorkflow(path, "on: push\njobs:\n  build:\n" + text + "\n");
    const metrics = analyseHistoryTimings(evidence([{ ...baseline, definition }])).metrics;
    assert.ok(metrics.criticalPathWorkSeconds.reason?.startsWith(reason + " ("), metrics.criticalPathWorkSeconds.reason ?? "");
    assert.ok(metrics.criticalPathWorkSeconds.reason?.includes(path));
    assert.equal(metrics.executionSpanSeconds.value, 51);
  }
  const legacy = { ...baseline, timing: undefined };
  assert.equal(analyseHistoryTimings(evidence([legacy])).metrics.queueSeconds.status, "unknown");
  const unresolved = { ...baseline, definitionEvidence: undefined };
  assert.equal(analyseHistoryTimings(evidence([unresolved])).metrics.criticalPathWorkSeconds.reason, "UNVERIFIED_WORKFLOW_DEFINITION");
});


test("a same-commit call contributes its child DAG once per caller leg", () => {
  const child = parseWorkflow(".github/workflows/shared.yml", `on: workflow_call
jobs:
  setup:
    runs-on: ubuntu-latest
  test:
    needs: setup
    name: Test \${{ matrix.runtime }}
    strategy:
      matrix:
        runtime: [20, 22]
    runs-on: ubuntu-latest
`);
  const parent = parseWorkflow(path, `on: push
jobs:
  prepare:
    runs-on: ubuntu-latest
  check:
    name: Check \${{ matrix.platform }}
    needs: prepare
    strategy:
      matrix:
        platform: [linux, mac]
    uses: ./.github/workflows/shared.yml
  lint:
    needs: prepare
    runs-on: ubuntu-latest
  finish:
    needs: [check, lint]
    runs-on: ubuntu-latest
`);
  const definition = { ...parent, calledWorkflows: [child] };
  const rows = [
    job("prepare", 10, 13, 1),
    job("Check linux / setup", 13, 15, 2),
    job("Check linux / Test 20", 15, 19, 3),
    job("Check linux / Test 22", 15, 20, 4),
    job("Check mac / setup", 13, 17, 5),
    job("Check mac / Test 20", 17, 24, 6),
    job("Check mac / Test 22", 17, 25, 7),
    job("lint", 13, 23, 8),
    job("finish", 25, 27, 9),
  ];
  const run = { ...baseline, definition, jobs: rows };
  const bundle = evidence([run, { ...run, runId: "101" }]);
  const restored = historyFromRecord(JSON.parse(JSON.stringify(historyRecord(bundle))));
  assert.equal(restored.runs[0]?.definition, restored.runs[1]?.definition, "the existing definition table deduplicates the composed workflow");
  const { attributions } = attributeWorkflowJobs(restored.runs[0]!.definition!, rows, run.definitionEvidence.refs);
  const mac = attributions[6]!;
  assert.ok(mac.ok);
  assert.deepEqual(mac.instance.matrix, { runtime: 22 });
  assert.deepEqual(mac.instance.call, { workflowPath: path, jobKey: "check", matrix: { platform: "mac" } });
  assert.equal(mac.instance.definition.path, child.path);
  assert.deepEqual(mac.definitionRefs, run.definitionEvidence.refs);
  assert.equal(new Set(attributions.map((row) => row.ok && row.instance.key)).size, rows.length);
  const result = analyseHistoryTimings(evidence([restored.runs[0]!]));
  const scenario = simulateJobs(restored, path, [
    { caller: "check", job: "test", reducePercent: 50 },
    { job: "lint", reducePercent: 50 },
  ]).scenarios[0]!;
  assert.equal(scenario.projectedSeconds, 13, "prepare 3 + mac setup 4 + mac test 4 + finish 2");
  assert.deepEqual(scenario.choices.map(choice => choice.completionReductionSeconds), [4, 2, 0]);
  assert.equal(result.metrics.criticalPathWorkSeconds.value, 17, "prepare 3 + max(linux 2+5, mac 4+8, lint 10) + finish 2");
  assert.deepEqual(Object.fromEntries(result.byDefinition.get(workflowTimingKey(parent))!.occurrences), { prepare: 1, check: 1, finish: 1 });

  const duplicated = analyseHistoryTimings(evidence([{ ...run, jobs: [...rows, { ...rows[6]!, jobId: "10" }] }]));
  assert.match(duplicated.metrics.criticalPathWorkSeconds.reason ?? "", /DUPLICATE_JOB_INSTANCE.*jobs.check.*shared.yml#jobs.test/);
  const withoutChild = { ...run, definition: parent };
  const missing = analyseHistoryTimings(evidence([withoutChild]));
  assert.match(missing.metrics.criticalPathWorkSeconds.reason ?? "", /UNVERIFIED_CALLED_WORKFLOW.*ci.yml#jobs.check/);
  const mixed = analyseHistoryTimings(evidence([run, withoutChild]));
  assert.equal(mixed.metrics.criticalPathWorkSeconds.value, 17);
  assert.match(mixed.metrics.criticalPathWorkSeconds.basis, /UNVERIFIED_CALLED_WORKFLOW.*ci.yml#jobs.check/);

  const conditional = { ...definition, calledWorkflows: [parseWorkflow(child.path, `on: workflow_call
jobs:
  setup:
    if: inputs.run
    runs-on: ubuntu-latest
`)] };
  assert.match(analyseHistoryTimings(evidence([{ ...run, definition: conditional }])).metrics.criticalPathWorkSeconds.reason ?? "",
    /CONDITIONAL_JOB.*jobs.check.*shared.yml#jobs.setup/);
});

test("nested local calls fetch shared definitions once and preserve both paths through fan-in", async () => {
  const child = parseWorkflow(".github/workflows/mid.yml", "on: workflow_call\njobs:\n  nested:\n    uses: ./.github/workflows/leaf.yml");
  const leaf = parseWorkflow(".github/workflows/leaf.yml", "on: workflow_call\njobs:\n  test:\n    runs-on: ubuntu-latest");
  const parent = parseWorkflow(path, `on: push
jobs:
  a:
    uses: ./.github/workflows/mid.yml
  b:
    uses: ./.github/workflows/mid.yml
  finish:
    needs: [a, b]
    runs-on: ubuntu-latest`);
  const reads: string[] = [];
  const definition = await readLocalWorkflowCalls(parent, baseline.definitionEvidence, async (file, ref) => {
    assert.equal(ref, baseline.headSha);
    reads.push(file);
    return file === child.path ? child : leaf;
  }, () => assert.fail("unexpected fetch failure"));
  assert.deepEqual(reads, [child.path, leaf.path]);
  const jobs = [job("a / nested / test", 10, 15, 1), job("b / nested / test", 10, 20, 2), job("finish", 20, 22, 3)];
  const { attributions } = attributeWorkflowJobs(definition, jobs);
  assert.equal(new Set(attributions.map(row => row.ok && row.instance.key)).size, 3);
  assert.equal(analyseHistoryTimings(evidence([{ ...baseline, definition, jobs }])).metrics.criticalPathWorkSeconds.value, 12);
  const cycle = parseWorkflow(leaf.path, "on: workflow_call\njobs:\n  again:\n    uses: ./.github/workflows/mid.yml");
  const cyclic = { ...parent, calledWorkflows: [child, cycle] };
  assert.equal(attributeWorkflowJobs(cyclic, jobs).issues[0]?.reason, "REUSABLE_WORKFLOW_CYCLE");
});

test("local call collection and attribution enforce the same depth limit", async () => {
  const chain = Array.from({ length: 11 }, (_, i) => parseWorkflow(".github/workflows/" + i + ".yml",
    "on: workflow_call\njobs:\n  call:\n    uses: ./.github/workflows/" + (i + 1) + ".yml"));
  let reads = 0;
  const definition = await readLocalWorkflowCalls(chain[0]!, baseline.definitionEvidence, async () => chain[++reads]!,
    () => assert.fail("unexpected fetch failure"));
  assert.equal(reads, 9);
  assert.equal(attributeWorkflowJobs(definition, []).issues[0]?.reason, "REUSABLE_WORKFLOW_DEPTH_LIMIT");
});

test("literal JSON matrices support excludes, includes, and bracket names without evaluating contexts", () => {
  for (const matrix of [
    `\${{ fromJSON('{"os":["mac","linux"],"exclude":[{"os":"mac"}],"include":[{"os":"win"}]}') }}`,
    `\n        os: \${{ fromJSON('["linux","win"]') }}`,
  ]) {
    const definition = parseWorkflow(path, `on: push
jobs:
  check:
    name: test \${{ matrix['os'] }}
    runs-on: ubuntu-latest
    strategy:
      matrix: ${matrix}`);
    const result = attributeWorkflowJobs(definition, [{ name: "test linux" }, { name: "test win" }]);
    assert.deepEqual(result.issues, []);
    assert.equal(result.instanceCount, 2);
    assert.deepEqual(result.attributions.map(row => row.ok && row.instance.matrix), [{ os: "linux" }, { os: "win" }]);
  }
});

import { simulate } from "../../src/core/analysis/simulate.ts";
test("scenario recomputes tied paths and sums matrix work separately", () => {
  const history = evidence([baseline, { ...baseline, runId: "102", attempt: 2 }]);
  const matrix = simulate(history, "ci.yml", "build", 50);
  assert.equal(matrix.excluded, 1);
  assert.equal(matrix.scenarios[0]?.completionReductionSeconds, 0);
  assert.equal(matrix.scenarios[0]?.runnerReductionSeconds, 60);
  assert.equal(simulate(history, path, "start", 50).scenarios[0]?.completionReductionSeconds, 5);
  assert.deepEqual(analyseHistoryTimings(history).byDefinition.get(workflowTimingKey(matrixWorkflow))?.matrix.get("build")?.spreads, [10]);
  assert.throws(() => simulate(history, path, "start", 101));
});

import { retries } from "../../src/core/rules/cd010.ts";
test("retries separate observed work from comparable failure recoveries", () => {
  const first = {...matrixJobs[0]!, conclusion:"failure"};
  const second = {...matrixJobs[0]!, jobId:"999", attempt:2};
  const run = {...baseline, attempt:2, jobs:[first,second,second]};
  const result = retries(evidence([run]));
  assert.equal(result.observedRetrySeconds,10);
  assert.equal(result.rows[0]?.recoveredRuns.length,1);
  assert.equal(result.rows[0]?.instabilityCandidate,false);
  const other = retries(evidence([{...run,jobs:[first,{...second,labels:["macos"]}]}]));
  assert.equal(other.rows[0]?.recoveredRuns.length,0);
});

import { simulateJobs } from "../../src/core/analysis/simulate.ts";
test("joint changes unlock a tied critical path and isolate different branches", () => {
  const h = evidence([baseline,{...baseline,runId:"200",headBranch:"other"}]);
  const r = simulateJobs(h,path,[{job:"build",reducePercent:50},{job:"lint",reducePercent:50}]);
  assert.equal(r.scenarios.length,2);
  assert.deepEqual(r.scenarios[0]!.choices.map(c => c.completionReductionSeconds),[12.5,0,0]);
  assert.throws(()=>simulateJobs(h,path,[{job:"build",reducePercent:20},{job:"build",leg:"build 18",reducePercent:20}]),/OVERLAPPING/);
  assert.equal(simulateJobs(h,path,[{job:"build",leg:"build 18",reducePercent:20}]).scenarios[0]?.runnerReductionSeconds,3);
});

test("critical runs distinguish a shorter matrix leg from a longest leg tied with lint", () => {
  const history = evidence([baseline]);
  const count = (leg: string) =>
    simulateJobs(history, path, [{ job: "build", leg, reducePercent: 20 }]).scenarios[0]?.criticalRuns;
  assert.equal(count("build 18"), 0);
  assert.equal(count("build 24"), 1);
  assert.equal(simulate(history, path, "build", 20).scenarios[0]?.criticalRuns, 1);
});

test("forecast groups use the PR base branch only for pull request events", () => {
  const branchRun = { ...baseline, runId: "101", pullRequestNumbers: [42] };
  const pushes = simulate(evidence([baseline, branchRun]), path, "start", 50);
  assert.deepEqual(pushes.scenarios.map(s => s.samples), [2]);

  const pullRun = (runId: string, baseBranch: string): HistoryRun => ({
    ...branchRun, runId, event: "pull_request", headBranch: "feature",
    definitionEvidence: {
      kind: "identical-pr-parents", refs: ["b".repeat(40), baseline.headSha],
      pull: { number: 42, baseBranch, baseSha: "b".repeat(40), headSha: baseline.headSha },
    },
  });
  const pulls = simulate(evidence([pullRun("102", "main"), pullRun("103", "release")]), path, "start", 50);
  assert.deepEqual(pulls.scenarios.map(s => [s.baseBranch, s.samples]), [["main", 1], ["release", 1]]);
});

test("decoded matrix strings cannot supply a second fromJSON expression", () => {
  for (const data of [
    { node: "${{ fromJSON('[18,20]') }}" },
    { include: `\${{ fromJSON('[{"node":18}]') }}` },
    { node: [18, 20], exclude: `\${{ fromJSON('[{"node":20}]') }}` },
  ]) {
    const literal = JSON.stringify(data).replaceAll("'", "''").replace("$", "\\u0024");
    const definition = parseWorkflow(path, `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix: \${{ fromJSON('${literal}') }}`);
    assert.equal(definition.jobs[0]?.matrix?.dynamic, true);
    const result = attributeWorkflowJobs(definition, [{ name: "test (18)" }]);
    assert.equal(result.issues[0]?.reason, "UNRESOLVED_MATRIX");
    assert.equal(result.attributions[0]?.ok, false);
  }
});

test("CD010 requires two distinct recovered runs and separates incomplete retry evidence", () => {
  const definition = parseWorkflow(path, "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n");
  const recovered = (runId: string, attempts: number): HistoryRun => ({
    ...baseline, definition, runId, attempt: attempts,
    jobs: Array.from({ length: attempts }, (_, i) => ({
      ...job("check", 10, 20, Number(runId) * 10 + i), runId, attempt: i + 1,
      conclusion: i % 2 === 0 ? "failure" : "success",
    })).reverse(),
  });
  const first = recovered("100", 4);
  const second = recovered("101", 2);
  const single = retries(evidence([first]));
  assert.deepEqual(single.rows[0]?.recoveredRuns, ["100"]);
  assert.equal(single.rows[0]?.failures, 1);
  assert.equal(single.rows[0]?.instabilityCandidate, false);

  const history = evidence([second, first]);
  const both = retries(history);
  assert.equal(both.partial, false);
  assert.equal(both.rows.length, 1);
  assert.equal(both.rows[0]?.attempts, 4);
  assert.deepEqual(both.rows[0]?.recoveredRuns, ["100", "101"]);
  assert.equal(both.rows[0]?.instabilityCandidate, true);
  assert.equal(both.observedRetrySeconds, 40);
  assert.equal(both.unverifiedSeconds, 0);

  const gap = missingScope({ family: "jobs", resource: "actions.runs.jobs", runId: second.runId,
    attempt: 1, reason: "JOB_COLLECTION_INCOMPLETE", resumable: true });
  const partial = retries({ ...history, missingScopes: [gap] });
  assert.equal(partial.partial, true);
  assert.equal(partial.observedRetrySeconds, 40);
  assert.equal(partial.unverifiedSeconds, 10);
  assert.deepEqual(partial.rows, single.rows);
  assert.equal(partial.rows[0]?.retrySeconds, 30);
});

import { costDrivers, decompose } from "../../src/core/analysis/cost-drivers.ts";
import { PRICING_SNAPSHOT } from "../../src/core/data/index.ts";

test("automatic comparison uses equal windows, isolates retry costs and replays observed matrix legs", () => {
  const second = { ...baseline, runId: "101", attempt: 2, createdAt: stamp(60),
    jobs: [...matrixJobs.map(job => ({ ...job, runId: "101", jobId: "9" + job.jobId })),
      { ...job("lint", 70, 90, 80), attempt: 2, runId: "101" }] };
  const history = evidence([baseline, second]);
  const result = costDrivers(history, PRICING_SNAPSHOT);
  const rate = PRICING_SNAPSHOT.rows.find(row => row.sku === "actions_linux")!.usdPerMinuteMicro;
  assert.equal(result.midpoint, stamp(60));
  assert.equal(result.before.matrixJobs, 6);
  assert.equal(result.after.retrySeconds, 20);
  assert.equal(result.deltaMicroUsd?.retries, rate);
  assert.equal(result.deltaMicroUsd?.total, rate);
  assert.ok(result.matrix.some(row => row.leg === "build 24" && row.medianRunnerSeconds === 25));
  assert.equal(costDrivers(evidence([baseline]), PRICING_SNAPSHOT).deltaMicroUsd, null);
  assert.equal(costDrivers({ ...history, coverage: { ...history.coverage, history: { ...history.coverage.history, status: "partial" } } },
    PRICING_SNAPSHOT).deltaMicroUsd, null);
  assert.ok(result.before.firstMicroUsd !== null && result.before.retryMicroUsd !== null);
  const a = { ...result.before, firstMicroUsd: result.before.firstMicroUsd, retryMicroUsd: result.before.retryMicroUsd };
  const b = { ...result.after, runs: 3, jobs: 16, matrixJobs: 12, minutes: 30, firstMicroUsd: 400000, retryMicroUsd: rate };
  const delta = decompose(a, b)!;
  const { total, ...parts } = delta;
  assert.equal(Object.values(parts).reduce<number>((n, part) => n + (part ?? 0), 0), total);
  assert.equal(decompose(a, { ...b, unpriced: 1 }), null);
  assert.equal(decompose(a, { ...b, unmatched: 1 })?.matrixSize, null);
});

test("cost comparison includes the first second of a rolling sync but rejects earlier runs", () => {
  const second = { ...baseline, runId: "101", createdAt: stamp(90),
    jobs: matrixJobs.map(job => ({ ...job, runId: "101", jobId: "9" + job.jobId })) };
  const history = { ...evidence([baseline, second]), requestedFrom: stamp(0).replace(".000Z", ".500Z"),
    requestedTo: stamp(120).replace(".000Z", ".500Z") };
  const result = costDrivers(history, PRICING_SNAPSHOT);
  assert.equal(result.before.runs, 1);
  assert.equal(result.after.runs, 1);
  assert.equal(result.partial, false);
  assert.equal(result.deltaMicroUsd?.total, 0);

  const outside = costDrivers({ ...history, runs: [{ ...baseline, createdAt: stamp(-1) }, second] }, PRICING_SNAPSHOT);
  assert.equal(outside.before.runs, 0);
  assert.equal(outside.partial, true);
  assert.equal(outside.deltaMicroUsd, null);
});

test("cost periods withhold unsafe microdollar totals independently for first attempts and retries", () => {
  const pricing = { ...PRICING_SNAPSHOT, rows: PRICING_SNAPSHOT.rows.map(row => ({
    ...row, usdPerMinuteMicro: Number.MAX_SAFE_INTEGER,
  })) };
  const run = { ...baseline, attempt: 2, jobs: [
    job("lint", 0, 180, 1), { ...job("lint", 190, 210, 2), attempt: 2 },
  ] };
  const history = { ...evidence([run]), requestedTo: stamp(600) };
  const first = costDrivers(history, pricing).before;
  assert.equal(first.firstMicroUsd, null);
  assert.equal(first.retryMicroUsd, Number.MAX_SAFE_INTEGER);
  const retry = costDrivers({ ...history, runs: [{ ...run, jobs: [
    job("lint", 0, 20, 1), { ...job("lint", 30, 210, 2), attempt: 2 },
  ] }] }, pricing).before;
  assert.equal(retry.firstMicroUsd, Number.MAX_SAFE_INTEGER);
  assert.equal(retry.retryMicroUsd, null);
});

test("cost drivers round an exact half microdollar up when scaling matrix jobs per run", () => {
  const before = { runs: 6, jobs: 16, matrixJobs: 11, seconds: 1000, minutes: 17, retrySeconds: 0, retryMinutes: 0,
    firstMicroUsd: 102000, retryMicroUsd: 0, unpriced: 0, unmatched: 0 };
  const after = { ...before, runs: 1, jobs: 1, matrixJobs: 0, seconds: 60, minutes: 1, firstMicroUsd: 6000 };
  // 102000 * (1 + 11/6) / 16 = 18062.5, between 17000 and 6375 in the substitution sequence.
  assert.deepEqual(decompose(before, after), {
    runCount: -85000, jobsPerRun: 1063, matrixSize: -11688, roundedDuration: -375,
    runnerMix: 0, retries: 0, total: -96000,
  });
});

test("automatic matrix simulations verify each job once and keep the three projections independent", () => {
  let labelReads = 0;
  const jobs = matrixJobs.map(row => ({
    ...row,
    get labels() { labelReads++; return row.labels; },
  }));
  const history = evidence([{ ...baseline, jobs }]);
  const { matrix } = costDrivers(history, PRICING_SNAPSHOT);
  assert.equal(labelReads, jobs.length);
  assert.deepEqual(matrix.map(row => row.leg), ["build 24", "build 23", "build 22"]);
  for (const row of matrix) {
    const single = simulateJobs(history, path, [{ job: "build", leg: row.leg, reducePercent: 100 }]);
    assert.equal(single.scenarios.length, 1);
    const scenario = single.scenarios[0]!;
    assert.equal(row.scope, scenario.scope);
    assert.equal(row.samples, scenario.samples);
    assert.equal(row.medianRunnerSeconds, scenario.runnerReductionSeconds);
    assert.equal(row.medianCompletionSeconds, scenario.completionReductionSeconds);
  }
});
