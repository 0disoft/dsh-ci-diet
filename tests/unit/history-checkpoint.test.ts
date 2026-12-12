import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GhRunner } from "../../src/adapters/github/transport.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { syncRepositoryHistory } from "../../src/core/history/sync.ts";
import { PatchStore } from "../../src/core/patch/store.ts";

const NOW = new Date("2026-10-20T00:00:00Z");
const WORKFLOW = "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
const FILENAME = ".github/workflows/check.yml";
const sha = (id: number) => id.toString(16).padStart(40, "0");

function workflowRun(id: number, attempt = 1) {
  return { id, path: FILENAME, workflow_id: 1, name: "CI", event: "push", head_sha: sha(id), head_branch: "main",
    created_at: "2026-10-19T20:00:00Z", run_attempt: attempt, status: "completed", conclusion: "success", pull_requests: [] };
}

function github(runs: readonly ReturnType<typeof workflowRun>[], options: { repositoryId?: number; stop?: (path: string) => void; shortRun?: number } = {}) {
  const calls: string[] = [];
  const jobs: string[] = [];
  const runner: GhRunner = async (argv) => {
    if (argv[0] === "--version") return { exitCode: 0, stdout: "gh version 2.90.0\n", stderr: "" };
    const path = new URL(argv.at(-1)!, "https://api.github.com").pathname;
    calls.push(path);
    options.stop?.(path);
    let body: unknown;
    const job = /\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(path);
    if (path === "/repos/owner/repo") body = { id: options.repositoryId ?? 11, full_name: "owner/repo", default_branch: "main" };
    else if (path.endsWith("/actions/workflows")) body = { total_count: 1, workflows: [{ id: 1, name: "CI", path: FILENAME, state: "active" }] };
    else if (path.endsWith("/actions/runs")) body = { total_count: runs.length, workflow_runs: runs };
    else if (path.includes("/contents/")) body = { type: "file", path: FILENAME, encoding: "base64", content: Buffer.from(WORKFLOW).toString("base64") };
    else if (job !== null) {
      const id = Number(job[1]);
      const attempt = Number(job[2]);
      jobs.push(id + ":" + attempt);
      body = { total_count: options.shortRun === id ? 2 : 1, jobs: [{ id: id * 10 + attempt, status: "completed", conclusion: "success", name: "check",
        started_at: "2026-10-19T20:00:15Z", completed_at: "2026-10-19T20:02:00Z", labels: ["ubuntu-latest"] }] };
    } else assert.fail("unexpected GET " + path);
    return { exitCode: 0, stdout: "HTTP/2 200 OK\r\n\r\n" + JSON.stringify(body), stderr: "" };
  };
  return { runner, calls, jobs };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-checkpoint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  // Use a newly opened instance each time to verify on-disk reuse across calls.
  const checkpoint = (workspace = root) => new PatchStore(state, DEFAULT_CONFIG.storage).syncCheckpoint(workspace, "OWNER/repo", 30);
  const base = { owner: "owner", repo: "repo", enabledRules: ["CD005"], config: DEFAULT_CONFIG, now: NOW };
  return { root, state, checkpoint, base };
}

test("100 completed runs reuse on-disk evidence and spend at least 40% fewer GETs", async (t) => {
  const f = fixture(t);
  const runs = Array.from({ length: 100 }, (_, index) => workflowRun(index + 100));
  const first = github(runs);
  const baseline = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: first.runner });
  const second = github(runs);
  const repeated = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: second.runner });

  assert.equal(baseline.history.runs.length, 100);
  assert.equal(baseline.history.coverage.history.status, "complete");
  assert.equal(baseline.history.coverage.workflowDefinitions.status, "complete");
  assert.deepEqual(repeated.history, baseline.history);
  assert.deepEqual(repeated.reused, { attempts: 100, definitions: 100, commits: 0 });
  assert.ok(second.calls.length / first.calls.length <= 0.6);
  assert.ok(second.calls.includes("/repos/owner/repo/actions/runs"));
  assert.equal(repeated.budget.used, second.calls.length);
  t.diagnostic(first.calls.length + " → " + second.calls.length + " GETs");
});

test("a newer run and an older rerun re-list the window and fetch only new job attempts", async (t) => {
  const f = fixture(t);
  const start = github([workflowRun(100), workflowRun(101)]);
  await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: start.runner });
  const current = [workflowRun(102), workflowRun(100, 2), workflowRun(101)];
  const next = github(current);
  const restored = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: next.runner });
  const fresh = await syncRepositoryHistory({ ...f.base, runner: github(current).runner });
  assert.deepEqual([...next.jobs].sort(), ["100:2", "102:1"]);
  assert.deepEqual(restored.reused, { attempts: 2, definitions: 2, commits: 0 });
  assert.deepEqual(restored.history, fresh.history);
});

test("cancellation saves completed work for retry without publishing a history or report", async (t) => {
  const f = fixture(t);
  const runs = [workflowRun(100), workflowRun(101)];
  const controller = new AbortController();
  const first = github(runs, { stop: (path) => {
    if (path.endsWith("/101/attempts/1/jobs")) controller.abort(new Error("interrupted fixture"));
  } });
  const base = { ...f.base, config: { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, concurrentRequests: 1 } } };
  await assert.rejects(syncRepositoryHistory({ ...base, checkpoint: f.checkpoint(), runner: first.runner, signal: controller.signal }), /interrupted fixture/);
  assert.equal(f.checkpoint().read("11", NOW).filter((item) => item.kind === "jobs").length, 1);
  assert.equal(existsSync(join(f.state, "snapshots", "current")), false);
  const next = github(runs);
  const restored = await syncRepositoryHistory({ ...base, checkpoint: f.checkpoint(), runner: next.runner });
  assert.deepEqual(next.jobs, ["101:1"]);
  assert.deepEqual(restored.history, (await syncRepositoryHistory({ ...base, runner: github(runs).runner })).history);
});

test("an incomplete attempt, another workspace and a replacement repository cannot reuse the wrong evidence", async (t) => {
  const f = fixture(t);
  const runs = [workflowRun(100), workflowRun(101)];
  const first = github(runs, { shortRun: 101 });
  const partial = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: first.runner });
  assert.equal(partial.history.coverage.history.status, "partial");

  const second = github(runs);
  const repaired = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: second.runner });
  assert.deepEqual(second.jobs, ["101:1"]);
  assert.equal(repaired.history.coverage.history.status, "complete");

  const moved = github(runs);
  const otherWorkspace = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(join(f.root, "other")), runner: moved.runner });
  assert.deepEqual(otherWorkspace.reused, { attempts: 0, definitions: 0, commits: 0 });

  const replacement = github(runs, { repositoryId: 12 });
  const changedRepo = await syncRepositoryHistory({ ...f.base, checkpoint: f.checkpoint(), runner: replacement.runner });
  assert.deepEqual(changedRepo.reused, { attempts: 0, definitions: 0, commits: 0 });
  assert.equal(changedRepo.history.repositoryId, "12");
});

test("rolling discovery replaces the overlap, covers open runs and reconciles older changes daily", async t => {
  const f = fixture(t);
  const config = { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, maxRuns: 500, maxRequests: 700,
    quotas: { ...DEFAULT_CONFIG.history.quotas, jobs: 520 } } };
  const stamp = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
  const make = (id: number, minutes: number) => ({ ...workflowRun(id), head_sha: sha(1), created_at: stamp(minutes) });
  let rows = Array.from({ length: 350 }, (_, n) => make(400 - n, -n));
  rows[75]!.status = "in_progress";
  const sync = async (minutes: number, cold = false, fullListing = false) => {
    const mock = github(rows);
    const starts: string[] = [];
    const runner: GhRunner = async args => {
      const url = new URL(args.at(-1)!, "https://api.github.com");
      if (!url.pathname.endsWith("/actions/runs")) return mock.runner(args);
      const [from, to] = url.searchParams.get("created")!.split("..");
      starts.push(from!);
      const selected = rows.filter(row => Date.parse(row.created_at) >= Date.parse(from!) && Date.parse(row.created_at) <= Date.parse(to!));
      const offset = (Number(url.searchParams.get("page")) - 1) * 100;
      const link = selected.length > offset + 100 ? 'Link: <next>; rel="next"\r\n' : "";
      return { exitCode: 0, stderr: "", stdout: "HTTP/2 200 OK\r\n" + link + "\r\n" +
        JSON.stringify({ total_count: selected.length, workflow_runs: selected.slice(offset, offset + 100) }) };
    };
    const store = f.checkpoint();
    const checkpoint = fullListing ? { ...store, read: (id: string, now: Date) =>
      store.read(id, now).filter(item => item.kind !== "run-index"), merge: () => {} } : store;
    const result = await syncRepositoryHistory({ ...f.base, config, runner, now: new Date(stamp(minutes)),
      checkpoint: cold ? undefined : checkpoint });
    assert.equal(result.history.coverage.history.status, "complete");
    return { ...result, starts };
  };
  const initial = await sync(0);
  assert.equal(initial.starts.length, 4);
  rows[75]!.status = "completed";
  rows[3]!.run_attempt++;
  rows.splice(5, 1);
  rows.splice(9, 0, make(700, -9.5));
  rows.unshift(make(800, 1));
  const delta = await sync(5);
  assert.deepEqual(delta.starts, [stamp(-75).replace(".000Z", "Z")]);
  assert.equal(delta.reusedRuns, 274);
  assert.deepEqual(delta.history, (await sync(5, true)).history);
  const warmFull = await sync(10, false, true);
  const warm = await sync(10);
  assert.deepEqual(warm.history, warmFull.history);
  assert.ok(warm.budget.used <= warmFull.budget.used * 0.6);
  t.diagnostic("warm discovery: " + warmFull.budget.used + " → " + warm.budget.used + " GETs");
  rows.splice(300, 1);
  rows[200]!.run_attempt++;
  const full = await sync(1440);
  assert.equal(full.reusedRuns, 0);
  assert.deepEqual(full.history, (await sync(1440, true)).history);
});
