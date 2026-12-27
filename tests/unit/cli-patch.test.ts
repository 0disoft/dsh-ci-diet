import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import type { HistoryBundle, HistoryRun } from "../../src/core/history/model.ts";
import { isolatedEnv } from "../helpers/test-env.ts";
import { runCli as cli } from "../helpers/cli.ts";

const NOW = "2026-10-20T00:00:00.000Z";
const CLI = join(import.meta.dirname, "..", "..", "src", "cli", "index.ts");

const WORKFLOW = [
  "name: pr",
  "on:",
  "  pull_request:",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo hi",
  "",
].join("\n");

function makeRepo(workflow = WORKFLOW): { root: string; file: string } {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-cli-patch-"));
  const dir = join(root, ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "pr.yml");
  writeFileSync(file, workflow, "utf8");
  return { root, file };
}

function seed(root: string, stateDir: string, workflowText = WORKFLOW, generation = false, verified = true): string {
  const binding = createLocalBinding(root, NOW, { repositoryFullName: "owner/repo" }).binding;
  const definition = parseWorkflow(".github/workflows/pr.yml", workflowText);
  const baseSha = "c".repeat(40);
  const evidence = (headSha: string) => ({ kind: "identical-pr-parents" as const, refs: [baseSha, headSha] as const,
    pull: { number: 7, baseSha, headSha, baseBranch: "main" } });
  const first = {
    runId: "100",
    workflowPath: ".github/workflows/pr.yml",
    workflowName: "pr",
    headSha: "a".repeat(40),
    headBranch: "feature",
    event: "pull_request",
    createdAt: "2026-10-19T00:00:00.000Z",
    attempt: 1,
    conclusion: "success",
    pullRequestNumbers: [7],
    jobs: [
      {
        jobId: "j1",
        runId: "100",
        attempt: 1,
        name: "test",
        workflowPath: ".github/workflows/pr.yml",
        conclusion: "success",
        startedAt: "2026-10-19T00:50:00.000Z",
        completedAt: "2026-10-19T01:10:00.000Z",
        durationMillis: 1200000,
        labels: ["ubuntu-latest"],
        runnerName: "GitHub Actions 1",
        sku: "actions_linux",
      },
    ],
    definition,
    definitionResolution: "resolved",
    ...(verified ? { definitionEvidence: evidence("a".repeat(40)) } : {}),
  } as HistoryRun;
  const second = {
    ...first,
    runId: "101",
    headSha: "b".repeat(40),
    ...(verified ? { definitionEvidence: evidence("b".repeat(40)) } : {}),
    createdAt: "2026-10-19T01:00:00.000Z",
    jobs: [{ ...first.jobs[0]!, jobId: "j2", runId: "101" }],
  } as HistoryRun;
  const coverage = buildCoverage(
    {
      apiVersion: "2022-11-28",
      ghVersion: "2.0.0",
      requestedFrom: "2026-10-13T00:00:00.000Z",
      requestedTo: NOW,
    },
    {},
  );
  const history: HistoryBundle = {
    repositoryId: binding.repositoryId,
    repositoryFullName: "owner/repo",
    defaultBranch: "main",
    requestedFrom: "2026-10-13T00:00:00.000Z",
    requestedTo: NOW,
    runs: [first, second],
    pulls: new Map([[7, { number: 7, baseBranch: "main", headBranch: "feature", files: [] }]]),
    workflows: [],
    artifacts: [],
    retention: null,
    protection: {
      defaultBranch: "main",
      ruleCount: 0,
      classicProtection: false,
      fetchedAt: new Date().toISOString(),
    },
    coverage,
    missingScopes: [],
  };
  const built = buildHistoryReport({
    binding,
    workflows: [definition],
    history,
    config: DEFAULT_CONFIG,
    generatedAt: NOW,
  });
  const store = PatchStore.open(stateDir);
  if (generation) store.saveHistorySnapshot(binding, history, built.report);
  else {
    store.saveBinding(binding);
    store.saveReport(built.report);
    store.saveHistory(binding.bindingId, history);
  }
  return built.report.reportId;
}

test("older reports remain readable but an unverified PR definition cannot authorize a new plan", async (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, ".state");
  const reportId = seed(root, stateDir, WORKFLOW, true, false);
  const historical = await cli(["report", "--report", "history", "--state-dir", stateDir, "--json"], root);
  assert.equal(historical.status, 0, historical.stderr);
  assert.equal((JSON.parse(historical.stdout) as { reportId: string }).reportId, reportId);
  const planned = await cli(["plan", "--rule", "CD001", "--claims", "ci-only,replace-safe", "--state-dir", stateDir], root);
  assert.equal(planned.status, 3);
  assert.match(planned.stderr, /PR_WORKFLOW_EVIDENCE_UNVERIFIED/);
});

for (const generation of [false, true]) {
  test("a later scan keeps the " + (generation ? "committed" : "legacy") + " history report usable for planning", async (t) => {
    const { root } = makeRepo();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const args of [["init", "--quiet"], ["remote", "add", "origin", "https://github.com/owner/repo"]]) {
      const git = spawnSync("git", args, { cwd: root, encoding: "utf8", env: isolatedEnv() });
      assert.equal(git.status, 0, git.stderr);
    }
    const stateDir = join(root, ".state");
    const historyId = seed(root, stateDir, WORKFLOW, generation);
    const scanned = await cli(["scan", "--state-dir", stateDir, "--json"], root);
    assert.equal(scanned.status, 0, scanned.stderr);
    const staticId = (JSON.parse(scanned.stdout) as { reportId: string }).reportId;
    assert.notEqual(staticId, historyId);
    for (const [mode, expectedId] of [["static", staticId], ["history", historyId]] as const) {
      const result = await cli(["report", "--report", mode, "--state-dir", stateDir, "--json"], root);
      assert.equal(result.status, 0, result.stderr);
      assert.equal((JSON.parse(result.stdout) as { reportId: string }).reportId, expectedId);
    }
    const result = await cli(["plan", "--rule", "CD001", "--claims", "ci-only,replace-safe", "--state-dir", stateDir, "--json"], root);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as { planId: string };
    assert.equal(new PatchStore(stateDir).readPlan(plan.planId)?.meta.reportId, historyId);
  });
}

function cliProcess(
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: isolatedEnv() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("CLI plan, approve, apply, and revert round-trip a concurrency patch", () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);

  const planned = cliProcess(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
      "--json",
    ],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as {
    planId: string;
    planDigest: string;
    status: { state: string };
  };
  assert.equal(plan.status.state, "draft");
  const confirmation = plan.planDigest.slice(-12);

  const approved = cliProcess(
    ["approve", "--plan", plan.planId, "--confirm", confirmation, "--state-dir", stateDir],
    root,
  );
  assert.equal(approved.status, 0, approved.stderr);

  const applied = cliProcess(["apply", "--plan", plan.planId, "--state-dir", stateDir, "--json"], root);
  assert.equal(applied.status, 0, applied.stderr);
  const outcome = JSON.parse(applied.stdout) as {
    state: string;
    change: { changeId: string; state: string };
  };
  assert.equal(outcome.state, "applied");
  const patched = readFileSync(file, "utf8");
  assert.match(patched, /concurrency:/);
  assert.match(patched, /cancel-in-progress: true/);

  const reverted = cliProcess(
    ["revert", "--change", outcome.change.changeId, "--state-dir", stateDir, "--json"],
    root,
  );
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.equal(readFileSync(file, "utf8"), WORKFLOW);

  const changes = cliProcess(["changes", "--state-dir", stateDir], root);
  assert.equal(changes.status, 0);
  assert.match(changes.stdout, /REVERTED/);
});

test("CLI shows the proposed lines and re-shows a saved plan", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /Proposed change:/);
  assert.match(planned.stdout, /^\+ concurrency:$/m);
  const planId = /Plan (\S+) created/.exec(planned.stdout)?.[1];
  assert.ok(planId);

  const shown = await cli(["plans", "--plan", planId, "--state-dir", stateDir], root);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Proposed change:/);
  assert.match(shown.stdout, /^\+ concurrency:$/m);

  const missing = await cli(["plans", "--plan", "p_missing", "--state-dir", stateDir], root);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No stored plan p_missing/);
});

test("CLI hides a saved plan diff after the workflow changes", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const planId = (JSON.parse(planned.stdout) as { planId: string }).planId;
  writeFileSync(file, WORKFLOW + "# edited by a human\n");
  const shown = await cli(["plans", "--plan", planId, "--state-dir", stateDir], root);
  assert.equal(shown.status, 3, shown.stderr);
  assert.match(shown.stdout, /changed since this plan was created/);
  assert.doesNotMatch(shown.stdout, /Proposed change:/);
});

test("CLI hides a saved plan diff after the workflow is deleted", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const planId = (JSON.parse(planned.stdout) as { planId: string }).planId;
  rmSync(file);
  const shown = await cli(["plans", "--plan", planId, "--state-dir", stateDir], root);
  assert.equal(shown.status, 3, shown.stderr);
  assert.match(shown.stdout, /no longer available/);
  assert.doesNotMatch(shown.stdout, /Proposed change:/);
  const json = await cli(["plans", "--plan", planId, "--state-dir", stateDir, "--json"], root);
  assert.equal(json.status, 3, json.stderr);
  assert.equal((JSON.parse(json.stdout) as { planId: string }).planId, planId);
});

test("CLI declines to preview a workflow redirected outside the recorded workspace", { skip: process.platform === "win32" }, async (t) => {
  const { root, file } = makeRepo();
  const unrelated = makeRepo("# unrelated fixture\n");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(unrelated.root, { recursive: true, force: true });
  });
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const planId = (JSON.parse(planned.stdout) as { planId: string }).planId;
  rmSync(file);
  symlinkSync(unrelated.file, file);

  const shown = await cli(["plans", "--plan", planId, "--state-dir", stateDir], root);
  assert.equal(shown.status, 3, shown.stderr);
  assert.match(shown.stdout, /no longer available/);
  assert.doesNotMatch(shown.stdout, /Proposed change:/);
});

test("CLI enforces apply.allowedRules for plan and apply", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  writeFileSync(join(root, "ci.json"), JSON.stringify({ apply: { allowedRules: ["CD005"] } }), "utf8");

  const refusedPlan = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--config", "ci.json", "--state-dir", stateDir, "--claims", "ci-only,replace-safe"],
    root,
  );
  assert.equal(refusedPlan.status, 1);
  assert.match(refusedPlan.stderr, /not allowed by apply\.allowedRules/);

  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string; planDigest: string };
  const approved = await cli(
    ["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12), "--state-dir", stateDir],
    root,
  );
  assert.equal(approved.status, 0, approved.stderr);

  const applied = await cli(
    ["apply", "--plan", plan.planId, "--cwd", root, "--config", "ci.json", "--state-dir", stateDir],
    root,
  );
  assert.equal(applied.status, 3);
  assert.match(applied.stdout + applied.stderr, /RULE_NOT_ALLOWED/);
  assert.equal(readFileSync(file, "utf8"), WORKFLOW);
});
test("CLI plan refuses without observed coverage", async () => {
  const { root } = makeRepo();
  const result = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", join(root, ".state")],
    root,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sync --network/);
});

test("CLI approve rejects a wrong confirmation", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
      "--json",
    ],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string };
  const result = await cli(
    ["approve", "--plan", plan.planId, "--confirm", "000000000000", "--state-dir", stateDir],
    root,
  );
  assert.equal(result.status, 5, result.stderr);
});

test("CLI reports successful committed actions with a warning when the event log is unavailable", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"], root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string; planDigest: string };
  // A directory at the log filename causes a real append failure without blocking receipts.
  mkdirSync(join(stateDir, "events", "events.jsonl"));
  const approved = await cli(
    ["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12), "--state-dir", stateDir, "--json"], root,
  );
  assert.equal(PatchStore.open(stateDir).readPlan(plan.planId)?.plan.status.state, "approved");
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stderr, /EVENT_LOG_UNAVAILABLE/);
  assert.equal((JSON.parse(approved.stdout) as { status: { state: string } }).status.state, "approved");
  const applied = await cli(["apply", "--plan", plan.planId, "--state-dir", stateDir, "--json"], root);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stderr, /EVENT_LOG_UNAVAILABLE/);
  const change = JSON.parse(applied.stdout) as { state: string; change: { changeId: string } };
  assert.equal(change.state, "applied");
  assert.notEqual(readFileSync(file, "utf8"), WORKFLOW);
  const reverted = await cli(["revert", "--change", change.change.changeId, "--state-dir", stateDir, "--json"], root);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.match(reverted.stderr, /EVENT_LOG_UNAVAILABLE/);
  assert.equal((JSON.parse(reverted.stdout) as { state: string }).state, "REVERTED");
  assert.equal(readFileSync(file, "utf8"), WORKFLOW);
});

test("CLI apply retains refusal exit code and JSON when the event log is unavailable", async (t) => {
  const { root, file } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"], root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string; planDigest: string };
  const approved = await cli(["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12), "--state-dir", stateDir], root);
  assert.equal(approved.status, 0, approved.stderr);
  const nonceFile = join(stateDir, "plans", plan.planId + ".nonce.json");
  const nonce = readFileSync(nonceFile, "utf8");
  const changed = WORKFLOW + "# user edit\n";
  writeFileSync(file, changed);
  const eventFile = join(stateDir, "events", "events.jsonl");
  rmSync(eventFile);
  mkdirSync(eventFile);
  const applied = await cli(["apply", "--plan", plan.planId, "--state-dir", stateDir, "--json"], root);
  assert.equal(applied.status, 3, applied.stderr);
  assert.match(applied.stderr, /EVENT_LOG_UNAVAILABLE/);
  assert.deepEqual(JSON.parse(applied.stdout), { state: "not_applied", reasons: ["SOURCE_HASH_MISMATCH"], change: null });
  assert.equal(readFileSync(file, "utf8"), changed);
  assert.equal(readFileSync(nonceFile, "utf8"), nonce);
  assert.equal(PatchStore.open(stateDir).listChanges().length, 0);
});

test("CLI apply rejects a corrupt approved plan without consuming approval or writing workflows", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string; planDigest: string };
  const approved = await cli(
    ["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12), "--state-dir", stateDir],
    root,
  );
  assert.equal(approved.status, 0, approved.stderr);
  const planFile = join(stateDir, "plans", plan.planId + ".json");
  const nonceFile = join(stateDir, "plans", plan.planId + ".nonce.json");
  const nonce = readFileSync(nonceFile, "utf8");
  const corrupt = JSON.parse(readFileSync(planFile, "utf8")) as { payload: { workflowPath: unknown } };
  corrupt.payload.workflowPath = 17;
  writeFileSync(planFile, JSON.stringify(corrupt));

  const applied = await cli(["apply", "--plan", plan.planId, "--state-dir", stateDir, "--json"], root);
  assert.equal(applied.status, 2, applied.stderr);
  assert.ok(applied.stderr.includes(planFile), applied.stderr);
  assert.equal(applied.stdout, "");
  assert.equal(readFileSync(file, "utf8"), WORKFLOW);
  assert.equal(readFileSync(nonceFile, "utf8"), nonce);
  assert.equal(PatchStore.open(stateDir).listChanges().length, 0);
});
test("CLI plan scopes reports to the repository at the current root", async () => {
  const first = makeRepo();
  const second = makeRepo();
  const stateDir = join(first.root, ".state");
  seed(first.root, stateDir);
  seed(second.root, stateDir);

  const planned = await cli(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      first.root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
    ],
    first.root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.ok(
    planned.stdout.includes(join(first.root, ".github", "workflows", "pr.yml")),
    planned.stdout,
  );
});

test("CLI plan refuses to reuse another repository's report", async () => {
  const first = makeRepo();
  const second = makeRepo();
  const stateDir = join(first.root, ".state");
  seed(second.root, stateDir);

  const planned = await cli(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      first.root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
    ],
    first.root,
  );
  assert.equal(planned.status, 1);
  assert.match(planned.stderr, /sync/i);
});

test("CLI plan uses the newest binding when an older association remains at the same root", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const store = PatchStore.open(stateDir);
  const current = createLocalBinding(root, NOW, { repositoryFullName: "owner/repo" }).binding;
  // A valid older association sorts before the binding created by the latest sync.
  store.saveBinding({
    ...current,
    bindingId: "b_" + "0".repeat(24),
    stateScope: "b_" + "0".repeat(24),
    repositoryFullName: "owner/previous",
    createdAt: "2026-10-19T00:00:00Z",
  });
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.equal(store.findBindingByRoot(current.workspaceRoot)?.bindingId, current.bindingId);
  const plan = JSON.parse(planned.stdout) as { payload: { bindingId: string } };
  assert.equal(plan.payload.bindingId, current.bindingId);
});

test("CLI plan refuses findings for workflow bytes that changed", async () => {
  const { root, file } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  writeFileSync(file, WORKFLOW + "# changed\n", "utf8");
  const planned = await cli(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
    ],
    root,
  );
  assert.equal(planned.status, 3, planned.stderr);
  assert.match(planned.stderr, /WORKFLOW_HASH_MISMATCH/);
});

test("CLI plan records unresolved dependencies as blockers and apply refuses", async () => {
  const workflowText = [
    "name: pr",
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: node absent.js",
    "",
  ].join("\n");
  const { root } = makeRepo(workflowText);
  const stateDir = join(root, ".state");
  seed(root, stateDir, workflowText);

  const planned = await cli(
    [
      "plan",
      "--rule",
      "CD001",
      "--cwd",
      root,
      "--state-dir",
      stateDir,
      "--claims",
      "ci-only,replace-safe",
      "--json",
    ],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as {
    planId: string;
    planDigest: string;
    payload: { blockers: string[] };
  };
  assert.ok(
    plan.payload.blockers.includes("UNRESOLVED_DEPENDENCY:absent.js"),
    plan.payload.blockers.join(","),
  );

  const approved = await cli(
    [
      "approve",
      "--plan",
      plan.planId,
      "--confirm",
      plan.planDigest.slice(-12),
      "--state-dir",
      stateDir,
    ],
    root,
  );
  assert.equal(approved.status, 0, approved.stderr);

  const applied = await cli(["apply", "--plan", plan.planId, "--state-dir", stateDir], root);
  assert.equal(applied.status, 3, applied.stderr);
  assert.match(applied.stdout, /BLOCKERS_PRESENT/);
});

test("CLI approve exits 3 with PLAN_EXPIRED when the plan expired", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const planned = await cli(
    ["plan", "--rule", "CD001", "--cwd", root, "--state-dir", stateDir, "--claims", "ci-only,replace-safe", "--json"],
    root,
  );
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout) as { planId: string; planDigest: string };
  const planFile = join(stateDir, "plans", plan.planId + ".json");
  const stored = JSON.parse(readFileSync(planFile, "utf8")) as { payload: { expiresAt: string } };
  stored.payload.expiresAt = "2000-01-01T00:00:00.000Z";
  writeFileSync(planFile, JSON.stringify(stored));
  const approved = await cli(
    ["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12), "--state-dir", stateDir, "--lang", "en"],
    root,
  );
  assert.equal(approved.status, 3, approved.stderr);
  assert.match(approved.stderr, /PLAN_EXPIRED/);
});

test("CLI plan bounds --minutes to the timeout edit range", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  const rejected = await cli(["plan", "--rule", "CD005", "--minutes", "361", "--cwd", root, "--state-dir", stateDir, "--lang", "en"], root);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Invalid value for --minutes/);
  const accepted = await cli(["plan", "--rule", "CD005", "--minutes", "360", "--cwd", root, "--state-dir", stateDir, "--lang", "en"], root);
  assert.doesNotMatch(accepted.stderr, /Invalid value for --minutes/);
});

test("CLI sync bounds --days to the config contract", async () => {
  const { root } = makeRepo();
  const rejected = await cli(["sync", "--network", "--repo", "owner/repo", "--days", "31", "--cwd", root, "--lang", "en"], root);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Invalid value for --days/);
  const accepted = await cli(["sync", "--repo", "owner/repo", "--days", "30", "--cwd", root, "--lang", "en"], root);
  assert.doesNotMatch(accepted.stderr, /Invalid value for --days/);
});

test("CLI diagnose explains attribution for stored history", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);

  const result = await cli(["diagnose", "--cwd", root, "--state-dir", stateDir, "--json"], root);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as {
    repository: string;
    runs: number;
    jobs: number;
    matchedJobs: number;
    matchPercent: number;
    coverage: { axis: string; status: string }[];
    workflows: { path: string }[];
  };
  assert.equal(payload.repository, "owner/repo");
  assert.equal(payload.runs, 2);
  assert.equal(payload.jobs, 2);
  assert.equal(payload.matchedJobs, 2);
  assert.equal(payload.matchPercent, 100);
  assert.equal(payload.coverage.length, 5);
  assert.equal(payload.workflows[0]?.path, ".github/workflows/pr.yml");
});

test("CLI diagnose asks for a sync when history is missing", async () => {
  const { root } = makeRepo();
  const result = await cli(["diagnose", "--cwd", root, "--state-dir", join(root, ".state")], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run ci-diet sync --network first/);
});
test("CLI plan explains a requested workflow skipped by the configured size limit", async () => {
  const { root } = makeRepo();
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  writeFileSync(join(root, ".github", "workflows", "large.yml"), "#".repeat(300), "utf8");
  writeFileSync(join(root, "config.json"), JSON.stringify({ storage: { workflowMaxBytes: 256 } }), "utf8");
  const result = await cli(
    ["plan", "--rule", "CD005", "--workflow", ".github/workflows/large.yml", "--config", "config.json",
      "--cwd", root, "--state-dir", stateDir, "--lang", "en"],
    root,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /configured analysis limit/);
});

test("plan rejects repeated --claims before a later list can erase CD008 retention requirements", async (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, ".state");
  seed(root, stateDir);
  const release = "artifact-purpose:release,consumer-min-days:30";
  const temporary = "artifact-purpose:temporary,consumer-min-days:1";
  for (const [first, second] of [[release, temporary], [temporary, release], ["", temporary]] as const) {
    const result = await cli(["plan", "--rule", "CD008", "--state-dir", stateDir,
      "--claims", first, "--claims", second, "--lang", "en"], root);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Invalid value for --claims/);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(new PatchStore(stateDir).listPlans(), []);
});
