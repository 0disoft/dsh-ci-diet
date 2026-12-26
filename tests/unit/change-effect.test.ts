import { measurementTask } from "../../src/core/review/dashboard.ts";
import { compareForecast, type Forecast } from "../../src/core/analysis/impact.ts";
import { timingTopologyKey } from "../../src/core/analysis/critical-work.ts";
import { timingDrift } from "../../src/core/analysis/regression.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectChangeEffect } from "../../src/adapters/github/change-effect.ts";
import type { GhRunner } from "../../src/adapters/github/transport.ts";
import type { AppliedChange, Dimension } from "../../src/core/contracts/schema.ts";
import { sourceHashOf } from "../../src/core/patch/plan.ts";
import { legacyChangeEffect, legacyV3ChangeEffect, legacyV4ChangeEffect, measureChangeEffect } from "../../src/core/analysis/change-effect.ts";
import { compareRuns, verifiedJobDigest } from "../../src/core/analysis/run-comparison.ts";
import { sampleProposalId, type VerifiedSelection } from "../../src/core/analysis/change-samples.ts";
import { savedMeasurementOf } from "../../src/core/analysis/saved-measurement.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { measureCommand } from "../../src/cli/measure.ts";
import { systemClock } from "../../src/core/support/clock.ts";

const workflow = ".github/workflows/ci.yml";
const jobs = "jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps: [{run: npm test}]\n  build:\n    runs-on: ubuntu-latest\n    steps: [{run: npm run build}]\n";
const beforeText = "name: Before\n" + jobs, afterText = "name: After\n" + jobs;
const change: AppliedChange = { schemaVersion: 2, provenance: "observed", changeId: "change_measure", bindingId: "binding_measure",
  planId: "plan_measure", planDigest: "sha256:" + "a".repeat(64), workflowPath: workflow, state: "APPLIED",
  before: { path: workflow, hash: sourceHashOf(beforeText), bytes: Buffer.byteLength(beforeText) },
  after: { path: workflow, hash: sourceHashOf(afterText), bytes: Buffer.byteLength(afterText) },
  approvalChannel: "human-cli", approvalReference: "nonce_measure", updatedAt: "2026-10-25T00:00:00Z" };

const sampleTime = (id: number, before: boolean) => before ? "2026-10-24T23:50:00Z"
  : new Date(Date.UTC(2026, 9, 25, 0, id)).toISOString();

function api(options: { wrongHash?: boolean; wrongScope?: boolean; changedAttempt?: boolean; pull?: boolean; noSuccess?: boolean; slower?: boolean; rerunId?: number; reverse?: boolean; shiftId?: number; beforeRunIds?: readonly number[] } = {}) {
  const calls: string[][] = [], seen = new Map<number, number>();
  const runner: GhRunner = async (args) => {
    calls.push([...args]);
    const path = args.find((arg) => arg.startsWith("/repos/"))!;
    const id = Number(/\/runs\/(\d+)/.exec(path)?.[1]);
    const isBefore = options.beforeRunIds?.includes(id) ?? id === 1;
    const conclusion = options.noSuccess || id === 3 ? "failure" : "success";
    const count = seen.get(id) ?? 0;
    if (!path.includes("/jobs")) seen.set(id, count + 1);
    let body: unknown;
    if (path.includes("/contents/")) {
      const before = args.includes("ref=" + "a".repeat(40)) || args.some((arg) => arg.includes("ref=" + "a".repeat(40)));
      body = { type: "file", encoding: "base64", content: Buffer.from(before ? beforeText : options.wrongHash ? "tampered" : afterText).toString("base64") };
    } else if (path.includes("/jobs")) {
      const end = isBefore ? "00:01:00" : options.slower || options.rerunId === id ? "00:01:30" : "00:00:50";
      body = { total_count: 1, jobs: [{ id: id * 10, name: "check", labels: ["ubuntu-latest"], status: "completed", conclusion: "success",
        started_at: "2026-10-25T00:00:00Z", completed_at: "2026-10-25T" + end + "Z", steps: [
          { name: "test", status: "completed", conclusion: "success", started_at: "2026-10-25T00:00:00Z", completed_at: "2026-10-25T00:00:20Z" },
          { name: "Post cache save", status: "completed", conclusion: "success", started_at: "2026-10-25T00:00:20Z", completed_at: "2026-10-25T00:00:30Z" },
        ] }] };
    } else {
      body = { id, repository: { full_name: "owner/repo" }, path: workflow, status: "completed", conclusion,
        run_attempt: options.changedAttempt && count > 0 ? 3 : id === 3 || id === options.rerunId ? 2 : 1,
        created_at: sampleTime(id + (options.shiftId === id ? 1 : 0), options.reverse === true ? !isBefore : isBefore),
        head_sha: (isBefore ? "a" : "b").repeat(40), head_branch: options.wrongScope && id === 3 ? "other" : "main",
        event: options.pull ? "pull_request" : "push" };
    }
    return { exitCode: 0, stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(body), stderr: "" };
  };
  return { runner, calls };
}

test("verified parallel measurements distinguish runner work, elapsed span, and a switched critical path", async () => {
  const yaml = (title: string, needs: string) => "name: " + title + "\non: push\njobs:\n"
    + "  build:\n    runs-on: ubuntu-latest\n  lint:\n    runs-on: ubuntu-latest\n"
    + "  finish:\n    needs: " + needs + "\n    runs-on: ubuntu-latest\n";
  const names = ["build", "lint", "finish"];
  const jobDigest = verifiedJobDigest(names.map((name) => ({ name, workflowIdentity: name, labels: ["ubuntu-latest"] })))!;
  const witness = (id: number) => ({ id, attempt: 1, conclusion: "success",
    createdAt: new Date(sampleTime(id, id === 1)).toISOString(), headSha: (id === 1 ? "a" : "b").repeat(40) });
  const before = witness(1), after = witness(2);
  const draft = {
    before: [before], after: [after], jobDigest,
    transition: { changeId: change.changeId, planDigest: change.planDigest, appliedAt: new Date(change.updatedAt).toISOString(),
      historyReportId: null, scope: { branch: "main", event: "push" as const, pullRequest: null },
      historyFrom: "2026-10-24T00:00:00.000Z", historyThrough: "2026-10-25T03:00:00.000Z",
      beforeFrom: before.createdAt, lastBefore: { id: "1", createdAt: before.createdAt },
      firstAfter: { id: "2", createdAt: after.createdAt } },
  };
  const verified: VerifiedSelection = { ...draft, proposalId: sampleProposalId(draft) };
  for (const [afterDurations, afterNeeds, runnerReduction, pathReduction, expectedJobs] of [
    [[120, 50, 10], "[lint, build]", 40, 0, ["build", "finish"]],
    [[65, 90, 10], "[build, lint]", 55, 30, ["finish", "lint"]],
    [[90, 90, 10], "[build, lint]", 30, 30, ["build", "finish", "lint"]],
    [[65, 90, 10], "[lint]", 55, null, []],
  ] as const) {
    const oldYaml = yaml("Before", "[build, lint]"), newYaml = yaml("After", afterNeeds);
    const applied = { ...change, before: { ...change.before, hash: sourceHashOf(oldYaml) },
      after: { ...change.after, hash: sourceHashOf(newYaml) } };
    const mock = api();
    const started = Date.parse("2026-10-25T01:00:00Z");
    const at = (seconds: number) => new Date(started + seconds * 1000).toISOString();
    const runner: GhRunner = async (...args) => {
      const output = await mock.runner(...args);
      const request = args[0].find((arg) => arg.startsWith("/repos/"))!;
      const body = JSON.parse(output.stdout.split("\r\n\r\n")[1]!);
      if (request.includes("/contents/")) {
        body.content = Buffer.from(request.includes("a".repeat(40)) ? oldYaml : newYaml).toString("base64");
      } else if (request.includes("/jobs")) {
        const first = request.includes("/runs/1/");
        const durations = first ? [120, 90, 10] : afterDurations;
        body.jobs = names.map((name, index) => {
          const start = index < 2 ? 20 : first ? 180 : 150;
          return { ...body.jobs[0], id: index + 10, steps: [], name, started_at: at(start), completed_at: at(start + durations[index]!) };
        });
        body.total_count = names.length;
      } else {
        body.run_started_at = at(0);
      }
      return { ...output, stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(body) };
    };
    const effect = await collectChangeEffect("owner/repo", applied, [1], [2], { runner, selection: "recommended", verified });
    assert.equal(effect.comparisonStatus, "verified-transition");
    assert.equal(effect.observedReductionSeconds, runnerReduction);
    assert.deepEqual(effect.before.observedExecutionSpan, { samples: 1, medianSeconds: 190 });
    assert.deepEqual(effect.after.observedExecutionSpan, { samples: 1, medianSeconds: 160 });
    const modeled = effect.criticalPathScenario;
    if (pathReduction === null) {
      assert.deepEqual(modeled, { status: "unavailable", reason: "WORKFLOW_GRAPH_CHANGED" });
      continue;
    }
    assert.ok(modeled.status === "known");
    assert.equal(modeled.baselineCriticalPathWorkSeconds, 130);
    assert.equal(modeled.scenarioCriticalPathWorkSeconds, 130 - pathReduction);
    assert.equal(modeled.reductionSeconds, pathReduction);
    assert.equal(modeled.pathChanged, pathReduction !== 0);
    assert.deepEqual(modeled.baselineCriticalJobs.map(({ name }) => name), ["build", "finish"]);
    assert.deepEqual(modeled.scenarioCriticalJobs.map(({ name }) => name), expectedJobs);
    const saved = { measuredAt: "2026-10-25T03:00:00Z", bindingId: change.bindingId, effect };
    assert.deepEqual(savedMeasurementOf(applied, JSON.parse(JSON.stringify(saved)))?.effect, effect);
    assert.equal(savedMeasurementOf(applied, { ...saved, effect: { ...effect,
      criticalPathScenario: { ...modeled, reductionSeconds: 999 },
    } }), null);
  }
});

test("20-run measurement shares metadata checks instead of collecting each successful run twice", async (t) => {
  const before = [1, ...Array.from({ length: 9 }, (_, i) => i + 4)];
  const after = Array.from({ length: 10 }, (_, i) => i + 13);
  const mock = api({ beforeRunIds: before });
  const report = await collectChangeEffect("owner/repo", change, before, after, { runner: mock.runner });
  const paths = mock.calls.map((args) => args.find((arg) => arg.startsWith("/repos/"))!);
  const metadata = paths.filter((path) => /\/actions\/runs\/\d+$/.test(path)).length;
  const jobs = paths.filter((path) => path.includes("/jobs")).length;
  const definitions = paths.filter((path) => path.includes("/contents/")).length;
  t.diagnostic(JSON.stringify({ metadata, jobs, definitions, total: paths.length }));
  assert.equal(report.observedReductionSeconds, 10);
  assert.equal(report.comparisons.length, 100);
  assert.equal(metadata, 40, "one metadata read before and one after each selected run");
  assert.equal(jobs, 20);
  assert.equal(definitions, 2);
  assert.equal(paths.length, 62);
});

test("applied-change measurement links exact file hashes and includes full runner overhead and reliability", async () => {
  const mock = api();
  const report = await collectChangeEffect("owner/repo", change, [1], [2, 3], { runner: mock.runner });
  assert.equal(report.planDigest, change.planDigest);
  assert.equal(report.observedReductionSeconds, 10, "60 - 50 including cache post steps, not just test step time");
  assert.equal(report.after.successRate, 0.5);
  assert.equal(report.after.failures, 1);
  assert.equal(report.after.rerunAttempts, 1);
  assert.equal(report.after.rerunRate, 0.5);
  assert.equal(report.schemaVersion, 5);
  assert.equal(report.comparisonStatus, "exploratory");
  assert.equal(report.observedMedianReductionSeconds, 10);
  assert.equal(report.before.runs[0]!.observation!.jobs[0]!.steps[1]!.name, "Post cache save");
  assert.equal(report.comparisons[0]!.beforeRunId, 1);
  assert.equal(report.comparisons[0]!.afterRunId, 2);
  assert.equal(report.verifiedCausalSavings, false);
  assert.equal(report.actualBilledUsd, null);
  assert.equal(mock.calls.filter((call) => call.some((arg) => arg.includes("/contents/"))).length, 2, "one file fetch per unique SHA");
  assert.ok(mock.calls.every((call) => call.includes("GET")));
  const slow = await collectChangeEffect("owner/repo", change, [1], [2], { runner: api({ slower: true }).runner });
  assert.equal(slow.observedReductionSeconds, -30);
  const duplicate = measureChangeEffect(change, report.before.runs, report.before.runs);
  assert.equal(duplicate.observedReductionSeconds, null);
  assert.ok(duplicate.blockers.includes("DUPLICATE_RUN"));
});

test("shared collection still checks metadata after jobs and rejects every identity or scope change", async () => {
  const changes = [{ run_attempt: 2 }, { head_sha: "c".repeat(40) }, { status: "in_progress" }, { conclusion: "failure" },
    { event: "workflow_dispatch" }, { head_branch: "other" }, { pull_requests: [] }, { id: 999 },
    { run_started_at: "2026-10-25T00:00:05Z" },
    { path: ".github/workflows/other.yml" }, { created_at: "2026-10-25T02:00:00Z" }, { repository: { full_name: "other/repo" } }];
  for (const update of changes) {
    const mock = api();
    let jobsRead = false;
    const runner: GhRunner = async (...args) => {
      const response = await mock.runner(...args);
      const path = args[0].find((arg) => arg.startsWith("/repos/"))!;
      if (path.includes("/jobs")) jobsRead = true;
      if (jobsRead && path.endsWith("/actions/runs/1")) {
        const body = JSON.parse(response.stdout.split("\r\n\r\n")[1]!);
        return { ...response, stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({ ...body, ...update }) };
      }
      return response;
    };
    await assert.rejects(collectChangeEffect("owner/repo", change, [1], [2], { runner }), /RUN_CHANGED_DURING_COLLECTION/);
    assert.equal(jobsRead, true);
    assert.ok(!mock.calls.some((args) => args.some((arg) => arg.endsWith("/actions/runs/2"))));
  }
});

test("shared measurement transport collects every job page before its final metadata check", async () => {
  const mock = api();
  const runner: GhRunner = async (...args) => {
    const response = await mock.runner(...args);
    const path = args[0].find((arg) => arg.startsWith("/repos/"))!;
    if (!path.includes("/jobs")) return response;
    const second = /[?&]page=2(?:&|$)/.test(path);
    const body = JSON.parse(response.stdout.split("\r\n\r\n")[1]!);
    body.total_count = 2;
    body.jobs[0].id += second ? 1 : 0;
    body.jobs[0].name = second ? "build" : "check";
    return { ...response, stdout: "HTTP/2.0 200 OK\r\n" + (second ? "" : 'Link: <https://api.github.com/jobs?page=2>; rel="next"\r\n')
      + "\r\n" + JSON.stringify(body) };
  };
  const effect = await collectChangeEffect("owner/repo", change, [1], [2], { runner });
  assert.equal(effect.before.runs[0]!.observation!.jobs.length, 2);
  assert.equal(effect.observedReductionSeconds, 20);
  const paths = mock.calls.map((args) => args.find((arg) => arg.startsWith("/repos/"))!);
  assert.equal(paths.filter((path) => path.includes("/jobs")).length, 4);
  assert.equal(paths.filter((path) => /\/actions\/runs\/\d+$/.test(path)).length, 4);
});

test("measurement resolves called jobs at both commits and refuses changed callee bytes", async () => {
  const caller = "jobs:\n  call:\n    uses: ./.github/workflows/shared.yml\n";
  const child = "on: workflow_call\njobs:\n  check:\n    runs-on: ubuntu-latest\n";
  const before = "name: Before\n" + caller, after = "name: After\n" + caller;
  const applied = { ...change, before: { ...change.before, hash: sourceHashOf(before) }, after: { ...change.after, hash: sourceHashOf(after) } };
  for (const changed of [false, true]) {
    const mock = api();
    const childRefs: string[] = [];
    const runner: GhRunner = async (...args) => {
      const output = await mock.runner(...args);
      const request = args[0].find((arg) => arg.startsWith("/repos/"))!;
      const sha = /[?&]ref=([a-f0-9]{40})/.exec(request)?.[1];
      const body = JSON.parse(output.stdout.split("\r\n\r\n")[1]!);
      if (request.includes("/contents/")) {
        const isBefore = sha === "a".repeat(40);
        if (request.includes("shared.yml")) {
          childRefs.push(sha ?? "");
          body.content = Buffer.from(child + (changed && !isBefore ? "\n# changed" : "")).toString("base64");
        } else {
          body.content = Buffer.from(isBefore ? before : after).toString("base64");
        }
      }
      if (request.includes("/jobs")) body.jobs[0].name = "call / check";
      return { ...output, stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(body) };
    };
    const report = await collectChangeEffect("owner/repo", applied, [1], [2], { runner });
    assert.deepEqual(childRefs, ["a".repeat(40), "b".repeat(40)]);
    assert.match(report.before.runs[0]?.observation?.jobs[0]?.workflowIdentity ?? "", /^call:sha256:/);
    assert.equal(report.comparable, !changed);
    assert.equal(report.observedReductionSeconds, changed ? null : 10);
    if (changed) assert.ok(report.blockers.includes("DIFFERENT_JOBS_OR_RUNNERS"));
  }
});

test("measurement rejects unrelated workflow versions, branch/event mixing and changing attempts", async () => {
  for (const options of [{ wrongHash: true }, { wrongScope: true }, { changedAttempt: true }, { pull: true }]) {
    await assert.rejects(collectChangeEffect("owner/repo", change, [1], [2, 3], { runner: api(options).runner }));
  }
  const empty = await collectChangeEffect("owner/repo", change, [1], [2], { runner: api({ noSuccess: true }).runner });
  assert.equal(empty.comparable, false);
  assert.equal(empty.observedReductionSeconds, null);
  assert.equal(empty.after.successRate, 0);
  const mock = api();
  await assert.rejects(collectChangeEffect("owner/repo", { ...change, state: "REVERTED" }, [1], [2], { runner: mock.runner }), /CHANGE_NOT_APPLIED/);
  await assert.rejects(collectChangeEffect("owner/repo", change, [1], [1], { runner: mock.runner }), /INVALID_RUN_SELECTION/);
  assert.equal(mock.calls.length, 0);
});

test("10 by 10 measurement keeps each run's steps once without building pairwise step diffs", () => {
  let stepReads = 0, labelReads = 0;
  const steps = Array.from({ length: 6 }, (_, i) => ({ name: "measured_step_" + i, seconds: 2 }));
  const sample = (id: number, before: boolean) => ({ id, attempt: 1, conclusion: "success",
    workflowHash: before ? change.before.hash : change.after.hash,
    observation: { id, attempt: 1, repository: "owner/repo", workflow, branch: "main", event: "push", sha: String(id),
      jobs: Array.from({ length: 20 }, (_, i) => ({ name: "job_" + i,
        get labels() { labelReads++; return ["ubuntu-latest"]; }, seconds: before ? 60 : 50,
        get steps() { stepReads++; return steps; } })) } });
  const before = Array.from({ length: 10 }, (_, i) => sample(i + 1, true));
  const after = Array.from({ length: 10 }, (_, i) => sample(i + 101, false));
  const effect = measureChangeEffect(change, before, after);
  assert.equal(effect.comparisons.length, 100);
  assert.equal(effect.observedReductionSeconds, 200);
  assert.ok(effect.comparisons.every((pair) => pair.comparable && pair.observedReductionSeconds === 200));
  assert.equal(labelReads, 20 * 20, "index each job once per run, not once per pair");
  assert.equal(stepReads, 0, "batch calculation must not construct per-pair step diffs");
  const json = JSON.stringify(effect);
  assert.equal(stepReads, 20 * 20, "serialization reads each job's steps once across 20 runs");
  assert.equal(json.match(/"name":"measured_step_0"/g)?.length, 20 * 20);
  const mismatched = after.map((run, index) => index === 9 ? { ...run, observation: { ...run.observation, branch: "other" } } : run);
  const blocked = measureChangeEffect(change, before, mismatched);
  assert.equal(blocked.comparable, false);
  assert.equal(blocked.observedReductionSeconds, null);
  assert.ok(blocked.blockers.includes("DIFFERENT_BRANCH"), "check all pairs, including the final sample");
  before[0]!.observation.jobs[0]!.seconds = 80;
  assert.equal(measureChangeEffect(change, before, after).comparisons[0]!.observedReductionSeconds, 220,
    "a new measurement must recompute totals even for reused observation objects");
  before[0]!.observation.jobs[0]!.name = "changed";
  assert.ok(measureChangeEffect(change, before, after).blockers.includes("DIFFERENT_JOBS_OR_RUNNERS"),
    "a new measurement must also recompute job identities");
});

test("legacy measurement caches normalize from samples without mutating cached data", async () => {
  const effect = await collectChangeEffect("owner/repo", change, [1], [2], { runner: api().runner });
  const v2 = legacyChangeEffect(change, effect.before.runs, effect.after.runs);
  const legacy = { ...v2, schemaVersion: 1, comparisons: [
    compareRuns(effect.before.runs[0]!.observation!, effect.after.runs[0]!.observation!),
  ] };
  const saved = { measuredAt: change.updatedAt, bindingId: change.bindingId, effect: legacy };
  const originalJson = JSON.stringify(saved);
  assert.deepEqual(savedMeasurementOf(change, saved)?.effect, effect);
  assert.equal(JSON.stringify(saved), originalJson);
  assert.deepEqual(savedMeasurementOf(change, { ...saved, effect: v2 })?.effect, effect);
  assert.equal(savedMeasurementOf(change, { ...saved, effect: { ...legacy, observedReductionSeconds: 999 } }), null);
  const v3 = legacyV3ChangeEffect(change, effect.before.runs, effect.after.runs, "manual");
  assert.deepEqual(savedMeasurementOf(change, { ...saved, effect: v3 })?.effect, effect);
  const v4 = legacyV4ChangeEffect(change, effect.before.runs, effect.after.runs, "manual", null);
  assert.deepEqual(savedMeasurementOf(change, { ...saved, effect: v4 })?.effect, effect);
  const { confidence, ...v5 } = effect;
  assert.deepEqual(savedMeasurementOf(change, { ...saved, effect: v5 })?.effect, effect);
  assert.equal(confidence.reason, "TRANSITION_REQUIRED");
  assert.equal(savedMeasurementOf(change, { ...saved, effect: { ...effect, confidence: { ...confidence, pairs: 99 } } }), null);
  const current = { ...saved, effect };
  assert.deepEqual(savedMeasurementOf(change, current)?.effect, effect);
  assert.equal(savedMeasurementOf(change, { ...current, effect: { ...effect, comparisons: [] } }), null);
  assert.equal(savedMeasurementOf(change, { ...current, effect: { ...effect, schemaVersion: 6 } }), null);
});

test("measure CLI enforces network opt-in and workspace binding and preserves output files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-effect-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state"), store = PatchStore.open(state);
  const binding = createLocalBinding(root, change.updatedAt, { repositoryFullName: "owner/repo" }).binding;
  store.saveBinding(binding);
  store.saveChange({ ...change, bindingId: binding.bindingId });
  let stdout = "", stderr = "";
  const context = { cwd: root, stdout: { write: (s: string) => { stdout += s; } }, stderr: { write: (s: string) => { stderr += s; } }, env: {}, clock: systemClock };
  const args = ["--change", change.changeId, "--state-dir", state, "--before-runs", "1", "--after-runs", "2,3"];
  const mock = api();
  assert.equal(await measureCommand(args, context, mock.runner), 1);
  assert.match(stderr, /NETWORK_OPT_IN_REQUIRED/);
  assert.equal(mock.calls.length, 0);
  assert.equal(await measureCommand([...args, "--network"], context, mock.runner), 0, stderr);
  assert.equal(JSON.parse(stdout).changeId, change.changeId);
  assert.equal(store.readMeasurement(change.changeId)?.effect.observedReductionSeconds, 10);
  assert.equal(await measureCommand([...args, "--network", "--out", "effect.json"], context, mock.runner), 0, stderr);
  const saved = readFileSync(join(root, "effect.json"), "utf8");
  assert.equal(await measureCommand([...args, "--network", "--out", "effect.json"], context, mock.runner), 1);
  assert.equal(readFileSync(join(root, "effect.json"), "utf8"), saved);
  const callCount = mock.calls.length;
  assert.equal(await measureCommand([...args, "--network", "--cwd", state], context, mock.runner), 1);
  assert.match(stderr, /BINDING_MISMATCH/);
  assert.equal(mock.calls.length, callCount);
  stdout = "";
  assert.equal(await measureCommand([...args, "--network"], context, api({ noSuccess: true }).runner), 3);
  assert.equal(JSON.parse(stdout).observedReductionSeconds, null);
});

test("PR measurement requires immutable merge parents, never a moving merge ref", async () => {
  const mock = api({ pull: true });
  const run = async (mode: "merge" | "same-file" | "head-only" | "bad-parents") => {
    const runner: GhRunner = async (args, options) => {
      const path = args.find((a) => a.startsWith("/repos/"))!;
      if (path.includes("/git/commits/")) {
        const sha = path.endsWith("c".repeat(40)) ? "c".repeat(40) : "d".repeat(40);
        const head = sha.startsWith("c") ? "a".repeat(40) : "b".repeat(40);
        return { exitCode: 0, stderr: "", stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({ sha,
          parents: [{ sha: mode === "bad-parents" ? "f".repeat(40) : "e".repeat(40) }, { sha: head }] }) };
      }
      const response = await mock.runner(args, options);
      const split = response.stdout.indexOf("\r\n\r\n");
      const body = JSON.parse(response.stdout.slice(split + 4));
      if (/\/runs\/[0-9]+$/.test(path)) {
        const head = body.head_sha;
        body.repository.id = 10;
        body.pull_requests = [{ number: 42, head: { sha: head, repo: { id: 10 } },
          base: { sha: mode === "same-file" && head.startsWith("b") ? "f".repeat(40) : "e".repeat(40), repo: { id: 10 } } }];
        if (mode === "merge" || mode === "bad-parents") body.head_sha = (head.startsWith("a") ? "c" : "d").repeat(40);
      }
      if (path.includes("/contents/") && args.some((a) => a.includes("ref=" + "c".repeat(40)) || (mode === "same-file" && a.includes("ref=" + "e".repeat(40))))) body.content = Buffer.from(beforeText).toString("base64");
      return { ...response, stdout: response.stdout.slice(0, split + 4) + JSON.stringify(body) };
    };
    return collectChangeEffect("owner/repo", change, [1], [2], { runner });
  };
  assert.equal((await run("merge")).observedReductionSeconds, 10);
  assert.equal((await run("same-file")).observedReductionSeconds, 10);
  await assert.rejects(run("head-only"), /PR_MERGE_DEFINITION_UNVERIFIABLE/);
  await assert.rejects(run("bad-parents"), /PR_MERGE_DEFINITION_UNVERIFIABLE/);
  assert.ok(mock.calls.every((args) => !args.some((a) => a.includes("refs/pull"))));
});

test("suggestion uses verified history, preserves exclusions and rechecks attempts before collecting jobs", async (t) => {
  const { DEFAULT_CONFIG } = await import("../../src/core/data/default-config.ts");
  const { buildHistoryReport } = await import("../../src/core/analysis/report.ts");
  const { parseWorkflow } = await import("../../src/core/workflow/parse.ts");
  const { ReviewService } = await import("../../src/dsh/host/review.ts");
  const { defaultPluginSettings, engineSettingsOf } = await import("../../src/core/config/plugin-settings.ts");
  const { suggestChangeSamples } = await import("../../src/core/analysis/change-samples.ts");
  const root = mkdtempSync(join(tmpdir(), "ci-diet-suggest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), store = PatchStore.open(stateDir);
  const binding = createLocalBinding(root, change.updatedAt, { repositoryFullName: "owner/repo" }).binding;
  const localChange = { ...change, bindingId: binding.bindingId };
  const before = parseWorkflow(workflow, beforeText), after = parseWorkflow(workflow, afterText);
  const now = "2026-10-25T23:59:00Z";
  const sample = (id: number, definition: typeof before, conclusion = "success", branch = "main", labels = ["ubuntu-latest"]) => ({
    runId: String(id), workflowPath: workflow, workflowName: "CI", event: "push", headBranch: branch,
    headSha: (id === 1 ? "a" : "b").repeat(40), createdAt: sampleTime(id, id === 1),
    timing: { startedAt: now, status: "completed" }, pullRequestNumbers: [],
    attempt: id === 3 || id === 8 ? 2 : 1, conclusion, definition, definitionResolution: "resolved" as const,
    definitionEvidence: { kind: "commit" as const, refs: [(id === 1 ? "a" : "b").repeat(40)] as const },
    jobs: [{ jobId: String(id * 10), runId: String(id), attempt: id === 3 || id === 8 ? 2 : 1, name: "check", workflowPath: workflow,
      conclusion, startedAt: now, completedAt: now, durationMillis: 0, labels, runnerName: null, sku: null }],
  });
  const complete: Dimension = { status: "complete", scope: "repository", expected: null, fetched: 1, reasons: [], missingScopes: [] };
  const history = { repositoryId: "1", repositoryFullName: "owner/repo", defaultBranch: "main",
    requestedFrom: "2026-10-24T00:00:00Z", requestedTo: now, pulls: new Map(), artifacts: [], workflows: [],
    runs: [sample(1, before), sample(2, after), sample(3, after, "failure"), sample(4, after, "success", "other"),
      sample(5, after, "success", "main", ["macos-latest"]), sample(6, parseWorkflow(workflow, "name: Other\n" + jobs), "success", "unrelated"),
      { ...sample(7, after, "success", "unrelated"), definitionEvidence: undefined }, sample(8, after)],
    retention: null, protection: null, missingScopes: [],
    coverage: { history: complete, workflowDefinitions: complete, changedFiles: complete, protectionRules: complete, retentionPolicy: complete },
  };
  assert.equal(suggestChangeSamples(localChange, null).state, "history-required");
  const repeated = suggestChangeSamples(localChange, { ...history, runs: [...history.runs, sample(9, after)] });
  assert.deepEqual(repeated.duplicateTimingPhases, ["after"]);
  assert.equal(repeated.after.filter(run => run.attempt === 1).length, 1);
  const report = buildHistoryReport({ binding, workflows: [after], history, config: DEFAULT_CONFIG, generatedAt: now }).report;
  store.saveHistorySnapshot(binding, history, report);
  store.saveChange(localChange);
  let stdout = "", stderr = "";
  const context = { cwd: root, stdout: { write: (s: string) => { stdout += s; } }, stderr: { write: (s: string) => { stderr += s; } }, env: {}, clock: systemClock };
  const args = ["--change", localChange.changeId, "--state-dir", stateDir];
  const mock = api({ rerunId: 8 });
  assert.equal(await measureCommand([...args, "--suggest"], context, mock.runner), 0, stderr);
  const proposal = JSON.parse(stdout);
  assert.deepEqual(proposal.before.map(({ id }: { id: number }) => id), [1]);
  assert.deepEqual(proposal.after.map(({ id }: { id: number }) => id), [8, 3, 2]);
  assert.deepEqual(proposal.scope, { branch: "main", event: "push", pullRequest: null });
  assert.deepEqual(Object.fromEntries(proposal.excluded.map(({ id, reason }: { id: string; reason: string }) => [id, reason])), {
    "4": "BEFORE_TRANSITION_NOT_OBSERVED", "5": "DIFFERENT_RUN_OR_JOB_SCOPE",
    "6": "WORKFLOW_HASH_MISMATCH", "7": "UNVERIFIED_WORKFLOW_DEFINITION",
  });
  assert.equal(mock.calls.length, 0);
  assert.equal(store.readMeasurement(localChange.changeId), null);
  stdout = "";
  assert.equal(await measureCommand([...args, "--recommended", "--network"], context, mock.runner), 0, stderr);
  const effect = JSON.parse(stdout);
  assert.equal(effect.selection, "recommended");
  assert.equal(effect.after.medianSuccessfulRunnerSeconds, 50);
  assert.equal(effect.comparisonStatus, "verified-transition");
  assert.equal(effect.verified.transition.historyReportId, report.reportId);
  assert.equal(effect.after.successRate, 2 / 3);
  assert.equal(effect.after.rerunRate, 2 / 3);
  assert.equal(effect.after.reliabilitySamples, 3);
  assert.equal(effect.after.timingSamples, 1);
  assert.deepEqual(effect.criticalPathScenario, { status: "unavailable", reason: "VERIFIED_JOB_GRAPH_UNAVAILABLE" });
  assert.deepEqual(effect.after.timingRunIds, [2]);
  assert.equal(store.readMeasurement(localChange.changeId)?.effect.verified?.proposalId, proposal.verified.proposalId);
  const staleMetadata = api({ rerunId: 8, shiftId: 8 });
  await assert.rejects(collectChangeEffect("owner/repo", localChange, [1], [8, 3, 2], {
    runner: staleMetadata.runner, selection: "recommended", verified: proposal.verified,
  }), /MEASUREMENT_SAMPLE_CHANGED:8/);
  assert.ok(staleMetadata.calls.every((args) => args.every((arg) => !arg.includes("/runs/8/attempts/"))));
  const originalRunner = api({ rerunId: 8 }).runner;
  const changedRunner: GhRunner = async (...args) => {
    const response = await originalRunner(...args);
    if (!args[0].some((arg) => arg.includes("/runs/2/attempts/1/jobs"))) return response;
    const body = JSON.parse(response.stdout.split("\r\n\r\n")[1]!);
    body.jobs[0].labels = ["macos-latest"];
    return { ...response, stdout: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(body) };
  };
  const changedJobs = await collectChangeEffect("owner/repo", localChange, [1], [8, 3, 2], {
    runner: changedRunner, selection: "recommended", verified: proposal.verified,
  });
  assert.equal(changedJobs.comparisonStatus, "blocked");
  assert.ok(changedJobs.blockers.includes("DIFFERENT_JOBS_OR_RUNNERS"));

  const historicalBefore = sample(9, before, "success", "main", ["windows-latest"]);
  const rolledBack = suggestChangeSamples(localChange, { ...history, runs: [...history.runs, historicalBefore, sample(10, after)] });
  assert.equal(rolledBack.state, "no-comparable-samples");
  assert.ok(rolledBack.excluded.some(({ reason }) => reason === "BEFORE_HASH_REAPPEARED"));
  const reversed = suggestChangeSamples(localChange, { ...history, runs: [
    { ...sample(1, before), createdAt: "2026-10-25T00:05:00Z" },
    sample(2, after),
  ] });
  assert.equal(reversed.state, "no-comparable-samples");
  assert.ok(reversed.excluded.every(({ reason }) => reason === "BEFORE_HASH_REAPPEARED"));
  const outOfWindow = suggestChangeSamples(localChange, { ...history, requestedFrom: "2026-10-25T00:01:00Z" });
  assert.equal(outOfWindow.state, "no-comparable-samples");
  assert.ok(outOfWindow.excluded.some(({ reason }) => reason === "TRANSITION_HISTORY_INCOMPLETE"));
  const earlyAfter = suggestChangeSamples(localChange, { ...history, runs: [
    sample(1, before), { ...sample(2, after), createdAt: "2026-10-24T23:30:00Z" },
  ] });
  assert.equal(earlyAfter.state, "no-comparable-samples");
  assert.ok(earlyAfter.excluded.every(({ reason }) => reason === "AFTER_CHANGE_NOT_OBSERVED"));
  const tied = suggestChangeSamples(localChange, { ...history, runs: [
    sample(1, before), { ...sample(2, after), createdAt: change.updatedAt },
  ] });
  assert.ok(tied.excluded.every(({ reason }) => reason === "TRANSITION_TIMESTAMPS_UNVERIFIED"));

  const offline = new ReviewService(() => root, () => ({
    engine: engineSettingsOf({ ...defaultPluginSettings(), stateDir, networkEnabled: false }), localApplyEnabled: false,
  }), async () => { assert.fail("suggest must be offline"); });
  const signal = new AbortController().signal;
  assert.deepEqual(await offline.execute({ action: "suggest", sessionId: "test", id: change.changeId }, "owner-ui", signal), proposal);
  const verifiedReview = new ReviewService(() => root, () => ({
    engine: engineSettingsOf({ ...defaultPluginSettings(), stateDir, networkEnabled: true }), localApplyEnabled: false,
  }), async (repository, row, left, right, options) => collectChangeEffect(repository, row, left, right, { ...options, runner: api({ rerunId: 8 }).runner }));
  const request = { action: "measure", sessionId: "test", id: change.changeId, beforeRuns: [1], afterRuns: [8, 3, 2] };
  await assert.rejects(verifiedReview.execute({ ...request, proposalId: "sha256:" + "0".repeat(64) }, "owner-ui", signal), /MEASUREMENT_SUGGESTION_CHANGED/);
  assert.deepEqual(await verifiedReview.execute({ ...request, proposalId: proposal.verified.proposalId }, "owner-ui", signal), { state: "measured", reasons: [] });
  const mismatch = api();
  await assert.rejects(collectChangeEffect("owner/repo", change, [1], [2], {
    expectedAttempts: new Map([[1, 2], [2, 1]]), runner: mismatch.runner,
  }), /RUN_ATTEMPT_CHANGED_SINCE_SUGGESTION:1/);
  assert.equal(mismatch.calls.length, 1);
  await assert.rejects(collectChangeEffect("owner/repo", change, [1], [2], {
    runner: mismatch.runner, selection: "recommended",
  }), /CHANGE_TRANSITION_UNVERIFIED/);
  assert.equal(mismatch.calls.length, 1, "unanchored recommendations must not start collection");
});

test("compares renamed static matrix jobs by key and leg and keeps unproven cache states separate", async () => {
  const { attributeMeasurementJobs } = await import("../../src/core/analysis/measurement-jobs.ts");
  const { parseWorkflow } = await import("../../src/core/workflow/parse.ts");
  const { verifiedJobSignature } = await import("../../src/core/analysis/run-comparison.ts");
  const text = [
    "on: push", "jobs:", "  check:", "    name: Verify ${{ matrix.node }}", "    runs-on: ubuntu-latest",
    "    strategy:", "      matrix:", "        node: [20, 22]", "    steps:",
    "      - uses: actions/setup-node@v4", "      - uses: actions/cache@v4", "        id: deps",
    "      - name: exact hit", "        if: steps.deps.outputs.cache-hit == 'true'", "        run: echo hit",
    "      - name: full miss", "        if: steps.deps.outputs.cache-hit == ''", "        run: echo miss",
    "      - name: partial hit", "        if: steps.deps.outputs.cache-hit == 'false'", "        run: echo partial",
    "      - run: npm ci",
  ].join("\n");
  const before = parseWorkflow(workflow, text), after = parseWorkflow(workflow, text.replace("Verify", "Validation"));
  const attribute = (definition: typeof before, name: string, state: "warm" | "cold" | "unknown", install: number) => attributeMeasurementJobs(definition, [{
    name, labels: ["ubuntu-latest"], seconds: 100, steps: [
      { name: "Run actions/setup-node@v4", seconds: 5, conclusion: "success" },
      { name: "Run actions/cache@v4", seconds: 7, conclusion: "success" },
      { name: "exact hit", seconds: 0, conclusion: state === "warm" ? "success" : "skipped" },
      { name: "full miss", seconds: 0, conclusion: state === "cold" ? "success" : "skipped" },
      { name: "partial hit", seconds: 0, conclusion: state === "unknown" ? "success" : "skipped" },
      { name: "Run npm ci", seconds: install, conclusion: "success" },
      { name: "Post Run actions/cache@v4", seconds: 9, conclusion: "success" },
    ],
  }]).jobs;
  const warm = attribute(before, "Verify 20", "warm", 20);
  const cold = attribute(after, "Validation 20", "cold", 30);
  const partial = attribute(after, "Validation 20", "unknown", 25);
  assert.deepEqual(warm[0]!.cacheTiming, { manager: "npm", directory: ".", state: "warm", setupSeconds: 5, installSeconds: 20, cacheSeconds: 16, restoreSeconds: 7, saveSeconds: 9 });
  assert.equal(cold[0]!.cacheTiming?.state, "cold");
  assert.equal(partial[0]!.cacheTiming?.state, "unknown");
  assert.equal(verifiedJobSignature(warm), verifiedJobSignature(cold));
  assert.notEqual(verifiedJobSignature(warm), verifiedJobSignature(attribute(after, "Validation 22", "cold", 30)));
  assert.equal(verifiedJobSignature([warm[0]!, { ...warm[0]!, labels: ["windows-latest"] }]), null);
  assert.equal(verifiedJobSignature(attribute(after, "Verify 20", "cold", 30)), null);

  const sample = (id: number, jobs: typeof warm) => ({ id, attempt: 1, conclusion: "success",
    workflowHash: id === 1 ? change.before.hash : change.after.hash,
    observation: { id, attempt: 1, repository: "owner/repo", workflow, branch: "main", event: "push", sha: String(id), jobs } });
  const effect = measureChangeEffect(change, [sample(1, warm)], [sample(2, cold), sample(3, partial)]);
  assert.equal(effect.comparable, true);
  assert.equal(effect.cache[0]!.jobName, "Verify 20");
  assert.equal(effect.cache[0]!.before.warm.medianTotalSeconds, 41);
  assert.equal(effect.cache[0]!.after.cold.medianTotalSeconds, 51);
  assert.equal(effect.cache[0]!.after.unknown.medianTotalSeconds, 46);
  assert.equal(effect.cache[0]!.after.medianTotalSeconds, 48.5);
  const [warmState, coldState, unknownState] = effect.cache[0]!.states;
  assert.equal(warmState?.before.medianRestoreSeconds, 7);
  assert.equal(warmState?.before.medianSaveSeconds, 9);
  assert.equal(warmState?.before.medianInstallSeconds, 20);
  assert.equal(warmState?.reductionSeconds, null);
  assert.equal(coldState?.after.medianInstallSeconds, 30);
  assert.equal(unknownState?.after.medianTotalSeconds, 46);
  assert.equal(unknownState?.reductionSeconds, null);

  const matched = measureChangeEffect(change, [sample(1, warm), { ...sample(4, partial), workflowHash: change.before.hash }], [
    sample(2, attribute(after, "Validation 20", "warm", 14)), sample(3, partial),
  ]);
  assert.equal(matched.cache[0]?.states[0]?.reductionSeconds, 6);
  assert.equal(matched.cache[0]?.states[2]?.reductionSeconds, null, "unverified states never produce a comparison");
});

test("manual measurements preserve exploration and block known reversed time order", async () => {
  const report = await collectChangeEffect("owner/repo", change, [1], [2], { runner: api().runner });
  assert.equal(report.comparisonStatus, "exploratory");
  assert.equal(report.observedMedianReductionSeconds, 10);
  assert.deepEqual(report.criticalPathScenario, { status: "unavailable", reason: "VERIFIED_TRANSITION_REQUIRED" });
  assert.ok(report.warnings.includes("EXPLORATORY_NO_VERIFIED_TRANSITION"));
  const reversed = await collectChangeEffect("owner/repo", change, [1], [2], { runner: api({ reverse: true }).runner });
  assert.equal(reversed.comparisonStatus, "blocked");
  assert.ok(reversed.blockers.includes("CHANGE_RUN_ORDER_UNVERIFIABLE"));
  assert.equal(reversed.observedMedianReductionSeconds, null);
});

test("median confidence uses independent run counts, retains outliers and withholds duplicate-commit intervals", () => {
  const scope = { event: "push" as const, branch: "main", pullRequest: null };
  const jobs = [{ workflowIdentity: "check", name: "check", labels: ["ubuntu-latest"], seconds: 0, steps: [] }];
  const graph = {ordered:[{key:"check",needs:[],legs:["check"]}]};
  const compute = (n: number, duplicate = false, recent = 40, initial = 40,
    scope: import("../../src/core/analysis/change-transition.ts").SampleScope = { event: "push", branch: "main", pullRequest: null }) => {
    const phase = (before: boolean) => Array.from({ length: n }, (_, i) => {
      const id = (before ? 1 : 101) + i;
      const headSha = (duplicate ? "1" : id.toString(16)).padStart(40, "0");
      const createdAt = new Date(Date.parse(change.updatedAt) + 60000 * (before ? i - n : i + 1)).toISOString();
      const seconds = before ? (i === n - 1 ? 200 : 60) : i < n / 2 ? initial : recent;
      return { id, attempt: 1, conclusion: "success", createdAt, headSha, scope,
        workflowHash: before ? change.before.hash : change.after.hash,
        observation: { id, attempt: 1, repository: "owner/repo", workflow, ...scope, sha: headSha, timing:{graph,startedAt:createdAt}, jobs: [{ ...jobs[0]!, seconds }] } };
    });
    const before = phase(true), after = phase(false);
    const witness = ({ id, attempt, conclusion, createdAt, headSha }: typeof before[number]) => ({ id, attempt, conclusion, createdAt, headSha });
    const selection = { before: before.map(witness), after: after.map(witness), jobDigest: verifiedJobDigest(jobs)!,
      transition: { changeId: change.changeId, planDigest: change.planDigest, appliedAt: new Date(change.updatedAt).toISOString(),
        historyReportId: null, scope, historyFrom: before[0]!.createdAt, historyThrough: after[n - 1]!.createdAt,
        beforeFrom: before[0]!.createdAt, lastBefore: { id: String(n), createdAt: before[n - 1]!.createdAt },
        firstAfter: { id: "101", createdAt: after[0]!.createdAt } } };
    return measureChangeEffect(change, before, after, "recommended", { ...selection, proposalId: sampleProposalId(selection) });
  };
  const six = compute(6), baseline = compute(7), more = compute(8);
  assert.ok(baseline.verified);
  assert.equal(measurementTask(undefined, six.verified, false).stage, "collect");
  assert.equal(measurementTask(undefined, compute(7, true).verified, false).readinessReason, "DISTINCT_COMMITS_REQUIRED");
  assert.equal(measurementTask(undefined, baseline.verified, false).stage, "ready");
  assert.equal(measurementTask(six, baseline.verified, false).stage, "remeasure");
  assert.equal(measurementTask(baseline, { ...baseline.verified, proposalId: "sha256:" + "a".repeat(64) }, false).stage, "monitor");
  assert.equal(measurementTask({ ...baseline, selection: "manual" }, more.verified, false).readinessReason, "MANUAL");
  assert.equal(measurementTask(baseline, baseline.verified, true).stage, "review");
  assert.equal(measurementTask(baseline, more.verified, true).stage, "remeasure");
  assert.equal(measurementTask(more, baseline.verified, false).readinessReason, "OLDER_HISTORY");
  assert.equal(measurementTask(baseline, { ...baseline.verified, jobDigest: "changed" }, false).readinessReason, "SCOPE_CHANGED");
  assert.equal(compute(6).confidence.reason, "SEVEN_TIMINGS_PER_PHASE_REQUIRED");
  assert.equal(compute(7, true).confidence.reason, "DISTINCT_COMMITS_REQUIRED");
  assert.equal(timingDrift(compute(6)), null);
  assert.equal(timingDrift(compute(7, true)), null);
  assert.equal(timingDrift(compute(7, false, 49))?.degraded, false);
  assert.deepEqual(timingDrift(compute(7, false, 50)), { before: 60, initial: 40, recent: 50,
    earlyIds: [101,102,103], recentIds: [105,106,107], degraded: true });
  assert.equal(timingDrift(compute(7, false, 62.399, 52))?.degraded, false);
  assert.equal(timingDrift(compute(7, false, 62.4, 52))?.degraded, true);
  assert.equal(timingDrift(compute(7, false, 49.999, 40))?.degraded, false);
  const seven = compute(7).confidence;
  assert.equal(seven.matchingPairs, 49);
  assert.deepEqual(seven.before?.outlierRunIds, [7]);
  assert.equal(seven.medianReductionInterval?.lowerSeconds, 20);
  assert.equal(seven.medianReductionInterval?.upperSeconds, 160);
  const full = compute(20);
  const forecast: Forecast = {version:1,bindingId:change.bindingId,workflow:change.workflowPath,generatedAt:"2026-10-24T20:00:00Z",
    through:"2026-10-24T19:00:00Z",changes:[{job:"check",reducePercent:25}],excluded:0,exclusions:{},model:"test",
    scenarios:[{...scope,workflowHash:change.before.hash,jobDigest:full.verified!.jobDigest,topology:timingTopologyKey(graph),
      scope:"scope", samples:20,criticalRuns:20,baselineSeconds:60,projectedSeconds:45,slowestLegs:["check"],choices:[],
      targets:[0],completionReductionSeconds:15,runnerReductionSeconds:15,
      recommended:{latency:{targets:[0],completionReductionSeconds:15,runnerReductionSeconds:15},runner:{targets:[0],completionReductionSeconds:15,runnerReductionSeconds:15}}}]};
  assert.equal(compareForecast(forecast,change,full,["check"]).errorSeconds,5);
  const pr = { event: "pull_request" as const, branch: "feature", pullRequest: 42, baseBranch: "main" };
  const measured = compute(20, false, 40, 40, pr);
  const main = { ...forecast.scenarios[0]!, ...pr };
  const release = { ...main, baseBranch: "release", runnerReductionSeconds: 3 };
  assert.equal(compareForecast({ ...forecast, scenarios: [release, main] }, change, measured, ["check"]).errorSeconds, 5);
  assert.throws(() => compareForecast({ ...forecast, scenarios: [release] }, change, measured, ["check"]),
    /FORECAST_ENVIRONMENT_MISMATCH/);
  assert.throws(()=>compareForecast({...forecast,generatedAt:change.updatedAt},change,full,["check"]));
  assert.throws(()=>compareForecast(forecast,change,full,["other"]));
  assert.equal(full.confidence.medianReductionInterval?.upperSeconds, 20);
  assert.deepEqual(savedMeasurementOf(change, { measuredAt: change.updatedAt, bindingId: change.bindingId, effect: full })?.effect, full);
});
