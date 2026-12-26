import { ReviewService } from "../../src/dsh/host/review.ts";
import { defaultPluginSettings, engineSettingsOf } from "../../src/core/config/plugin-settings.ts";
import { portfolioReview } from "../../src/core/portfolio/review.ts";
import { buildDigest, renderDigest } from "../../src/core/report/digest.ts";
import { digestWindow } from "../../src/cli/digest.ts";
import { measureChangeEffect } from "../../src/core/analysis/change-effect.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GhRunner } from "../../src/adapters/github/transport.ts";
import { executeCli } from "../../src/cli/index.ts";
import { collectPortfolio } from "../../src/cli/portfolio.ts";
import { previewPortfolioCollection, readPortfolioCollection, runPortfolioCollection } from "../../src/core/portfolio/collect.ts";
import { collectionId, loadPortfolioProfile, portfolioProfile, previousPortfolioWindow } from "../../src/core/portfolio/profile.ts";
import { comparePortfolioPeriods } from "../../src/core/portfolio/comparison.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { renderPortfolio } from "../../src/core/report/portfolio.ts";

const NOW = new Date("2026-12-10T00:00:00Z");
const WORKFLOW = "name: CI\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
const FILENAME = ".github/workflows/ci.yml";
const stamp = (seconds: number) => new Date(Date.UTC(2026, 11, 9, 12, 0, seconds)).toISOString();

function testCheckouts(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-portfolio-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = (folder: string, repository = folder) => {
    const dir = join(root, folder);
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/" + repository + ".git"], { cwd: dir });
    writeFileSync(join(dir, FILENAME), WORKFLOW);
    return realpathSync(dir);
  };
  const config = { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, additionalRetries: 0 } };
  return { root, checkout, options: { stateDir: join(root, "state"), config, now: NOW, enabledRules: ["CD004"] as const } };
}

const REPOS = {
  one: { id: 1, runs: [{ id: 1, queue: 5, work: 30 }] },
  two: { id: 2, runs: [{ id: 2, queue: 20, work: 60 }, { id: 3, queue: 40, work: 90 }] },
  three: { id: 5, runs: [{ id: 5, queue: 12, work: 80 }] },
  partial: { id: 3, runs: [{ id: 4, queue: 1, work: 100 }] },
};

function github(unknownSkuFor?: string, catalog: Readonly<Record<string,
  { readonly id: number; readonly runs: readonly { readonly id: number; readonly queue: number; readonly work: number }[] }>> = REPOS,
  date = stamp) {
  const calls: URL[] = [];
  const runner: GhRunner = async (argv) => {
    if (argv[0] === "--version") return { exitCode: 0, stdout: "gh version 2.90.0\n", stderr: "" };
    const url = new URL(argv.at(-1)!, "https://api.github.com");
    calls.push(url);
    assert.ok(argv.includes("GET"));
    const [, , owner, name] = url.pathname.split("/");
    const repository = catalog[name ?? ""];
    if (repository === undefined) return { exitCode: 1, stdout: 'HTTP/2 404 Not Found\r\n\r\n{"message":"Not Found"}', stderr: "" };
    let response: unknown;
    if (url.pathname === "/repos/" + owner + "/" + name) response = { id: repository.id, full_name: "owner/" + name, default_branch: "main" };
    else if (url.pathname.endsWith("/rules/branches/main")) response = [];
    else if (url.pathname.endsWith("/branches/main/protection")) response = { required_status_checks: null };
    else if (url.pathname.endsWith("/actions/workflows")) {
      response = { total_count: 1, workflows: [{ id: 1, name: "CI", path: FILENAME, state: "active" }] };
    } else if (url.pathname.endsWith("/actions/runs")) {
      response = { total_count: repository.runs.length, workflow_runs: repository.runs.map(({ id, queue }) => ({
        id, workflow_id: 1, name: "CI", path: FILENAME, head_sha: id.toString(16).padStart(40, "0"), head_branch: "main",
        event: "push", created_at: date(0), run_started_at: date(queue), run_attempt: 1, status: "completed",
        conclusion: "success", pull_requests: [],
      })) };
    } else if (url.pathname.includes("/contents/")) {
      response = { type: "file", path: FILENAME, encoding: "base64", content: Buffer.from(WORKFLOW).toString("base64") };
    } else if (url.pathname.endsWith("/jobs")) {
      const id = Number(/\/runs\/(\d+)\/attempts\/1\/jobs$/.exec(url.pathname)?.[1]);
      const run = repository.runs.find(({ id: number }) => id === number)!;
      response = { total_count: name === "partial" ? 2 : 1, jobs: [{ id: id * 100, name: "check",
        status: "completed", conclusion: "success", started_at: date(run.queue), completed_at: date(run.queue + run.work),
        labels: [name === unknownSkuFor ? "custom-runner" : "ubuntu-latest"], runner_name: "hosted" }] };
    } else assert.fail("unexpected GET " + url.pathname);
    return { exitCode: 0, stdout: "HTTP/2 200 OK\r\n\r\n" + JSON.stringify(response), stderr: "" };
  };
  return { runner, calls };
}

test("portfolio sync freezes one window, retains per-repo budgets and pools verified timings", async (t) => {
  const env = testCheckouts(t);
  const one = env.checkout("one"), two = env.checkout("two"), duplicate = env.checkout("copy", "one");
  const partial = env.checkout("partial"), broken = env.checkout("broken");
  const mock = github();
  const report = await collectPortfolio({ ...env.options, paths: [broken, one, duplicate, two, partial], network: true, runner: mock.runner });
  assert.equal(report.complete, false);
  assert.deepEqual([...new Set(mock.calls.filter((url) => url.pathname.endsWith("/actions/runs")).map((url) => url.searchParams.get("created")))],
    ["2026-12-03T00:00:00Z..2026-12-10T00:00:00Z"]);
  assert.equal(mock.calls.filter((url) => url.pathname === "/repos/owner/one").length, 1);
  assert.equal(report.totals.observedRunnerSeconds.value, 180);
  assert.deepEqual(report.totals.observedRunnerSeconds.included, ["owner/one", "owner/two"]);
  assert.equal(report.timings.queueSeconds.value, 20, "pool the three run observations rather than averaging repo medians");
  assert.equal(report.timings.queueSeconds.observedRuns, 3);
  assert.equal(report.timings.criticalPathWorkSeconds.value, 60);
  const failed = report.repositories.find(({ repository }) => repository === "owner/broken")!;
  assert.equal(failed.requestBudget?.dispatchAttempts, 1);
  assert.equal(failed.metrics, null);
  assert.ok(report.repositories.find((row) => row.checkout === duplicate)?.comparisonBlockers.includes("DUPLICATE_REPOSITORY"));
  const limited = report.repositories.find(({ repository }) => repository === "owner/partial")!;
  assert.ok(limited.comparisonBlockers.includes("INCOMPLETE_HISTORY"));
  assert.equal(limited.metrics?.observedRunnerSeconds.value, 100);
  assert.match(renderPortfolio(report, "html"), /INCOMPLETE_HISTORY/);

  const offline = await collectPortfolio({ ...env.options, paths: [one, two, partial], network: false,
    runner: async () => assert.fail("offline report contacted GitHub") });
  assert.equal(offline.totals.observedRunnerSeconds.value, 180);
  assert.equal(offline.repositories.find(({ repository }) => repository === "owner/two")?.requestBudget?.dispatchAttempts, 7);
  const refreshedAt = new Date(NOW.getTime() + 60_000);
  const refreshed = await collectPortfolio({ ...env.options, now: refreshedAt, paths: [one], network: true, runner: mock.runner });
  const common = await collectPortfolio({ ...env.options, now: refreshedAt, paths: [two, one], network: false });
  assert.deepEqual(common.window, report.window);
  assert.equal(common.totals.observedRunnerSeconds.value, 180);
  assert.deepEqual(common.windowSelection.alternatives.map(({ repositories }) => repositories), [1]);
  const mismatched = await collectPortfolio({ ...env.options, now: refreshedAt, paths: [two, one],
    network: false, window: refreshed.window! });
  assert.equal(mismatched.totals.observedRunnerSeconds.value, 30);
  assert.deepEqual(mismatched.repositories.find(({ repository }) => repository === "owner/two")?.comparisonBlockers, ["WINDOW_MISMATCH"]);
});

test("portfolio CLI reports a missing snapshot without creating a local store", async (t) => {
  const env = testCheckouts(t);
  const checkout = env.checkout("one");
  let stdout = "", stderr = "";
  const code = await executeCli(["portfolio", "--checkout", checkout, "--state-dir", env.options.stateDir, "--json", "--require-complete"], {
    cwd: env.root, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
  });
  assert.equal(code, 3, stderr);
  assert.equal(JSON.parse(stdout).repositories[0].repository, "owner/one");
  assert.deepEqual(JSON.parse(stdout).repositories[0].comparisonBlockers, ["HISTORY_NOT_FOUND"]);
  assert.equal(existsSync(env.options.stateDir), false);
});

test("portfolio keeps unknown costs and differing rule scopes out of savings totals", async (t) => {
  const env = testCheckouts(t);
  const one = env.checkout("one"), two = env.checkout("two");
  const mock = github("two");
  const synced = await collectPortfolio({ ...env.options, paths: [one, two], network: true, runner: mock.runner });
  assert.equal(synced.totals.observedRunnerSeconds.value, 180);
  assert.equal(synced.totals.listPriceUsd.value, "0.000000");
  assert.deepEqual(synced.totals.listPriceUsd.included, ["owner/one"]);
  assert.deepEqual(synced.totals.listPriceUsd.excluded, [{ repository: "owner/two", reasons: ["METRIC_UNKNOWN"] }]);

  await collectPortfolio({ ...env.options, enabledRules: ["CD006"], paths: [two], network: true, runner: mock.runner });
  const offline = await collectPortfolio({ ...env.options, paths: [two, one], network: false });
  assert.equal(offline.totals.observedRunnerSeconds.value, 180);
  assert.deepEqual(offline.totals.candidateRemovableSeconds.included, ["owner/one"]);
  assert.deepEqual(offline.totals.candidateRemovableSeconds.excluded, [{ repository: "owner/two", reasons: ["RULE_SCOPE_MISMATCH"] }]);
});

test("automatic comparison favors the largest fresh window and marks a stale fallback", async (t) => {
  const env = testCheckouts(t), mock = github();
  const one = env.checkout("one"), two = env.checkout("two"), three = env.checkout("three");
  const early = await collectPortfolio({ ...env.options, paths: [one, two], network: true, runner: mock.runner });
  const now = new Date(NOW.getTime() + 60_000);
  const latest = await collectPortfolio({ ...env.options, now, paths: [three], network: true, runner: mock.runner });
  const paths = [three, two, one];
  const automatic = await collectPortfolio({ ...env.options, paths, now, network: false });
  assert.deepEqual(automatic.window, early.window);
  assert.equal(automatic.windowSelection.fresh, true);
  assert.equal(automatic.windowSelection.completeRepositories, 2);
  assert.deepEqual(automatic.totals.observedRunnerSeconds, { value: 180, included: ["owner/one", "owner/two"],
    excluded: [{ repository: "owner/three", reasons: ["WINDOW_MISMATCH"] }] });
  const later = new Date(NOW.getTime() + 24 * 3_600_000 + 30_000);
  const fresh = await collectPortfolio({ ...env.options, paths, now: later, network: false });
  assert.deepEqual(fresh.window, latest.window);
  assert.deepEqual(fresh.totals.observedRunnerSeconds.included, ["owner/three"]);
  const onlyStale = await collectPortfolio({ ...env.options, paths, now: new Date(later.getTime() + 60_000), network: false });
  assert.deepEqual(onlyStale.window, early.window);
  assert.equal(onlyStale.windowSelection.fresh, false);
  assert.equal(onlyStale.complete, false);

  const pinned = await collectPortfolio({ ...env.options, paths, now: later, network: false, window: automatic.window! });
  assert.deepEqual(pinned.totals, automatic.totals);
  assert.deepEqual(pinned.timings, automatic.timings);
  assert.equal(pinned.windowSelection.mode, "explicit");
  assert.equal(pinned.windowSelection.fresh, false);
  assert.equal(renderPortfolio(pinned, "text").includes("NO_TIMING_SAMPLES"), false);
});

test("historical refresh sends exact bounds and retains evidence without replacing the current report", async (t) => {
  const env = testCheckouts(t), mock = github();
  const one = env.checkout("one"), two = env.checkout("two");
  const paths = [one, two], store = new PatchStore(env.options.stateDir);
  const latest = await collectPortfolio({ ...env.options, paths, network: true, runner: mock.runner });
  const window = { from: "2026-12-08T14:00:00.000Z", to: "2026-12-09T23:00:00.000Z" };
  const historical = await collectPortfolio({ ...env.options, paths, window, network: true, runner: mock.runner });
  assert.deepEqual(historical.window, window);
  const cuts = mock.calls.filter((url) => url.pathname.endsWith("/actions/runs")).slice(-2);
  assert.deepEqual(cuts.map((url) => url.searchParams.get("created")),
    ["2026-12-08T14:00:00Z..2026-12-09T23:00:00Z", "2026-12-08T14:00:00Z..2026-12-09T23:00:00Z"]);
  assert.deepEqual(historical.comparison.ruleVersions, [{ ruleId: "CD004", ruleVersion: "0.1.0" }]);
  assert.equal(historical.comparison.collectionScope?.runTimeField, "created_at");
  assert.ok(historical.comparison.pricingSnapshot?.id);
  for (const row of latest.repositories) assert.equal(store.readHistoryEvidence(row.bindingId!)?.report.reportId, row.reportId);

  let stdout = "", stderr = "";
  const code = await executeCli(["portfolio", "--checkout", one, "--checkout", two, "--state-dir", env.options.stateDir, "--json",
    "--from", "2026-12-08T23:00:00+09:00", "--to", window.to, "--require-complete"], {
    cwd: env.root, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } }, clock: { now: () => NOW },
  });
  assert.equal(code, 0, stderr);
  const replayed = JSON.parse(stdout);
  assert.deepEqual(replayed.totals, historical.totals);
  assert.deepEqual(replayed.repositories.map(({ reportId }: { reportId: string }) => reportId), historical.repositories.map(({ reportId }) => reportId));
  assert.deepEqual(replayed.comparison, historical.comparison);
});

test("a fixed collection rejects response runs outside the window before fetching jobs", async (t) => {
  const env = testCheckouts(t), mock = github();
  const one = env.checkout("one");
  const window = { from: "2026-12-09T18:00:00.000Z", to: "2026-12-10T00:00:00.000Z" };
  const report = await collectPortfolio({ ...env.options, paths: [one], window, network: true, runner: mock.runner });
  assert.equal(report.complete, false);
  assert.equal(report.repositories[0]?.runCount, 0);
  assert.ok(report.repositories[0]?.coverage?.history.reasons.includes("RUN_OUTSIDE_REQUESTED_WINDOW"));
  assert.equal(mock.calls.some((url) => url.pathname.endsWith("/jobs")), false);
});

test("portfolio reads a legacy window with unavailable collection limits", async (t) => {
  const env = testCheckouts(t), mock = github();
  const one = env.checkout("one");
  const synced = await collectPortfolio({ ...env.options, paths: [one], network: true, runner: mock.runner });
  const original = new PatchStore(env.options.stateDir).readHistoryEvidence(synced.repositories[0]!.bindingId!)!;
  const legacyState = join(env.root, "legacy"), store = PatchStore.open(legacyState);
  store.saveBinding(original.binding);
  store.saveReport(original.report);
  store.saveHistory(original.binding.bindingId, { ...original.history, collectionScope: undefined, requestBudget: undefined });
  const legacy = await collectPortfolio({ ...env.options, paths: [one], stateDir: legacyState, window: synced.window!, network: false });
  assert.equal(legacy.repositories[0]?.collectionScope?.scopeEvidence, "legacy");
  assert.equal(legacy.repositories[0]?.collectionScope?.limits, null);
  assert.deepEqual(legacy.totals, synced.totals);
});

test("preview never dispatches or creates state and failed-only holds changed scope and missing evidence", async t => {
  const env = testCheckouts(t), checkout = env.checkout("one");
  const profile = portfolioProfile({ paths: [checkout], config: env.options.config, rules: ["CD004"] });
  const window = digestWindow("weekly", NOW, null);
  const mock = github();
  const options = { ...env.options, profile, window, runner: mock.runner };
  const plan = previewPortfolioCollection(options);
  assert.deepEqual(plan.counts, { refresh: 1, hold: 0, reuse: 0 });
  let output = "";
  const code = await executeCli(["portfolio", "--preview", "--checkout", checkout, "--json",
    "--state-dir", env.options.stateDir, "--request-limit", "3"], {
    clock: { now: () => NOW }, stdout: { write: s => { output += s; } }, stderr: { write: s => assert.fail(s) },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(output).requestCeiling, 3);
  assert.equal(mock.calls.length, 0);
  assert.equal(existsSync(env.options.stateDir), false);
  const { collection } = await runPortfolioCollection(options);
  const store = new PatchStore(env.options.stateDir);
  const retry = { ...env.options, resumeId: collection.id, failedOnly: true, runner: async () => assert.fail("unexpected dispatch") };
  assert.equal(previewPortfolioCollection(retry).counts.reuse, 1);
  const row = collection.rows[0]!;
  assert.ok(row.bindingId && row.candidate?.generationId);
  execFileSync("git", ["remote", "set-url", "origin", "https://github.com/owner/moved.git"], { cwd: checkout });
  const moved = previewPortfolioCollection(retry);
  assert.deepEqual(moved.counts, { reuse: 0, refresh: 0, hold: 1 });
  assert.equal(moved.actions[0]?.reason, "PORTFOLIO_CHECKOUT_SCOPE_CHANGED");
  const held = await runPortfolioCollection(retry);
  assert.equal(held.report.complete, false);
  assert.ok(held.report.repositories[0]?.comparisonBlockers.includes("PORTFOLIO_CHECKOUT_SCOPE_CHANGED"));
  assert.deepEqual(store.portfolio.read(collection.id)?.rows, collection.rows);
  execFileSync("git", ["remote", "set-url", "origin", "https://github.com/owner/one.git"], { cwd: checkout });
  assert.equal(previewPortfolioCollection(retry).counts.reuse, 1);
  rmSync(join(store.root, "snapshots", "generations", row.bindingId, row.candidate.generationId), { recursive: true });
  const missing = previewPortfolioCollection(retry);
  assert.equal(missing.actions[0]?.reason, "SNAPSHOT_UNAVAILABLE");
  assert.equal(missing.counts.hold, 1);
  await runPortfolioCollection(retry);
  store.portfolio.save({ ...collection, rows: [{ checkout, repository: row.repository, state: "failed" }] });
  execFileSync("git", ["remote", "set-url", "origin", "https://github.com/owner/other.git"], { cwd: checkout });
  assert.equal(previewPortfolioCollection(retry).actions[0]?.reason, "PORTFOLIO_CHECKOUT_SCOPE_CHANGED");
  assert.equal((await runPortfolioCollection(retry)).report.collection.requests?.dispatchAttempts, 0);
});

test("50 repositories resume after authentication, rate limiting and cancellation without repeating completed work", async (t) => {
  const env = testCheckouts(t);
  const names = Array.from({ length: 50 }, (_, index) => "repo-" + String(index + 1).padStart(2, "0"));
  const paths = names.map((name) => env.checkout(name));
  const catalog = Object.fromEntries(names.map((name, index) => [name, { id: index + 1,
    runs: [{ id: (index + 1) * 10 + 1, queue: 3, work: 30 }, { id: (index + 1) * 10 + 2, queue: 4, work: 35 }] }]));
  const mock = github(undefined, catalog);
  const config = { ...env.options.config, history: { ...env.options.config.history, concurrentRequests: 1 } };
  const profile = portfolioProfile({ paths, config, rules: ["CD004"], repositoryConcurrency: 4 });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const id = collectionId(profile, window);
  const controller = new AbortController();
  const active = new Set<string>();
  let peak = 0;
  const ratePath = "/repos/owner/repo-03/actions/runs/32/attempts/1/jobs";
  const runner: GhRunner = async (argv, timeout, signal) => {
    if (argv[0] === "--version") return mock.runner(argv, timeout, signal);
    const url = new URL(argv.at(-1)!, "https://api.github.com");
    const repo = url.pathname.split("/")[3]!;
    active.add(repo);
    peak = Math.max(peak, active.size);
    try {
      await new Promise<void>((done) => setImmediate(done));
      if (url.pathname === "/repos/owner/repo-20") controller.abort(new Error("injected cancellation"));
      signal?.throwIfAborted();
      if (url.pathname === "/repos/owner/repo-02") {
        return { exitCode: 1, stdout: 'HTTP/2 401 Unauthorized\r\n\r\n{"message":"Bad credentials"}', stderr: "" };
      }
      if (url.pathname === ratePath) {
        return { exitCode: 1, stdout: 'HTTP/2 429 Too Many Requests\r\nRetry-After: 0\r\n\r\n{"message":"rate limited"}', stderr: "" };
      }
      return await mock.runner(argv, timeout, signal);
    } finally { active.delete(repo); }
  };
  await assert.rejects(runPortfolioCollection({ ...env.options, profile, window, runner, signal: controller.signal }), /injected cancellation/);
  assert.equal(peak, 4);
  assert.equal(active.size, 0);
  const state = new PatchStore(env.options.stateDir);
  const interrupted = readPortfolioCollection(state, id, NOW);
  const done = interrupted.collection.rows.filter((row) => row.state === "complete").map((row) => row.repository);
  assert.ok(done.length >= 10 && done.length < 50, JSON.stringify(interrupted.collection.rows.slice(0, 23).map(({ repository, state, error }) => ({ repository, state, error }))));
  assert.equal(interrupted.collection.rows[1]?.error, "AUTH_REQUIRED");
  assert.equal(interrupted.report.repositories.find((row) => row.repository === "owner/repo-03")?.collectionState, "partial");
  assert.ok(interrupted.report.repositories.find((row) => row.repository === "owner/repo-03")?.coverage?.history
    .missingScopes.some((scope) => scope.reason.includes("RATE_LIMITED")));

  const selected = previewPortfolioCollection({ ...env.options, resumeId: id, failedOnly: true });
  assert.equal(selected.counts.reuse, done.length);
  assert.equal(selected.counts.refresh, interrupted.collection.rows.filter(row => ["failed", "partial"].includes(row.state)).length);
  assert.equal(selected.counts.hold, 50 - done.length - selected.counts.refresh);
  const retry = github(undefined, catalog);
  await runPortfolioCollection({ ...env.options, resumeId: id, failedOnly: true, runner: retry.runner });
  const allowed = new Set(selected.actions.filter(item => item.action === "refresh").map(item => item.repository));
  assert.ok(retry.calls.length);
  for (const url of retry.calls) assert.ok(allowed.has(url.pathname.split("/").slice(2, 4).join("/")));
  const recovery = github(undefined, catalog);
  const resumed = await runPortfolioCollection({ ...env.options, now: new Date(NOW.getTime() + 60_000), resumeId: id, runner: recovery.runner });
  assert.equal(resumed.report.complete, true);
  assert.equal(resumed.report.collection.completed, 50);
  assert.equal(resumed.report.repositories[0]?.metrics?.queueSeconds.value, "3.500");
  assert.equal(resumed.report.timings.queueSeconds.value, 3.5);
  assert.equal(resumed.report.collection.reusedRepositories, done.length + selected.counts.refresh);
  const namespaces = new Set(recovery.calls.map((url) => url.pathname.split("/").slice(2, 4).join("/")));
  for (const repo of done) assert.equal(namespaces.has(repo!), false, "network request for settled " + repo);
  assert.equal(recovery.calls.some((url) => url.pathname === "/repos/owner/repo-03/actions/runs"), false);
  assert.equal(recovery.calls.some((url) => url.pathname === "/repos/owner/repo-03/actions/runs/31/attempts/1/jobs"), false);
  assert.equal(retry.calls.some(url => url.pathname === "/repos/owner/repo-03/actions/runs"), false);
  assert.equal(retry.calls.some(url => url.pathname === "/repos/owner/repo-03/actions/runs/31/attempts/1/jobs"), false);
  assert.ok(retry.calls.some((url) => url.pathname === ratePath));

  const freshMock = github(undefined, catalog);
  const fresh = await runPortfolioCollection({ ...env.options, stateDir: join(env.root, "clean"), profile, window, runner: freshMock.runner });
  assert.equal(fresh.report.complete, true);
  assert.deepEqual(resumed.report.totals, fresh.report.totals);
  assert.deepEqual(resumed.report.timings, fresh.report.timings);
  assert.deepEqual(resumed.report.repositories.map(({ reportId, coverage }) => ({ reportId, coverage })),
    fresh.report.repositories.map(({ reportId, coverage }) => ({ reportId, coverage })));
  const first = resumed.collection.rows[0]!;
  state.portfolio.save({ ...resumed.collection, rows: [{ checkout: first.checkout, repository: first.repository, state: "pending" },
    ...resumed.collection.rows.slice(1)] });
  const recovered = await runPortfolioCollection({ ...env.options, resumeId: id,
    runner: async () => { assert.fail("committed generation should recover without GitHub"); } });
  assert.equal(recovered.report.collection.reusedRepositories, 50);
  assert.equal(recovered.report.repositories[0]?.reportId, fresh.report.repositories[0]?.reportId);
});

test("portfolio cap is shared between parallel repositories and a later invocation can resume with a new cap", async (t) => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: [env.checkout("one"), env.checkout("two")], config: env.options.config,
    rules: ["CD004"], repositoryConcurrency: 2, totalMaxRequests: 5 });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const first = github();
  const limited = await runPortfolioCollection({ ...env.options, profile, window, runner: first.runner });
  assert.equal(limited.report.complete, false);
  assert.equal(first.calls.length, 5);
  assert.deepEqual(limited.report.collection.requests, { limit: 5, dispatchAttempts: 5, remaining: 0 });
  const retry = github();
  const resumed = await runPortfolioCollection({ ...env.options, resumeId: limited.collection.id, requestLimit: 20, runner: retry.runner });
  assert.equal(resumed.report.complete, true);
  assert.equal(resumed.report.collection.requests?.dispatchAttempts, retry.calls.length);
  assert.ok(resumed.report.repositories.every((row) => row.requestBudget!.dispatchAttempts <= row.requestBudget!.limit));
});

test("the CLI reads a declarative profile and compares adjacent saved generations without GitHub", async (t) => {
  const env = testCheckouts(t);
  const one = env.checkout("one");
  const profileFile = join(env.root, "portfolio.json");
  writeFileSync(profileFile, JSON.stringify({ version: 1, checkouts: ["./one"], rules: ["CD004"],
    history: { additionalRetries: 0 }, repositoryConcurrency: 2, totalMaxRequests: 20 }));
  const profile = loadPortfolioProfile(profileFile, DEFAULT_CONFIG);
  assert.deepEqual(profile.paths, [one]);
  const now = new Date("2026-12-11T00:00:00Z");
  const window = { from: NOW.toISOString(), to: now.toISOString() };
  const priorWindow = previousPortfolioWindow(window);
  assert.equal(priorWindow.to, "2026-12-09T23:59:59.000Z");
  const prior = await runPortfolioCollection({ ...env.options, profile, window: priorWindow, runner: github().runner });
  const current = await runPortfolioCollection({ ...env.options, now, profile, window,
    runner: github(undefined, { one: { id: 1, runs: [{ id: 1, queue: 5, work: 90 }] } },
      (seconds) => new Date(Date.UTC(2026, 11, 10, 12, 0, seconds)).toISOString()).runner });
  let stdout = "", stderr = "";
  const code = await executeCli(["portfolio", "--profile", profileFile, "--state-dir", env.options.stateDir, "--from", window.from, "--to", window.to,
    "--compare-previous", "--require-complete", "--json"], { cwd: env.root, clock: { now: () => now },
    stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } });
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.collection.id, current.collection.id);
  assert.equal(report.periodComparison.previousCollectionId, prior.collection.id);
  assert.deepEqual(report.periodComparison.metrics.observedRunnerSeconds,
    { current: 90, previous: 30, change: 60, repositories: ["owner/one"], reason: null });
  assert.match(renderPortfolio(report, "html"), /Previous period/);
  const different = { ...prior.report, repositories: prior.report.repositories.map((row) => ({ ...row, repositoryId: "99" })) };
  assert.equal(comparePortfolioPeriods(current.report, different, priorWindow, prior.collection.id).metrics.observedRunnerSeconds.reason,
    "REPOSITORY_COVERAGE_CHANGED");
  assert.equal(comparePortfolioPeriods(current.report, null, priorWindow, prior.collection.id).metrics.observedRunnerSeconds.reason,
    "PREVIOUS_COLLECTION_UNAVAILABLE");
});

test("a large first repository cannot starve smaller checkouts under a tight cap", async (t) => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: ["two", "one", "three"].map(name => env.checkout(name)),
    config: env.options.config, rules: ["CD004"], repositoryConcurrency: 1, totalMaxRequests: 15 });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const result = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  assert.deepEqual(result.collection.rows.map(row => row.state), ["partial", "complete", "complete"]);
  assert.equal(result.report.collection.requests?.dispatchAttempts, 15);
});

test("200 distinct checkouts share one bounded collection and replay offline", async t => {
  const env = testCheckouts(t);
  const names = Array.from({ length: 200 }, (_, i) => "scale-" + i);
  const paths = names.map(name => env.checkout(name));
  const config = env.options.config;
  assert.throws(() => portfolioProfile({ paths: [...paths, "extra"], config }), /CHECKOUT_LIMIT/);
  const profile = portfolioProfile({ paths, config, rules: ["CD004"], repositoryConcurrency: 8, totalMaxRequests: 1000 });
  const mock = github(undefined, Object.fromEntries(names.map((name, i) => [name,
    { id: i + 1, runs: [{ id: i + 1, queue: 3, work: 30 }] }])));
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const result = await runPortfolioCollection({ ...env.options, profile, window, runner: mock.runner });
  assert.equal(result.report.collection.completed, 200);
  assert.equal(mock.calls.length, 1000);
  const plan = previewPortfolioCollection({ ...env.options, resumeId: result.collection.id, runner: mock.runner });
  assert.deepEqual(plan.counts, { reuse: 200, refresh: 0, hold: 0 });
  assert.equal(plan.requestCeiling, 0);
  assert.equal(mock.calls.length, 1000);
  const replay = await runPortfolioCollection({ ...env.options, resumeId: result.collection.id,
    runner: async () => assert.fail("unnecessary repeat request") });
  assert.equal(replay.report.collection.reusedRepositories, 200);
});

test("adjacent history sizes schedule the smaller repository first and reserve the rest for larger work", async t => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: [env.checkout("two"), env.checkout("one")],
    config: env.options.config, rules: ["CD004"], repositoryConcurrency: 2, totalMaxRequests: 12 });
  const window = { from: "2026-12-09T00:00:01.000Z", to: NOW.toISOString() };
  const prior = github(undefined, REPOS, seconds => stamp(seconds - 86400));
  const first = await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window),
    runner: prior.runner, requestLimit: 20 });
  assert.equal(first.report.collection.completed, 2);
  const next = github();
  const second = await runPortfolioCollection({ ...env.options, profile, window, runner: next.runner });
  assert.equal(next.calls[0]?.pathname, "/repos/owner/one");
  assert.deepEqual(second.collection.rows.map(row => row.budget?.limit), [7, 5]);
  assert.equal(second.report.collection.completed, 2);
});

test("billing portfolio compares exact net USD across pinned collections without counting aliases or missing rows", async t => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: [env.checkout("one"), env.checkout("alias", "one"), env.checkout("two")],
    config: env.options.config, rules: ["CD004"] });
  const window = { from: "2026-12-09T00:00:00.000Z", to: "2026-12-09T23:59:59.000Z" };
  const before = await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window),
    runner: github(undefined, REPOS, s => stamp(s - 86400)).runner });
  const after = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  const store = PatchStore.open(env.options.stateDir);
  const change = { schemaVersion: 2 as const, provenance: "observed" as const, changeId: "change_billing",
    bindingId: after.collection.rows[0]!.bindingId!, planId: "plan_billing", planDigest: "sha256:" + "a".repeat(64),
    workflowPath: FILENAME, state: "APPLIED" as const, before: { path: FILENAME, hash: "sha256:" + "a".repeat(64), bytes: 1 },
    after: { path: FILENAME, hash: "sha256:" + "b".repeat(64), bytes: 1 },
    approvalChannel: "human-cli" as const, approvalReference: "nonce_billing", updatedAt: stamp(0) };
  store.saveChange(change);
  const sample = (id: number, workflowHash: string, seconds: number) => ({ id, attempt: 1, conclusion: "success", workflowHash,
    observation: { id, attempt: 1, repository: "owner/one", workflow: FILENAME, branch: "main", event: "push",
      sha: "a".repeat(40), jobs: [{ name: "check", labels: ["ubuntu-latest"], seconds, steps: [] }] } });
  store.saveMeasurement(measureChangeEffect(change, [sample(1, change.before.hash, 10.5)], [sample(2, change.after.hash, 8)]),
    new Date(stamp(1)));
  const usage = join(env.root, "meter.csv");
  const lines = [
    "date,product,sku,quantity,unit_type,gross_amount,discount_amount,net_amount,organization,repository",
    "2026-12-08,Actions,actions_linux,1,minutes,.01,0,.01,owner,one",
    "2026-12-08,Actions,actions_linux,3,minutes,.03,0,.03,owner,two",
    "2026-12-09,Actions,actions_linux,1,minutes,.01,.01,0,owner,one",
    "2026-12-09,Actions,actions_linux,3,minutes,.03,.001,.029,owner,two",
  ];
  const cli = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const exit = await executeCli(["billing", ...args, "--state-dir", env.options.stateDir], {
      cwd: env.root, stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } },
    });
    assert.equal(exit, 0, stderr);
    return JSON.parse(stdout);
  };
  const compare = () => cli("portfolio", "--usage", usage, "--account", "organization:owner",
    "--collection", after.collection.id, "--previous", before.collection.id);
  writeFileSync(usage, lines.join("\n"));
  const result = await compare();
  assert.deepEqual(result.comparison, { blockers: [], netChangeUsd: "-0.011", discountChangeUsd: "0.011" });
  assert.equal(result.after.billed.matchedNetUsd, "0.029");
  assert.equal(result.after.allocation.basis, "reported-discounts");
  assert.equal(result.after.allocation.estimatedNetUsd, "0.029");
  assert.equal(result.after.allocation.repositories.length, 2);
  const scenario = await cli("portfolio", "--usage", usage, "--account", "organization:owner",
    "--collection", after.collection.id, "--included-usd", "0.02");
  assert.equal(scenario.after.billed.netUsd, "0.029");
  assert.equal(scenario.after.allocation.estimatedNetUsd, "0.02");
  assert.deepEqual(scenario.after.allocation.repositories.map((r: { allocatedCreditUsd: string }) => r.allocatedCreditUsd), ["0.005", "0.015"]);
  assert.equal(result.after.billed.rows, 2);
  assert.equal(result.after.repositories[0].measurements[0].observedMedianReductionSeconds, "2.5");
  assert.equal(result.after.repositories[0].measurements[0].attributableNetUsd, null);
  assert.deepEqual(result.before.repositories[0].measurements, []);
  assert.equal(result.after.comparedModel.pricedBuckets, 2);
  assert.equal(result.verifiedCausalSavings, false);
  for (const [period, line, validPeriod, validNet] of [
    ["before", 3, "after", "0.029"], ["after", 5, "before", "0.04"],
  ] as const) {
    const inconsistent = [...lines];
    const fields = inconsistent[line - 1]!.split(",");
    fields[7] = ".028";
    inconsistent[line - 1] = fields.join(",");
    writeFileSync(usage, inconsistent.join("\n"));
    const mismatch = await compare();
    assert.deepEqual(mismatch.comparison, {
      blockers: ["SOURCE_AMOUNT_MISMATCH"], netChangeUsd: null, discountChangeUsd: null,
    });
    assert.equal(mismatch[period].allocation, null);
    assert.equal(mismatch[validPeriod].allocation.estimatedNetUsd, validNet);
    const affected = mismatch[period].repositories[1];
    assert.equal(affected.repository, "owner/two");
    assert.deepEqual(affected.amountMismatchLines, [line]);
    assert.equal(affected.billed.netUsd, "0.028");
    assert.deepEqual(await cli("report", "--id", mismatch.reconciliationId), mismatch);
  }
  const large = "2026-12-09,Actions,actions_linux,1,minutes,5e29,0,5e29,owner,two";
  writeFileSync(usage, [...lines, large, large].join("\n"));
  const totals = await compare();
  assert.equal(totals.after.billed.netUsd, "1" + "0".repeat(30) + ".029");
  assert.equal(totals.comparison.netChangeUsd, "9".repeat(30) + ".989");
  writeFileSync(usage, lines.slice(0, -1).join("\n"));
  const missing = await compare();
  assert.equal(missing.comparison.netChangeUsd, null);
  assert.deepEqual(missing.comparison.blockers, ["SOURCE_USAGE_MISSING"]);
  writeFileSync(usage, [...lines, "2026-12-09,Actions,storage,1,GB,.01,0,.01,owner,two"].join("\n"));
  const unsupported = await compare();
  assert.equal(unsupported.comparison.netChangeUsd, null);
  assert.ok(unsupported.after.excluded.some((item: { reason: string }) => item.reason === "UNIT_UNSUPPORTED"));
  assert.deepEqual(await cli("report", "--id", result.reconciliationId), result);
});

test("quality profiles render pinned recommendations offline and skip duplicate checkouts", async (t) => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: [env.checkout("one"), env.checkout("alias", "one")],
    config: env.options.config, rules: ["CD004"], quality: true });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const result = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  assert.equal(result.report.quality?.duplicateCheckouts, 1);
  assert.equal(result.report.quality?.unavailable, 0);
  assert.match(renderPortfolio(result.report, "html"), /INSUFFICIENT_DECISIONS/);
  assert.match(renderPortfolio(result.report, "text"), /CD005.*hold/);
  const saved = readPortfolioCollection(new PatchStore(env.options.stateDir), result.collection.id, NOW);
  assert.deepEqual(saved.report.quality, result.report.quality);
});

test("portfolio review ranks only matched periods and separates partial and unavailable rows", async t => {
  const env = testCheckouts(t);
  const paths = ["one", "two", "partial", "broken"].map(name => env.checkout(name));
  const profile = portfolioProfile({ paths, config: env.options.config, rules: ["CD004"] });
  const window = digestWindow("weekly", NOW, null);
  const previous = github(undefined, {
    one: { id: 1, runs: [{ id: 71, work: 60, queue: 1 }] },
    two: { id: 2, runs: [{ id: 72, work: 80, queue: 1 }] },
  }, seconds => stamp(seconds - 604800));
  await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window), runner: previous.runner });
  const current = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  const result = portfolioReview(new PatchStore(env.options.stateDir), current.collection.id, paths[0]!, NOW);
  assert.equal(result.asOf, NOW.toISOString());
  assert.deepEqual(result.ranked.map(r => [r.repository, r.deltaSeconds]), [["owner/two", 70], ["owner/one", -30]]);
  assert.equal(result.excluded.length, 2);
  assert.ok(result.excluded.some(row => row.repository === "owner/partial" && row.reason === "INCOMPLETE_HISTORY"));
  assert.ok(result.excluded.some(row => row.repository === "owner/broken" && row.reason));
});

test("digest compares closed UTC windows, requires evidence and replays offline in all formats", async t => {
  const env = testCheckouts(t);
  const file = join(env.root, "profile.json");
  const checkout = env.checkout("one");
  writeFileSync(join(checkout, FILENAME), WORKFLOW.replace("    runs-on:", "    strategy:\n      matrix:\n        os: [a,b,c,d,e,f]\n    runs-on:"));
  writeFileSync(file, JSON.stringify({ version: 1, checkouts: ["one"], rules: ["CD004"] }));
  const profile = loadPortfolioProfile(file, DEFAULT_CONFIG);
  const window = digestWindow("weekly", NOW, null);
  assert.deepEqual(window, { from: "2026-12-03T00:00:00.000Z", to: "2026-12-09T23:59:59.000Z" });
  assert.equal(digestWindow("monthly", NOW, null).from, "2026-11-10T00:00:00.000Z");
  const cli = async (format: string, code: number) => {
    let stdout = "", stderr = "";
    const exit = await executeCli(["digest", "--profile", file, "--state-dir", env.options.stateDir,
      "--require-complete", "--format", format], { clock: { now: () => NOW },
      stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } } });
    assert.equal(exit, code, stderr + stdout);
    return stdout;
  };
  await cli("json", 3);
  await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  const partial = JSON.parse(await cli("json", 3));
  assert.deepEqual(partial.gaps, ["PREVIOUS_COLLECTION_UNAVAILABLE"]);
  assert.equal(partial.comparison.metrics.observedRunnerSeconds.change, null);
  assert.deepEqual(partial.newFindings, []);
  const state = new PatchStore(env.options.stateDir);
  const summary = portfolioReview(state, partial.collectionId, checkout, NOW);
  assert.equal(summary.ranked.length, 0);
  assert.equal(summary.excluded[0]?.reason, "PREVIOUS_COLLECTION_UNAVAILABLE");
  writeFileSync(join(checkout, FILENAME), WORKFLOW);
  await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window),
    runner: github(undefined, { one: { id: 1, runs: [{ id: 71, work: 45, queue: 3 }] } }, s => stamp(s - 604800)).runner });
  const complete = JSON.parse(await cli("json", 0));
  assert.equal(complete.comparison.metrics.observedRunnerSeconds.change, -15);
  assert.equal(complete.newFindings.length, 1);
  const service = new ReviewService(session => session === "mine" ? checkout : env.root, () => ({
    engine: engineSettingsOf({ ...defaultPluginSettings(), stateDir: env.options.stateDir }), localApplyEnabled: false,
  }));
  const review = (sessionId: string, extra = {}) => service.execute({ action: "portfolio", sessionId, id: complete.collectionId, ...extra },
    "browser", new AbortController().signal);
  await assert.rejects(review("other"), /PORTFOLIO_NOT_LINKED/);
  await assert.rejects(review("mine", { root: checkout }), /INVALID_REQUEST/);
  const result = await review("mine");
  assert.ok("portfolio" in result && result.portfolio);
  assert.deepEqual(result.portfolio.ranked, [{ repository: "owner/one", deltaSeconds: -15, newFindings: 1, recurring: 0 }]);
  assert.ok(!JSON.stringify(result).includes(env.root));
  assert.equal(complete.newFindings[0].ruleId, "CD004");
  assert.match(await cli("html", 0), /<h1>CI Diet · weekly/);
  assert.match(await cli("markdown", 0), /Runner seconds · 45 → 30 · Δ -15/);
});

test("a corrupt backup leaves the other changes in the same digest available for review", async t => {
  const env = testCheckouts(t);
  const profile = portfolioProfile({ paths: [env.checkout("one")], config: env.options.config, rules: ["CD004"] });
  const window = digestWindow("weekly", NOW, null);
  const prior = await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window),
    runner: github(undefined, REPOS, s => stamp(s - 604800)).runner });
  const current = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  const store = PatchStore.open(env.options.stateDir);
  const bindingId = current.collection.rows[0]!.bindingId!;
  const manifest = store.writeBackup("change_bad", "before", "after", FILENAME, NOW);
  for (const [id, file] of [["bad", FILENAME], ["gone", ".github/workflows/gone.yml"]] as const) {
    store.saveChange({ schemaVersion: 2, provenance: "observed", changeId: "change_" + id,
      bindingId, planId: "plan_" + id, planDigest: "sha256:" + "a".repeat(64), workflowPath: file, state: "APPLIED",
      before: { path: file, hash: manifest.beforeHash, bytes: manifest.beforeBytes },
      after: { path: file, hash: manifest.afterHash, bytes: manifest.afterBytes },
      approvalChannel: "human-cli", approvalReference: "nonce_" + id, updatedAt: stamp(0) });
  }
  writeFileSync(join(store.root, "backups", "change_bad", "manifest.json"), "{");
  const digest = buildDigest(store, "weekly", current, prior);
  assert.equal(digest.complete, false);
  assert.deepEqual(digest.gaps, ["owner/one UNVERIFIED_TARGET change_bad"]);
  assert.equal(digest.changes.find(row => row.changeId === "change_bad")?.state, "unknown");
  const other = digest.changes.find(row => row.changeId === "change_gone");
  assert.equal(other?.state, "removed");
  assert.equal(other?.review, true);
});

test("digest credits only maintained applications inside the inclusive collection seconds", async t => {
  const env = testCheckouts(t);
  const root = env.checkout("one");
  const profile = portfolioProfile({ paths: [root], config: env.options.config, rules: ["CD004"] });
  const window = digestWindow("weekly", NOW, null);
  const prior = await runPortfolioCollection({ ...env.options, profile, window: previousPortfolioWindow(window),
    runner: github(undefined, REPOS, s => stamp(s - 604800)).runner });
  const current = await runPortfolioCollection({ ...env.options, profile, window, runner: github().runner });
  const store = PatchStore.open(env.options.stateDir);
  const bindingId = current.collection.rows[0]!.bindingId!;
  const after = WORKFLOW.replace("    runs-on:", "    timeout-minutes: 15\n    runs-on:");
  for (const [id, updatedAt] of [
    ["before", "2026-12-02T23:59:59.999Z"], ["start", "2026-12-03T00:00:00.000Z"],
    ["last", "2026-12-09T23:59:59.999Z"], ["after", "2026-12-10T00:00:00.000Z"],
    ["reverted", stamp(0)], ["removed", stamp(1)],
  ] as const) {
    const path = ".github/workflows/" + id + ".yml";
    const manifest = store.writeBackup(id, WORKFLOW, after, path, new Date(updatedAt));
    if (id !== "removed") writeFileSync(join(root, path), id === "reverted" ? WORKFLOW : after);
    store.saveChange({ schemaVersion: 2, provenance: "observed", changeId: id, bindingId, workflowPath: path,
      planId: "plan_" + id, planDigest: "sha256:" + "a".repeat(64), state: id === "reverted" ? "REVERTED" : "APPLIED",
      before: { path, hash: manifest.beforeHash, bytes: manifest.beforeBytes },
      after: { path, hash: manifest.afterHash, bytes: manifest.afterBytes },
      approvalChannel: "human-cli", approvalReference: "nonce_" + id, updatedAt });
  }
  const report = buildDigest(store, "weekly", current, prior);
  assert.equal(report.complete, true);
  assert.deepEqual(Object.fromEntries(report.changes.map(row => [row.changeId, [row.state, row.completed]])), {
    before: ["maintained", false], start: ["maintained", true], last: ["maintained", true],
    after: ["maintained", false], removed: ["removed", false],
  });
  const markdown = renderDigest(report, false);
  const section = markdown.split("## Applied this period and still maintained (2)\n")[1]?.split("## Current checkout audit")[0];
  assert.ok(section);
  assert.deepEqual(section.trim().split("\n").sort(), [
    "- owner/one · .github/workflows/last.yml · last",
    "- owner/one · .github/workflows/start.yml · start",
  ]);
});

import { PortfolioCollectionStore, type PortfolioRow } from "../../src/core/portfolio/store.ts";
test("200 row delta checkpoints replay cleanly and reduce serialized bytes", t => {
  const env = testCheckouts(t);
  const paths = Array.from({ length: 200 }, (_, i) => join(tmpdir(), "checkout-" + i));
  const profile = portfolioProfile({ paths, config: env.options.config, rules: ["CD004"], repositoryConcurrency: 4 });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const id = collectionId(profile, window);
  const files = new Map<string, string>();
  let bytes = 0, full = 0;
  const io = { root: tmpdir(), withWriteLock: <T>(fn: () => T) => fn(),
    readJson: (path: string) => JSON.parse(files.get(path) ?? "null"),
    writeJsonUnlocked(path: string, data: unknown) {
      const text = JSON.stringify(data);
      bytes += Buffer.byteLength(text);
      files.set(path, text);
    } };
  const store = new PortfolioCollectionStore(io);
  const rows: PortfolioRow[] = paths.map(checkout => ({ checkout, state: "pending" }));
  const snapshot = () => ({ version: 1 as const, id, profile, window, startedAt: NOW.toISOString(), rows: [...rows] });
  store.save(snapshot());
  for (const [index, checkout] of paths.entries()) {
    rows[index] = { checkout, state: "failed", error: "GIT_CHECKOUT_UNAVAILABLE" };
    full += Buffer.byteLength(JSON.stringify(snapshot()));
    store.checkpoint(snapshot());
    assert.deepEqual(new PortfolioCollectionStore(io).read(id)?.rows, rows);
  }
  store.save(snapshot());
  assert.deepEqual(store.read(id)?.rows, rows);
  t.diagnostic(JSON.stringify({ full, bytes }));
  assert.ok(bytes < full * 0.4);
});

import { schedule, requestShare, nextPressure } from "../../src/core/portfolio/scheduling.ts";
test("bounded scheduling reserves a turn for expensive repositories", () => {
  const queue = schedule([1,2,3,4,5,6,7,8].map(previous => ({previous})));
  assert.equal(queue[3]?.previous,8);
  assert.equal(requestShare(4,3,10,30,0),2);
  assert.equal(nextPressure(0.5,true,0,false),0.5);
});

test("impact preserves available repositories when a portfolio checkout disappears", async t => {
  const env = testCheckouts(t);
  const ready = env.checkout("one");
  const missing = join(env.root, "missing");
  const profile = join(env.root, "impact.json");
  const state = ["--state-dir", env.options.stateDir];
  const context = { cwd: env.root, stdout: { write() {} }, stderr: { write() {} } };
  assert.equal(await executeCli(["scan", "--cwd", ready, ...state], context), 0);
  const run = async (checkouts: string[], expected: number) => {
    writeFileSync(profile, JSON.stringify({ version: 1, checkouts }));
    let output = "";
    const code = await executeCli(["impact", "--portfolio", profile, "--json", ...state],
      { ...context, stdout: { write(text) { output += text; } } });
    assert.equal(code, expected);
    return JSON.parse(output);
  };
  const complete = await run([ready], 0);
  assert.equal(complete.repositories.length, 1);
  const partial = await run([missing, ready], 3);
  assert.deepEqual(partial.repositories, complete.repositories);
  assert.deepEqual(partial.counts, complete.counts);
  assert.deepEqual(partial.gaps, ["GIT_CHECKOUT_UNAVAILABLE ENOENT " + JSON.stringify(missing)]);
  const empty = await run([missing], 3);
  assert.deepEqual(empty.repositories, []);
  assert.deepEqual(empty.gaps, partial.gaps);
});

test("portfolio shares an explicit account summary across checkouts and reuses it on resume", async t => {
  const env = testCheckouts(t);
  const paths = [env.checkout("one"), env.checkout("two")];
  const profile = portfolioProfile({ paths, config: env.options.config, rules: ["CD004"] });
  const window = { from: "2026-12-09T00:00:00.000Z", to: NOW.toISOString() };
  const mock = github();
  const calls: string[] = [];
  const runner: GhRunner = async (args, timeout, signal) => {
    const path = args.at(-1)!;
    if (path.startsWith("/organizations/")) {
      calls.push(path);
      return { exitCode: 0, stderr: "", stdout: "HTTP/2 200 OK\r\n\r\n" + JSON.stringify({
        organization: "owner", timePeriod: { year: 2026, month: 12 }, usageItems: [
          { product: "Actions", unitType: "minutes", grossQuantity: 80, grossAmount: 1, discountAmount: 0.4, netAmount: 0.6 },
        ],
      }) };
    }
    const result = await mock.runner(args, timeout, signal);
    return /^\/repos\/owner\/(one|two)$/.test(path)
      ? { ...result, stdout: result.stdout.replace('"default_branch"', '"owner":{"id":9,"type":"Organization"},"default_branch"') }
      : result;
  };
  const options = { stateDir: env.options.stateDir, now: NOW, runner };
  const first = await runPortfolioCollection({ ...options, profile, window });
  assert.equal(calls.length, 0);
  const refresh = { ...options, resumeId: first.collection.id, accountUsage: true };
  const preview = previewPortfolioCollection(refresh);
  assert.equal(preview.counts.refresh, 0);
  assert.equal(calls.length, 0);
  const { report } = await runPortfolioCollection(refresh);
  assert.equal(report.accountUsage?.length, 1);
  assert.equal(report.collection.requests?.dispatchAttempts, 1);
  assert.equal(report.accountUsage?.[0]?.usage.status, "available");
  assert.match(renderPortfolio(report, "text"), /Organization:owner.*0\.6/);
  assert.match(renderPortfolio(report, "html"), /Account-wide Actions/);
  const cached = await runPortfolioCollection(refresh);
  assert.deepEqual(cached.report.accountUsage, report.accountUsage);
  assert.equal(cached.report.collection.requests?.dispatchAttempts, 0);
  assert.deepEqual(calls, ["/organizations/owner/settings/billing/usage/summary?month=12&product=Actions&year=2026"]);
  assert.equal((await runPortfolioCollection({ ...options, resumeId: first.collection.id })).report.accountUsage, undefined);
});
