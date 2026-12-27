import { executeCli } from "../../src/cli/index.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { prioritize } from "../../src/core/analysis/priorities.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { latestEvaluations } from "../../src/core/review/findings.ts";
import { portfolioQuality, qualityCandidates, type QualityCandidate } from "../../src/core/review/portfolio-quality.ts";
import { RULE_METADATA } from "../../src/core/rules/registry.ts";
import { reviewRuleQuality } from "../../src/core/review/quality.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { ReviewService } from "../../src/dsh/host/review.ts";
import { engineSettingsOf, defaultPluginSettings } from "../../src/core/config/plugin-settings.ts";
import { test } from "node:test";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { findingFingerprint } from "../../src/core/analysis/fingerprint.ts";
import { claimsFromTokens, evaluatePatchEligibility } from "../../src/core/patch/eligibility.ts";
import { targetReasons } from "../../src/core/patch/target.ts";
import { cd005Recommendations } from "../../src/core/rules/cd005.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { evaluateRules } from "../../src/core/rules/index.ts";
import { computeReportMetrics } from "../../src/core/savings/report-metrics.ts";
import { knownString } from "../../src/core/savings/metrics.ts";
import { parseWorkflow } from "../../src/core/workflow/index.ts";
import type { HistoryBundle, HistoryJob, HistoryPull, HistoryRun, ProtectionSnapshot } from "../../src/core/history/model.ts";
import type { WorkflowDefinition } from "../../src/core/workflow/model.ts";
import type { RuleContext } from "../../src/core/rules/types.ts";

const NOW = "2026-10-20T00:00:00.000Z";

const PR_ONLY = [
  "name: pr",
  "on:",
  "  pull_request:",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo hi",
].join("\n");


const TIMEOUT_WORKFLOW = (minutes: number | string): string =>
  [
    "name: pr",
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: " + String(minutes),
    "    steps:",
    "      - run: echo hi",
    "",
  ].join("\n");

const UPLOAD_WORKFLOW = (extra: readonly string[]): string =>
  [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/upload-artifact@v4",
    ...extra,
    "",
  ].join("\n");

const PR_AND_PUSH = [
  "on: [push, pull_request]",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo hi",
].join("\n");

function definition(text: string, path = ".github/workflows/pr.yml"): WorkflowDefinition {
  return parseWorkflow(path, text);
}

function job(id: string, runId: string, startIso: string, durationMillis: number, conclusion: string | null = "success"): HistoryJob {
  const start = Date.parse(startIso);
  return {
    jobId: id,
    runId,
    attempt: 1,
    name: "test",
    workflowPath: ".github/workflows/pr.yml",
    conclusion,
    startedAt: startIso,
    completedAt: new Date(start + durationMillis).toISOString(),
    durationMillis,
    labels: ["ubuntu-latest"],
    runnerName: "GitHub Actions 1",
    sku: "actions_linux",
  };
}

function run(id: string, options: {
  sha?: string;
  createdAt?: string;
  event?: string;
  pullRequestNumbers?: number[];
  jobs?: HistoryJob[];
  definition?: WorkflowDefinition | null;
  path?: string;
} = {}): HistoryRun {
  return {
    runId: id,
    workflowPath: options.path ?? ".github/workflows/pr.yml",
    workflowName: "pr",
    headSha: options.sha ?? "a".repeat(40),
    headBranch: "feature",
    event: options.event ?? "pull_request",
    createdAt: options.createdAt ?? "2026-10-19T00:00:00.000Z",
    attempt: 1,
    conclusion: "success",
    pullRequestNumbers: options.pullRequestNumbers ?? [7],
    pullDiffs: (options.pullRequestNumbers ?? [7]).map((number) => ({ number, baseSha: "b".repeat(40), headSha: options.sha ?? "a".repeat(40), files: ["README.md"] })),
    jobs: options.jobs ?? [],
    definition: options.definition === undefined ? definition(PR_ONLY) : options.definition,
    definitionResolution: "resolved",
  };
}

function bundle(
  runs: HistoryRun[],
  pulls = new Map(),
  protection: Partial<ProtectionSnapshot> = {},
): HistoryBundle {
  const coverage = buildCoverage({ apiVersion: "2022-11-28", ghVersion: "2.0.0", requestedFrom: "2026-10-13T00:00:00.000Z", requestedTo: NOW }, {});
  return {
    repositoryId: "git:" + "b".repeat(32),
    repositoryFullName: "owner/repo",
    defaultBranch: "main",
    requestedFrom: "2026-10-13T00:00:00.000Z",
    requestedTo: NOW,
    runs,
    pulls,
    workflows: [],
    artifacts: [],
    retention: null,
    protection: { defaultBranch: "main", ruleCount: 0, classicProtection: true, fetchedAt: NOW, ...protection },
    coverage,
    missingScopes: [],
  };
}

function pull(baseBranch: string, number = 7): Map<number, HistoryPull> {
  return new Map([[number, { number, baseBranch, headBranch: "feature", files: [] }]]);
}

function context(history: HistoryBundle, rules: RuleContext["config"] = DEFAULT_CONFIG): RuleContext {
  const workflows = [...new Set(history.runs.map((entry) => entry.definition).filter((entry): entry is WorkflowDefinition => entry !== null))];
  return {
    identity: { bindingId: "b_test", repositoryId: history.repositoryId, repositoryFullName: history.repositoryFullName, rootIdentityHash: "sha256:" + "c".repeat(64) },
    coverage: buildCoverage({ apiVersion: "2022-11-28", ghVersion: "2.0.0", requestedFrom: history.requestedFrom, requestedTo: history.requestedTo }, {}),
    workflows,
    generatedAt: NOW,
    mode: "history",
    config: rules,
    history,
  };
}

function rule(report: ReturnType<typeof evaluateRules>, id: string) {
  const found = report.find((entry) => entry.results[0]?.ruleId === id);
  assert.ok(found, "missing rule result " + id);
  return found;
}

test("CD001 finds a superseded pull request run and records a removal", () => {
  const first = run("100", {
    sha: "1".repeat(40),
    createdAt: "2026-10-19T00:00:00.000Z",
    jobs: [job("j1", "100", "2026-10-19T00:00:10.000Z", 600000)],
  });
  const second = run("101", {
    sha: "2".repeat(40),
    createdAt: "2026-10-19T00:02:00.000Z",
    jobs: [job("j2", "101", "2026-10-19T00:02:10.000Z", 300000)],
  });
  const evaluation = rule(
    evaluateRules(context(bundle([first, second], pull("main"), { classicProtection: false }))),
    "CD001",
  );
  assert.equal(evaluation.results[0]?.outcome, "finding");
  assert.equal(evaluation.findings.length, 1);
  const finding = evaluation.findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "eligible");
  assert.match(finding.renderedText, /0 s lag/);
  assert.equal(evaluation.removals.length, 1);
  assert.equal(evaluation.removals[0]?.jobId, "j1");
  assert.ok((evaluation.removals[0]?.endMillis ?? 0) > 0);
});

for (const firstDuration of [60_000, 600_000]) {
  test("CD001 excludes later rerun attempts from cancellation savings: first duration " + firstDuration, (t) => {
    const first = { ...run("400", {
      createdAt: "2026-10-19T00:00:00.000Z",
      jobs: [job("original", "400", "2026-10-19T00:00:00.000Z", firstDuration),
        { ...job("rerun", "400", "2026-10-19T12:00:00.000Z", 300_000), attempt: 2 }],
    }), attempt: 2 };
    const second = run("401", { sha: "b".repeat(40), createdAt: "2026-10-19T00:02:00.000Z" });
    const evaluation = rule(evaluateRules(context(bundle([first, second], pull("main"), { classicProtection: false }))), "CD001");
    const expectedRemoval = Math.max(0, firstDuration / 1000 - 120);
    const metrics = computeReportMetrics(first.jobs.map((j) => ({ jobId: j.jobId, durationMillis: j.durationMillis!,
      sku: knownString("actions_linux", "fixture"), removals: evaluation.removals.filter(r => r.jobId === j.jobId),
    })), { unavailableReason: "fixture" }).metrics;
    t.diagnostic("observed seconds: " + metrics.observedRunnerSeconds.value + "; candidate removable: " + metrics.candidateRemovableSeconds.value);
    assert.equal(metrics.candidateRemovableSeconds.value, expectedRemoval);
    assert.equal(metrics.observedRunnerSeconds.value, firstDuration / 1000 + 300, "reruns still count as observed work");
    assert.equal(evaluation.findings.length, expectedRemoval === 0 ? 0 : 1);
    assert.ok(evaluation.removals.every(r => r.jobId === "original"));
  });
}

for (const rerunStart of ["00:01:00", "00:02:00", "00:02:10"]) {
  test("CD001 counts a rerun only when it predates the replacement event: " + rerunStart, () => {
    const first = { ...run("410", {
      createdAt: "2026-10-19T00:00:00.000Z",
      jobs: [job("original", "410", "2026-10-19T00:00:00.000Z", 60_000),
        { ...job("rerun-active", "410", "2026-10-19T" + rerunStart + ".000Z", 300_000), attempt: 2 },
        { ...job("rerun-queued", "410", "2026-10-19T00:03:00.000Z", 120_000), attempt: 2 }],
    }), attempt: 2 };
    const second = run("411", { sha: "b".repeat(40), createdAt: "2026-10-19T00:02:00.000Z" });
    const evaluation = rule(evaluateRules(context(bundle([first, second], pull("main"), { classicProtection: false }))), "CD001");
    if (rerunStart === "00:01:00") {
      assert.deepEqual(evaluation.removals.map(r => r.jobId), ["rerun-active", "rerun-queued"]);
      assert.equal(evaluation.findings[0]?.standaloneRunnerSeconds.value, 360);
      assert.match(evaluation.findings[0]!.renderedText, /330\.0 runner seconds at a 30 s lag/);
    } else {
      // A 30-second lag is not permission to include a new attempt that only
      // started after the event, even if it started before that lag elapsed.
      assert.deepEqual(evaluation.removals, []);
      assert.deepEqual(evaluation.findings, []);
    }
  });
}

test("CD001 keeps the candidate but drops savings when coverage degrades", () => {
  const first = run("300", {
    sha: "1".repeat(40),
    createdAt: "2026-10-19T00:00:00.000Z",
    jobs: [job("j300", "300", "2026-10-19T00:00:10.000Z", 600000)],
  });
  const second = run("301", {
    sha: "2".repeat(40),
    createdAt: "2026-10-19T00:02:00.000Z",
    jobs: [job("j301", "301", "2026-10-19T00:02:10.000Z", 300000)],
  });
  const ctx = context(bundle([first, second], pull("main"), { classicProtection: false }));
  (ctx.coverage.history as { status: string }).status = "partial";
  const evaluation = rule(evaluateRules(ctx), "CD001");
  assert.equal(evaluation.results[0]?.outcome, "finding");
  const finding = evaluation.findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "review-only");
  assert.ok(finding.blockers.includes("COVERAGE_DEGRADE"));
  assert.equal(finding.standaloneRunnerSeconds.status, "unknown");
  assert.equal(finding.standaloneRunnerSeconds.reason, "COVERAGE_DEGRADE");
  assert.match(finding.renderedText, /Coverage is degraded/);
  assert.doesNotMatch(finding.renderedText, /0 s lag/);
  assert.equal(evaluation.removals.length, 0);
});
function supersededRuns(parsed: WorkflowDefinition, prefix: string): HistoryRun[] {
  return [
    run(prefix + "0", { sha: "5".repeat(40), createdAt: "2026-10-19T00:00:00.000Z", definition: parsed, jobs: [job(prefix + "--job", prefix + "0", "2026-10-19T00:00:10.000Z", 600000)] }),
    run(prefix + "1", { sha: "6".repeat(40), createdAt: "2026-10-19T00:02:00.000Z", definition: parsed }),
  ];
}

test("CD001 blocks a pull request that targets a branch other than the protected default", () => {
  const parsed = definition(PR_ONLY);
  const history = bundle(supersededRuns(parsed, "210"), pull("release"), { classicProtection: false });
  const evaluation = rule(evaluateRules(context(history)), "CD001");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("PULL_REQUEST_BASE_BRANCH_NOT_DEFAULT"));
});

test("CD001 blocks classic branch protection even without required checks", () => {
  const parsed = definition(PR_ONLY);
  const history = bundle(supersededRuns(parsed, "220"), pull("main"), { classicProtection: true, ruleCount: 0 });
  const evaluation = rule(evaluateRules(context(history)), "CD001");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("CLASSIC_BRANCH_PROTECTION_UNKNOWN"));
});

test("CD001 blocks a run whose pull request base branch was not synced", () => {
  const parsed = definition(PR_ONLY);
  const history = bundle(supersededRuns(parsed, "230"), new Map(), { classicProtection: false });
  const evaluation = rule(evaluateRules(context(history)), "CD001");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("PULL_REQUEST_BASE_BRANCH_UNKNOWN"));
});

test("CD001 keeps a mixed pull_request_target workflow unplannable", () => {
  const parsed = definition([
    "name: pr",
    "on:",
    "  pull_request:",
    "  pull_request_target:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo hi",
  ].join("\n"));
  const history = bundle(supersededRuns(parsed, "240"), pull("main"), { classicProtection: false });
  const ctx = context(history);
  const evaluation = rule(evaluateRules(ctx), "CD001");
  const subject = evaluation.findings[0];
  assert.ok(subject);
  assert.equal(subject.patchability, "review-only");
  assert.ok(subject.blockers.includes("WORKFLOW_TRIGGERS_NOT_PR_ONLY"));
  const eligibility = evaluatePatchEligibility({
    rule: "CD001",
    finding: subject,
    coverage: ctx.coverage,
    claims: claimsFromTokens(["ci-only", "replace-safe"]),
    history,
    currentDefinitionParsed: true,
    editedJobEvidenceComplete: true,
    now: new Date(NOW),
  });
  assert.equal(eligibility.allowed, false);
  assert.ok(eligibility.reasons.includes("WORKFLOW_TRIGGERS_NOT_PR_ONLY"));
});

test("CD001 keeps an existing concurrency policy review-only", () => {
  const text = [
    "on:",
    "  pull_request:",
    "concurrency:",
    "  group: ci-${{ github.ref }}",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo hi",
  ].join("\n");
  const parsed = definition(text);
  const first = run("200", { sha: "3".repeat(40), createdAt: "2026-10-19T00:00:00.000Z", definition: parsed, jobs: [job("j3", "200", "2026-10-19T00:00:10.000Z", 600000)] });
  const second = run("201", { sha: "4".repeat(40), createdAt: "2026-10-19T00:02:00.000Z", definition: parsed });
  const evaluation = rule(evaluateRules(context(bundle([first, second]))), "CD001");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("EXISTING_CONCURRENCY_POLICY"));
});

test("CD002 reports a duplicate trigger as a candidate", () => {
  const parsed = definition(PR_AND_PUSH);
  const history = bundle([run("300", { definition: parsed })]);
  const evaluation = rule(evaluateRules(context(history)), "CD002");
  assert.equal(evaluation.results[0]?.outcome, "candidate");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("TRIGGER_REMOVAL_NOT_SUPPORTED"));
});

test("CD003 attributes heavy jobs on documentation-only pull requests", () => {
  const pulls = new Map([[7, { number: 7, baseBranch: "main", headBranch: "feature", files: ["README.md", "docs/notes/design.md"] }]]);
  const history = bundle([run("400", { jobs: [job("j4", "400", "2026-10-19T00:00:00.000Z", 120000)] })], pulls);
  const report = evaluateRules(context(history), ["CD003"]);
  const evaluation = rule(report, "CD003");
  assert.equal(evaluation.results[0]?.outcome, "candidate");
  assert.equal(evaluation.findings.length, 1);
  assert.ok(evaluation.findings[0]?.blockers.includes("PATH_FILTER_NOT_GENERATED"));
});

test("CD003 ignores pull requests that touch product code", () => {
  const pulls = new Map([[7, { number: 7, baseBranch: "main", headBranch: "feature", files: ["README.md", "src/index.ts"] }]]);
  const productRun = run("401", { jobs: [job("j5", "401", "2026-10-19T00:00:00.000Z", 120000)] });
  const history = bundle([{ ...productRun, pullDiffs: [{ number: 7, baseSha: "b".repeat(40), headSha: productRun.headSha, files: ["src/index.ts"] }] }], pulls);
  const evaluation = rule(evaluateRules(context(history), ["CD003"]), "CD003");
  assert.equal(evaluation.results[0]?.outcome, "no_finding");
});

/** Each Actions attempt emits a matrix leg at most once. */
function timeoutRuns(id: string, jobs: readonly HistoryJob[], workflow?: WorkflowDefinition): HistoryRun[] {
  const byRun: HistoryJob[][] = [];
  const occurrences = new Map<string, number>();
  for (const job of jobs) {
    const index = occurrences.get(job.name) ?? 0;
    occurrences.set(job.name, index + 1);
    (byRun[index] ??= []).push({ ...job, runId: id + "-" + index });
  }
  return byRun.map((jobs, index) => {
    const sample = run(id + "-" + index, { jobs, definition: workflow });
    const baseSha = "b".repeat(40);
    return { ...sample, definitionEvidence: { kind: "identical-pr-parents", refs: [baseSha, sample.headSha],
      pull: { number: 7, baseSha, headSha: sample.headSha, baseBranch: "main" } } };
  });
}

test("CD005 computes a p95 timeout cohort from 20 successful samples", () => {
  const jobs: HistoryJob[] = [];
  for (let index = 0; index < 20; index += 1) {
    jobs.push(job("t" + index, "500", "2026-10-19T00:00:00.000Z", (10 + index) * 1000));
  }
  const history = bundle(timeoutRuns("500", jobs));
  const evaluation = rule(evaluateRules(context(history), ["CD005"]), "CD005");
  assert.equal(evaluation.results[0]?.outcome, "candidate");
  const finding = evaluation.findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "eligible");
  assert.ok(finding.blockers.length === 0);
  assert.match(finding.title, /p95 is 28\.0 s/);
  assert.match(finding.renderedText, /timeout of 6 minutes/);
  const legacy = { ...history, runs: history.runs.map((run) => ({ ...run, definitionEvidence: undefined })) };
  const review = rule(evaluateRules(context(legacy), ["CD005"]), "CD005").findings[0];
  assert.equal(review?.patchability, "review-only");
  assert.ok(review?.blockers.includes("TIMEOUT_JOB_EVIDENCE_INCOMPLETE"));
});

test("CD005 excludes reusable-workflow callers from findings and stored-finding evidence", () => {
  const regular = bundle(timeoutRuns("regular", twentyJobs("regular")));
  const previousFinding = rule(evaluateRules(context(regular), ["CD005"]), "CD005").findings[0];
  assert.ok(previousFinding);
  for (const uses of ["./.github/workflows/tests.yml", "owner/shared/.github/workflows/tests.yml@v1"]) {
    const text = "on: pull_request\njobs:\n  test:\n    uses: " + uses + "\n";
    const parsed = definition(text);
    assert.equal(parsed.parseError, null);
    assert.equal(parsed.jobs[0]?.reusableWorkflow, uses);
    const history = bundle(Array.from({ length: 20 }, (_, index) => {
      const id = String(700 + index);
      return run(id, { definition: parsed, jobs: [job("j" + id, id, NOW, 30_000)] });
    }));
    const staleFinding = { ...previousFinding, workflowHash: parsed.sha256 };
    const reasons = targetReasons({ finding: staleFinding, history, workflowText: text, workflow: parsed,
      request: { rule: "CD005", jobKey: "test", stepIndex: null, minutes: 6, retentionDays: 7 } });
    assert.ok(reasons.includes("EVIDENCE_NOT_FOUND"), "old findings must not authorize caller timeouts");
    assert.deepEqual(cd005Recommendations(history, parsed.path, parsed.sha256, "test"), []);
    assert.equal(rule(evaluateRules(context(history), ["CD005"]), "CD005").findings.length, 0);
  }
});

test("CD005 keeps a small cohort review-only", () => {
  const jobs: HistoryJob[] = [];
  for (let index = 0; index < 6; index += 1) {
    jobs.push(job("s" + index, "501", "2026-10-19T00:00:00.000Z", (10 + index) * 1000));
  }
  const evaluation = rule(evaluateRules(context(bundle(timeoutRuns("501", jobs))), ["CD005"]), "CD005");
  assert.equal(evaluation.findings[0]?.patchability, "review-only");
  assert.ok(evaluation.findings[0]?.blockers.includes("COHORT_BELOW_20"));
});

function twentyJobs(runId: string): HistoryJob[] {
  const jobs: HistoryJob[] = [];
  for (let index = 0; index < 20; index += 1) {
    jobs.push(job("t" + index, runId, "2026-10-19T00:00:00.000Z", (10 + index) * 1000));
  }
  return jobs;
}

const MATRIX_WORKFLOW = [
  "name: pr",
  "on:",
  "  pull_request:",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-latest, windows-2022]",
  "    steps:",
  "      - run: echo hi",
  "",
].join("\n");

/** Twenty fast Linux legs and twenty slow Windows legs of the same job. */
function matrixJobs(runId: string): HistoryJob[] {
  const jobs: HistoryJob[] = [];
  for (let index = 0; index < 20; index += 1) {
    jobs.push({ ...job("f" + index, runId, "2026-10-19T00:00:00.000Z", (10 + index) * 1000), name: "test (ubuntu-latest)" });
    jobs.push({ ...job("w" + index, runId, "2026-10-19T00:00:00.000Z", (600 + index) * 1000), name: "test (windows-2022)", labels: ["windows-2022"] });
  }
  return jobs;
}

test("CD005 cannot plan a job-wide timeout when a declared matrix leg has no successful samples", () => {
  const parsed = definition(MATRIX_WORKFLOW);
  for (const failedLegPresent of [false, true]) {
    const runId = "missing-leg-" + failedLegPresent;
    const jobs = matrixJobs(runId).filter((entry) => entry.name === "test (ubuntu-latest)");
    if (failedLegPresent) jobs.push({
      ...job("slow-failed", runId, "2026-10-19T00:00:00.000Z", 1_800_000, "failure"),
      name: "test (windows-2022)", labels: ["windows-2022"],
    });
    const history = bundle(timeoutRuns(runId, jobs, parsed));
    const finding = rule(evaluateRules(context(history), ["CD005"]), "CD005").findings[0];
    assert.ok(finding);
    assert.match(finding.renderedText, /6 minutes/);
    assert.equal(finding.patchability, "review-only", "20 fast successes cannot cover a leg with 0 successes");
    assert.ok(finding.blockers.includes("COHORT_BELOW_20"));
    assert.deepEqual(cd005Recommendations(history, parsed.path, parsed.sha256, "test"), []);
    const olderFinding = { ...finding, patchability: "eligible" as const, blockers: [] };
    const reasons = targetReasons({ finding: olderFinding, history, workflowText: MATRIX_WORKFLOW, workflow: parsed,
      request: { rule: "CD005", jobKey: "test", stepIndex: null, minutes: 6, retentionDays: 7 } });
    assert.ok(reasons.includes("EVIDENCE_NOT_FOUND"), "an older actionable finding cannot bypass the new evidence check");
  }
});

test("CD005 never pools unidentifiable dynamic matrix legs into a timeout cohort", () => {
  const text = MATRIX_WORKFLOW.replace("        os: [ubuntu-latest, windows-2022]", "        os: ${{ fromJSON(inputs.runners) }}")
    .replace("    runs-on: ubuntu-latest", "    name: Shared\n    runs-on: ubuntu-latest");
  const parsed = definition(text);
  const jobs = matrixJobs("dynamic").map((entry) => ({ ...entry, name: "Shared" }));
  const history = bundle([run("dynamic", { jobs, definition: parsed })]);
  assert.equal(rule(evaluateRules(context(history), ["CD005"]), "CD005").findings.length, 0);
  assert.deepEqual(cd005Recommendations(history, parsed.path, parsed.sha256, "test"), []);
});

test("duplicate rows and colliding names cannot qualify a timeout", () => {
  const duplicate = bundle([run("repeat", { jobs: twentyJobs("repeat") })]);
  const parsed = definition(PR_ONLY);
  assert.deepEqual(cd005Recommendations(duplicate, parsed.path, parsed.sha256, "test"), []);
  assert.equal(rule(evaluateRules(context(duplicate), ["CD005"]), "CD005").findings.length, 0);
  const fakeAttempts = twentyJobs("same-job").map((row, index) => ({ ...row, jobId: "same-id", attempt: index + 1 }));
  assert.deepEqual(cd005Recommendations(bundle([run("same-job", { jobs: fakeAttempts })]), parsed.path, parsed.sha256, "test"), []);

  const collision = definition(PR_ONLY + "\n  other:\n    name: test\n    runs-on: ubuntu-latest\n");
  const collidingRows = bundle(timeoutRuns("collision", twentyJobs("collision"), collision));
  assert.equal(rule(evaluateRules(context(collidingRows), ["CD005"]), "CD005").findings.length, 0);
  assert.deepEqual(cd005Recommendations(collidingRows, collision.path, collision.sha256, "test"), []);
});

test("CD005 attributes an exact called job to its own workflow for review only", () => {
  const child = definition("on: workflow_call\njobs:\n  test:\n    runs-on: ubuntu-latest\n", ".github/workflows/child.yml");
  const root = { ...definition("on: push\njobs:\n  verify:\n    uses: ./.github/workflows/child.yml\n"), calledWorkflows: [child] };
  const rows = twentyJobs("local-call").map((row) => ({ ...row, name: "verify / test" }));
  const history = bundle(timeoutRuns("local-call", rows, root));
  const evaluation = rule(evaluateRules({ ...context(history), workflows: [root, child] }, ["CD005"]), "CD005");
  const [finding] = evaluation.findings;
  assert.equal(finding?.workflowPath, child.path);
  assert.equal(finding?.patchability, "review-only");
  assert.ok(finding?.blockers.includes("CALLED_WORKFLOW_TIMEOUT_REVIEW_ONLY"));
  assert.ok(finding?.evidenceRefs.includes("workflow:" + root.path + "#jobs.verify"));
  assert.deepEqual(cd005Recommendations(history, child.path, child.sha256, "test"), []);
  assert.deepEqual(cd005Recommendations(history, root.path, root.sha256, "verify"), []);
});

test("CD005 keeps an equal or smaller literal timeout", () => {
  for (const minutes of [5, 6]) {
    const parsed = definition(TIMEOUT_WORKFLOW(minutes));
    const history = bundle(timeoutRuns("510", twentyJobs("510"), parsed));
    const evaluation = rule(evaluateRules(context(history), ["CD005"]), "CD005");
    assert.equal(evaluation.results[0]?.outcome, "no_finding", "timeout-minutes: " + minutes);
  }
});

test("CD005 proposes reducing a larger literal timeout", () => {
  const parsed = definition(TIMEOUT_WORKFLOW(30));
  const history = bundle(timeoutRuns("511", twentyJobs("511"), parsed));
  const finding = rule(evaluateRules(context(history), ["CD005"]), "CD005").findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "review-only");
  assert.match(finding.title, /caps at 30 minutes; p95 is 28\.0 s/);
  assert.doesNotMatch(finding.title, /no timeout/);
  assert.match(finding.renderedText, /reduced to 6 minutes/);
  assert.equal(finding.message, undefined);
});

test("CD005 reports an expression timeout without proposing a literal", () => {
  const parsed = definition(TIMEOUT_WORKFLOW("$" + "{{ inputs.timeout }}"));
  const history = bundle(timeoutRuns("512", twentyJobs("512"), parsed));
  const finding = rule(evaluateRules(context(history), ["CD005"]), "CD005").findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "review-only");
  assert.match(finding.title, /expression timeout/);
  assert.ok(finding.blockers.includes("EXPRESSION_TIMEOUT_REPORT_ONLY"));
});

test("CD005 ignores a cohort whose definition hash is not the scanned file", () => {
  const sampled = definition(PR_ONLY);
  const history = bundle(timeoutRuns("513", twentyJobs("513"), sampled));
  const edited = definition(TIMEOUT_WORKFLOW(30));
  const evaluation = rule(evaluateRules({ ...context(history), workflows: [edited] }, ["CD005"]), "CD005");
  assert.equal(evaluation.findings.length, 0);
  assert.equal(evaluation.results[0]?.outcome, "no_finding");
});

test("CD005 aggregates matrix legs into one job-wide recommendation", () => {
  const parsed = definition(MATRIX_WORKFLOW);
  const history = bundle(timeoutRuns("520", matrixJobs("520"), parsed));
  const evaluation = rule(evaluateRules(context(history), ["CD005"]), "CD005");
  assert.equal(evaluation.findings.length, 1);
  const finding = evaluation.findings[0];
  assert.ok(finding);
  assert.equal(finding.patchability, "eligible");
  assert.match(finding.title, /p95 is 618\.0 s/);
  assert.match(finding.renderedText, /across 2 matrix\/runner cohorts with a slowest-cohort nearest-rank p95 of 618\.0 s/);
  const matrixIdentity = [JSON.stringify({ os: "ubuntu-latest" }), JSON.stringify({ os: "windows-2022" })];
  assert.equal(finding.fingerprint, findingFingerprint({
    ruleId: "CD005",
    ruleVersion: finding.ruleVersion,
    workflowPath: ".github/workflows/pr.yml",
    workflowHash: parsed.sha256,
    identity: {
      workflowPath: ".github/workflows/pr.yml",
      workflowHash: parsed.sha256,
      jobKey: "test",
      runnerKey: "ubuntu-latest+windows-2022",
      event: "pull_request",
      sampleCount: 40,
      matrix: matrixIdentity,
    },
  }));
  const evidence = cd005Recommendations(history, ".github/workflows/pr.yml", parsed.sha256, "test");
  assert.deepEqual(evidence.map((entry) => entry.recommendedMinutes), [21]);
  assert.equal(evidence[0]?.sampleCount, 40);
  const request = { rule: "CD005" as const, jobKey: "test", stepIndex: null, retentionDays: 7 };
  const input = { finding, history, workflowText: MATRIX_WORKFLOW, workflow: parsed };
  assert.deepEqual(targetReasons({ ...input, request: { ...request, minutes: 21 } }), []);
  assert.ok(targetReasons({ ...input, request: { ...request, minutes: 6 } }).includes("MINUTES_NOT_FROM_EVIDENCE"));
});

test("CD008 treats retention-days: 0 as the repository default", () => {
  const parsed = definition(UPLOAD_WORKFLOW(["        with:", "          retention-days: 0"]));
  const evaluation = rule(evaluateRules(context(bundle([run("600", { definition: parsed })])), ["CD008"]), "CD008");
  const finding = evaluation.findings[0];
  assert.ok(finding);
  assert.match(finding.title, /repository default/);
  assert.match(finding.renderedText, /repository default \(retention-days: 0\)/);
  assert.equal(finding.patchability, "review-only");
});

test("CD008 keeps a 7-day literal and reports a larger one", () => {
  const seven = definition(UPLOAD_WORKFLOW(["        with:", "          retention-days: 7"]));
  const kept = rule(evaluateRules(context(bundle([run("601", { definition: seven })])), ["CD008"]), "CD008");
  assert.equal(kept.findings.length, 0);
  const thirty = definition(UPLOAD_WORKFLOW(["        with:", "          retention-days: 30"]));
  const reported = rule(evaluateRules(context(bundle([run("602", { definition: thirty })])), ["CD008"]), "CD008");
  assert.equal(reported.findings.length, 1);
  assert.match(reported.findings[0]?.title ?? "", /30 days/);
});

test("CD003 records a run once even when it repeats the same pull request number", () => {
  const pulls = new Map([[7, { number: 7, baseBranch: "main", headBranch: "feature", files: ["README.md"] }]]);
  const history = bundle([run("710", { pullRequestNumbers: [7, 7], jobs: [job("j710", "710", "2026-10-19T00:00:00.000Z", 120000)] })], pulls);
  const evaluation = rule(evaluateRules(context(history), ["CD003"]), "CD003");
  assert.equal(evaluation.findings.length, 1);
});

test("CD003 emits findings in pull request map order, not run order", () => {
  const docsPull = (number: number) => ({ number, baseBranch: "main", headBranch: "feature", files: ["README.md"] });
  const pulls = new Map([[8, docsPull(8)], [7, docsPull(7)]]);
  const history = bundle([
    run("720", { pullRequestNumbers: [7], jobs: [job("j720", "720", "2026-10-19T00:00:00.000Z", 120000)] }),
    run("721", { pullRequestNumbers: [8], jobs: [job("j721", "721", "2026-10-19T00:00:00.000Z", 120000)] }),
  ], pulls);
  const evaluation = rule(evaluateRules(context(history), ["CD003"]), "CD003");
  assert.deepEqual(evaluation.findings.map((entry) => entry.title), [
    "Documentation-only pull request #8 ran heavy checks",
    "Documentation-only pull request #7 ran heavy checks",
  ]);
});

test("CD001 skips a same-head rerun and uses the next different head", () => {
  const first = run("330", { sha: "7".repeat(40), createdAt: "2026-10-19T00:00:00.000Z", jobs: [job("j330", "330", "2026-10-19T00:00:10.000Z", 600000)] });
  const rerun = run("331", { sha: "7".repeat(40), createdAt: "2026-10-19T00:01:00.000Z" });
  const third = run("332", { sha: "8".repeat(40), createdAt: "2026-10-19T00:02:00.000Z" });
  const evaluation = rule(evaluateRules(context(bundle([first, rerun, third], pull("main"), { classicProtection: false }))), "CD001");
  assert.equal(evaluation.findings.length, 1);
  assert.ok(evaluation.findings[0]?.evidenceRefs.includes("run:332"));
  assert.ok(!evaluation.findings[0]?.evidenceRefs.includes("run:331"));
});

test("CD001 treats an equal createdAt tie as no replacement", () => {
  const first = run("340", { sha: "9".repeat(40), createdAt: "2026-10-19T00:00:00.000Z", jobs: [job("j340", "340", "2026-10-19T00:00:10.000Z", 600000)] });
  const tie = run("341", { sha: "a".repeat(40), createdAt: "2026-10-19T00:00:00.000Z" });
  const evaluation = rule(evaluateRules(context(bundle([first, tie], pull("main"), { classicProtection: false }))), "CD001");
  assert.equal(evaluation.results[0]?.outcome, "no_finding");
});

test("CD005 keeps definition hashes and job keys in separate cohorts", () => {
  const testDefinition = definition(PR_ONLY);
  const lintDefinition = definition([
    "name: pr",
    "on:",
    "  pull_request:",
    "jobs:",
    "  lint:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo hi",
    "",
  ].join("\n"));
  const testJobs: HistoryJob[] = [];
  const lintJobs: HistoryJob[] = [];
  for (let index = 0; index < 20; index += 1) {
    testJobs.push(job("a" + index, "610", "2026-10-19T00:00:00.000Z", (10 + index) * 1000));
    lintJobs.push({ ...job("b" + index, "611", "2026-10-19T00:00:00.000Z", (100 + index) * 1000), name: "lint" });
  }
  const history = bundle([
    ...timeoutRuns("610", testJobs, testDefinition),
    ...timeoutRuns("611", lintJobs, lintDefinition),
  ]);
  const evaluation = rule(evaluateRules(context(history), ["CD005"]), "CD005");
  assert.equal(evaluation.findings.length, 2);
  assert.match(evaluation.findings[0]?.title ?? "", /^Job test /);
  assert.match(evaluation.findings[1]?.title ?? "", /^Job lint /);
  assert.equal(cd005Recommendations(history, ".github/workflows/pr.yml", testDefinition.sha256, "test").length, 1);
  assert.equal(cd005Recommendations(history, ".github/workflows/pr.yml", lintDefinition.sha256, "lint").length, 1);
  assert.equal(cd005Recommendations(history, ".github/workflows/pr.yml", testDefinition.sha256, "lint").length, 0);
});



test("CD003 ignores a current documentation-only PR when the run diff is absent or for another head", () => {
  const r = run("900", { jobs: [job("j900", "900", "2026-10-19T00:00:00Z", 120000)] });
  const pulls = new Map([[7, { number: 7, baseBranch: "main", headBranch: "feature", files: ["README.md"] }]]);
  for (const pullDiffs of [undefined, [{ number: 7, baseSha: "b".repeat(40), headSha: "c".repeat(40), files: ["README.md"] }]]) {
    assert.equal(rule(evaluateRules(context(bundle([{ ...r, pullDiffs }], pulls)), ["CD003"]), "CD003").findings.length, 0);
  }
});

test("quality review counts reachable CD003 and CD005 samples without enabling either rule or building plans", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-rule-quality-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = definition(PR_ONLY);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, workflow.path), PR_ONLY);
  const stateDir = join(root, "state");
  const binding = createLocalBinding(root, NOW, { repositoryFullName: "owner/repo" }).binding;
  const store = PatchStore.open(stateDir);
  const verified = timeoutRuns("800", Array.from({ length: 20 }, (_, index) => job("t" + index, "800", NOW, 75_000)), workflow);
  const product = run("900", { event: "pull_request", jobs: [job("product", "900", NOW, 160_000)] });
  const otherRuns = [{ ...product, pullDiffs: [{ number: 7, baseSha: "b".repeat(40), headSha: product.headSha, files: ["src/index.ts"] }] },
    { ...run("901"), pullDiffs: [] }];
  const history = { ...bundle([...verified, ...otherRuns]), repositoryId: binding.repositoryId };
  const { report } = buildHistoryReport({ binding, workflows: [workflow], history, config: DEFAULT_CONFIG, generatedAt: NOW });
  assert.ok(report.ruleResults.every(({ ruleId }) => ruleId !== "CD003" && ruleId !== "CD005"));
  store.saveHistorySnapshot(binding, history, report);
  const initial = reviewRuleQuality(store, binding, DEFAULT_CONFIG, new Map())!;
  const [docs, timeouts] = initial.rules;
  assert.ok(docs && timeouts);
  assert.equal(docs.samples.runPullPairs, 22);
  assert.equal(docs.samples.analyzableDocsRuns, 20);
  assert.equal(docs.reasons.PR_FILES_UNAVAILABLE, 1);
  assert.equal(docs.reasons.PRODUCT_FILES_PRESENT, 1);
  assert.equal(docs.candidates, 20);
  assert.equal(timeouts.samples.uniqueSamples, 21);
  assert.equal(timeouts.samples.cohortsAtLeast20, 1);
  assert.equal(timeouts.candidates, 1);
  assert.equal(timeouts.falsePositiveRate, null);
  assert.ok(initial.view.findings.every(({ patchability }) => patchability === "review-only"));
  const timeout = initial.view.findings.find(({ ruleId }) => ruleId === "CD005")!;

  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
  const host = new ReviewService(() => root, () => ({ engine, localApplyEnabled: true }));
  const call = (action: string, extra = {}) => host.execute({ action, sessionId: "session", ...extra }, "owner", new AbortController().signal);
  const ids = { id: timeout.findingId, reportId: initial.view.reportId };
  await assert.rejects(call("prepare", ids), /REPORT_CHANGED/);
  await call("evaluate", { ...ids, verdict: "false_positive", reason: "Sampled manually" });
  const judged = reviewRuleQuality(store, binding, DEFAULT_CONFIG, latestEvaluations(store.reviews.list(binding.bindingId)))!;
  const pinned = qualityCandidates({ binding, report, history }, DEFAULT_CONFIG, latestEvaluations(store.reviews.list(binding.bindingId)));
  const gates = portfolioQuality(pinned, 0, 0);
  assert.equal(gates.rules[0]?.verdicts.unreviewed, 20);
  assert.equal(gates.rules[1]?.verdicts.false_positive, 1);
  assert.equal(judged.view.reportId, initial.view.reportId);
  assert.equal(judged.rules[1]?.falsePositiveRate, 1);
  assert.equal(judged.rules[1]?.decided, 1);
  const view = await call("load", { quality: true });
  assert.ok("qualityReport" in view);
  assert.ok(view.qualityReport?.findings.every((finding) => !finding.canPrepare));
  assert.equal(view.qualityRules?.[1]?.verdicts.false_positive, 1);
  assert.equal(store.listPlans().length, 0);
});

test("CD002 measures successful repeats separately from savings and splits distinct evidence", () => {
  for (const [name, category] of [["ci", "general"], ["CodeQL", "security"], ["refresh", "refresh"], ["nightly", "time"]] as const) {
    const workflow = definition(PR_ONLY.replace("name: pr", "name: " + name).replace("pull_request:", "schedule:"));
    const runs = [3, 1, 2].map((n): HistoryRun => {
      const createdAt = "2026-10-1" + (5 + n) + "T00:00:00.000Z";
      const id = String(n);
      return { ...run(id, { definition: workflow, createdAt, event: "schedule", jobs: [job(id, id, createdAt, n * 1000)] }),
        definitionEvidence: { kind: "commit", refs: ["a".repeat(40)] } };
    });
    const evaluate = (rows: HistoryRun[]) => rule(evaluateRules(context(bundle(rows))), "CD002");
    const result = evaluate([...runs, runs[0]!]);
    assert.equal(result.findings.length, 1);
    const finding = result.findings[0]!;
    assert.deepEqual(finding.evidenceRefs, ["run:1", "run:2", "run:3"]);
    assert.equal(finding.message?.params?.category, category);
    assert.equal(finding.message?.params?.seconds, 5);
    assert.equal(finding.patchability, "review-only");
    assert.equal(finding.standaloneRunnerSeconds.value, null);
    assert.deepEqual(result.removals, []);
    for (const change of [{ attempt: 2 }, { event: "push" }, { headBranch: "other" }, { jobs: [] },
      { definition: definition(PR_ONLY) }, { conclusion: "failure" }, { createdAt: "2026-11-18T00:00:00Z" },
      { headSha: "b".repeat(40) }, { definitionResolution: "unresolved" as const }]) {
      assert.equal(evaluate([{ ...runs[0]!, ...change }, ...runs.slice(1)]).findings.length, 0);
    }
  }
});

test("portfolio gates count distinct decisions within a single rule version", () => {
  const rows = Array.from({ length: 30 }, (_, i): QualityCandidate => ({
    repositoryId: String(i % 5), repository: "owner/repo" + (i % 5), fingerprint: String(i),
    ruleId: "CD003", ruleVersion: RULE_METADATA.CD003.version, verdict: i < 3 ? "false_positive" : "valid",
  }));
  const first = rows[0]!;
  const result = portfolioQuality([...rows, first, { ...first, ruleVersion: "old" },
    { ...first, fingerprint: "x", verdict: "unreviewed" }, { ...first, fingerprint: "y", verdict: "deferred" }], 0, 0);
  const rule = result.rules[0]!;
  assert.equal(rule.recommendation, "consider-enabling");
  assert.equal(rule.decided, 30);
  assert.equal(rule.duplicates, 1);
  assert.equal(rule.differentVersion, 1);
  assert.equal(rule.largestShare, 0.2);
  assert.equal(rule.falsePositiveRate, 0.1);
  assert.equal(result.rules[1]?.recommendation, "hold");
  assert.equal(portfolioQuality(rows, 1, 0).rules[0]?.recommendation, "hold");
  assert.equal(portfolioQuality(rows.slice(1), 0, 0).rules[0]?.recommendation, "hold");
  assert.equal(portfolioQuality(rows.map(row => ({ ...row, repositoryId: "1" })), 0, 0).rules[0]?.recommendation, "hold");
  assert.equal(portfolioQuality([...rows, { ...first, fingerprint: "extra" }], 0, 0).rules[0]?.recommendation, "hold");
});

test("automatic savings exclude a deferred CD001 finding until its exact expiry", async t => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-cost-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = definition(PR_ONLY);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, workflow.path), PR_ONLY);
  const stateDir = join(root, "state");
  const binding = createLocalBinding(root, NOW, { repositoryFullName: "owner/repo" }).binding;
  const history = { ...bundle([
    run("100", { jobs: [job("1", "100", "2026-10-19T00:00:00.000Z", 600000)] }),
    run("101", { sha: "2".repeat(40), createdAt: "2026-10-19T00:02:00.000Z",
      jobs: [job("2", "101", "2026-10-19T00:02:10.000Z", 300000)] }),
  ], pull("main"), { classicProtection: false }), repositoryId: binding.repositoryId };
  const { report } = buildHistoryReport({ binding, workflows: [workflow], history, config: DEFAULT_CONFIG,
    generatedAt: NOW, enabledRules: ["CD001"] });
  assert.equal(report.findings.length, 1);
  const id = report.findings[0]!.findingId;
  const rate = report.pricingSnapshot.rows.find(row => row.sku === "actions_linux")!.usdPerMinuteMicro;
  assert.ok(PatchStore.open(stateDir).saveHistorySnapshot(binding, history, report));
  async function cli(args: string[], at: string) {
    let stdout = "", stderr = "";
    const status = await executeCli([...args, "--state-dir", stateDir, "--json"], {
      cwd: root, clock: { now: () => new Date(at) },
      stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } },
    });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  }
  const simulate = async (at: string) => (await cli(["simulate", "--auto"], at)).combined;
  const initial = await simulate(NOW);
  assert.equal(initial.candidates.length, 1);
  assert.equal(initial.candidates[0].findingId, id);
  assert.equal(initial.seconds, 480);
  assert.equal(initial.roundedMinutes, 8);
  assert.equal(initial.listMicroUsd, 8 * rate);
  await cli(["review", "record", "--report", report.reportId, "--finding", id, "--verdict", "deferred",
    "--reason", "Wait for the next deployment", "--suppress-days", "1"], NOW);
  const hidden = await simulate("2026-10-20T23:59:59.999Z");
  assert.deepEqual(hidden.candidates, []);
  assert.equal(hidden.seconds, 0);
  assert.equal(hidden.roundedMinutes, 0);
  assert.equal(hidden.listMicroUsd, null);
  assert.deepEqual(await simulate("2026-10-21T00:00:00.000Z"), initial);
});

test("CD005 review counts every distinct recorded run in a timeout cohort", () => {
  const jobs = Array.from({ length: 6 }, (_, index) =>
    job("s" + index, "501", "2026-10-19T00:00:00.000Z", (10 + index) * 1000));
  const ctx = context(bundle(timeoutRuns("501", jobs)));
  const evaluation = rule(evaluateRules(ctx, ["CD005"]), "CD005");
  assert.equal(evaluation.findings.length, 1);
  const [row] = prioritize({ coverage: ctx.coverage, findings: [...evaluation.findings] });
  assert.equal(row?.priority.runs, 6);
});
