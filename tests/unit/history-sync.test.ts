import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PatchStore } from "../../src/core/patch/store.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { historyFromRecord, historyRecord } from "../../src/core/history/storage.ts";
import { RUNNER_COST } from "../../src/shared/runner-cost.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { collectWorkspaceHistory } from "../../src/core/history/workspace-sync.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import { syncRepositoryHistory } from "../../src/core/history/sync.ts";
import { GitHubError } from "../../src/adapters/github/errors.ts";
import type { GhResponse, GhRunner, GhTransport } from "../../src/adapters/github/transport.ts";
import { DeadlineExceededError } from "../../src/core/support/deadline.ts";
import { analyseHistoryTimings } from "../../src/core/analysis/history-timings.ts";
import { composeCoverage, buildCoverage } from "../../src/core/analysis/coverage.ts";
import { cd005, cd005Recommendations } from "../../src/core/rules/cd005.ts";

const WORKFLOW = [
  "name: CI",
  "on:",
  "  pull_request:",
  "  push:",
  "    branches: [main]",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "      - run: bun test",
  "",
].join("\n");

const NOW = new Date("2026-10-20T00:00:00.000Z");
const PULL_BASE = "b".repeat(40);
const PULL_HEAD = "a".repeat(40);
const shaFor = (number: number) => number.toString(16).padStart(40, "0");
function pullRef(headSha = PULL_HEAD, baseSha = PULL_BASE) {
  return { number: 5, base: { sha: baseSha, ref: "main", repo: { id: 1 } },
    head: { sha: headSha, ref: "feature", repo: { id: 1 } } };
}

function response(body: unknown, headers: Readonly<Record<string, string>> = {}): GhResponse {
  return { status: 200, headers, body, etag: null, notified304: false };
}

interface Route {
  readonly match: RegExp;
  readonly handle: () => GhResponse;
}

function routes(): Route[] {
  return [
    { match: /\/actions\/workflows$/, handle: () => response({ total_count: 1, workflows: [{ id: 7, name: "CI", path: ".github/workflows/ci.yml", state: "active" }] }) },
    {
      match: /\/actions\/runs$/,
      handle: () => response({
        total_count: 1,
        workflow_runs: [{
          id: 100,
          name: "CI",
          path: ".github/workflows/ci.yml",
          head_sha: PULL_HEAD,
          head_branch: "feature",
          event: "pull_request",
          created_at: "2026-10-19T10:00:00Z",
          run_started_at: "2026-10-19T10:00:05Z",
          status: "completed",
          run_attempt: 1,
          conclusion: "success",
          pull_requests: [pullRef()],
        }],
      }),
    },
    {
      match: /\/attempts\/\d+\/jobs$/,
      handle: () => response({
        total_count: 1,
        jobs: [{
          id: 11,
          name: "build",
          conclusion: "success",
          started_at: "2026-10-19T10:00:10Z",
          completed_at: "2026-10-19T10:01:10Z",
          labels: ["ubuntu-latest"],
          runner_name: "GitHub Actions 1",
          runner_group_name: "GitHub Actions",
        }],
      }),
    },
    { match: /\/contents\//, handle: () => response({ type: "file", sha: "blob", size: WORKFLOW.length, encoding: "base64", content: Buffer.from(WORKFLOW, "utf8").toString("base64") }) },
    { match: /\/compare\//, handle: () => response({ base_commit: { sha: PULL_BASE }, files: [{ filename: "src/app.ts" }] }) },
    { match: /\/permissions\/artifact-and-log-retention$/, handle: () => response({ days: 90, maximum_allowed_days: 90 }) },
    { match: /\/rules\/branches\//, handle: () => response([]) },
    { match: /\/actions\/artifacts$/, handle: () => response({ total_count: 0, artifacts: [] }) },
    { match: /\/repos\/o\/r$/, handle: () => response({ id: 1, full_name: "o/r", default_branch: "main", visibility: "public", owner: { type: "Organization" } }) },
  ];
}

function fakeTransport(overrides: { readonly files?: () => never } = {}): GhTransport {
  const table = routes();
  const transport = {
    async get(request: { readonly path: string }): Promise<GhResponse> {
      if (overrides.files !== undefined && request.path.includes("/compare/")) overrides.files();
      const route = table.find((candidate) => candidate.match.test(request.path));
      if (route === undefined) throw new Error("unexpected request: " + request.path);
      return route.handle();
    },
  };
  return transport as unknown as GhTransport;
}

function config() {
  return { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, lookbackDays: 7, maxRuns: 100 } };
}

for (const createdAt of ["2026-10-13T00:00:00Z", "2026-10-19T10:00:00Z", "2026-10-20T00:00:00Z"]) {
  test("a fixed history window keeps its run slot when a new run arrives: " + createdAt, async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const requestedJobs: string[] = [];
    const template = { id: 100, name: "CI", path: ".github/workflows/ci.yml", workflow_id: 7,
      head_sha: PULL_HEAD, head_branch: "main", event: "push", run_attempt: 1,
      conclusion: "success", pull_requests: [] };
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) {
        // Emulate GitHub's created filter: a run arriving during sync is newer
        // than the frozen window and otherwise takes the only maxRuns slot.
        const created = request.query?.created ?? "";
        const [from, to] = created.includes("..") ? created.split("..") : [created.slice(2), undefined];
        const items = [
          { ...template, id: 200, created_at: "2026-10-20T00:00:01Z" },
          { ...template, created_at: createdAt },
          { ...template, id: 50, created_at: "2026-10-12T23:59:59Z" },
        ].filter((run) => Date.parse(run.created_at) >= Date.parse(from!)
          && (to === undefined || Date.parse(run.created_at) <= Date.parse(to)));
        return response({ total_count: items.length, workflow_runs: items });
      }
      if (/\/attempts\/\d+\/jobs$/.test(request.path)) requestedJobs.push(request.path);
      return original(request, family);
    };
    const settings = config();
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", now: NOW, transport,
      config: { ...settings, history: { ...settings.history, maxRuns: 1 } } });
    assert.deepEqual(history.runs.map((run) => run.runId), ["100"]);
    assert.deepEqual(requestedJobs, ["/repos/o/r/actions/runs/100/attempts/1/jobs"]);
    assert.equal(history.coverage.history.status, "complete");
    assert.equal(history.requestedFrom, "2026-10-13T00:00:00.000Z");
    assert.equal(history.requestedTo, NOW.toISOString());
  });
}

test("sync pins a called workflow to every ref that proves the caller", async () => {
  const root = "on: pull_request\njobs:\n  verify:\n    uses: ./.github/workflows/shared.yml\n";
  const child = "on: workflow_call\njobs:\n  build:\n    runs-on: ubuntu-latest\n";
  for (const changed of [false, true]) {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const reads: [string, string | undefined][] = [];
    transport.get = async (request, family) => {
      if (request.path.includes("/contents/")) {
        reads.push([request.path, request.query?.ref]);
        const text = request.path.endsWith("shared.yml")
          ? child + (changed && request.query?.ref === PULL_HEAD ? "\n# changed at head" : "") : root;
        return response({ type: "file", size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
      }
      const result = await original(request, family);
      if (!request.path.endsWith("/jobs")) return result;
      const { jobs } = result.body as { jobs: Record<string, unknown>[] };
      return response({ total_count: 1, jobs: [{ ...jobs[0], name: "verify / build" }] });
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD005"] });
    assert.deepEqual(reads.filter(([path]) => path.endsWith("shared.yml")).map(([, ref]) => ref), [PULL_BASE, PULL_HEAD]);
    assert.equal(history.runs[0]?.definitionEvidence?.kind, "identical-pr-parents");
    assert.equal(history.runs[0]?.definition?.calledWorkflows?.length ?? 0, changed ? 0 : 1);
    assert.equal(history.coverage.workflowDefinitions.fetched, changed ? 0 : 1);
    const timings = analyseHistoryTimings(history).metrics;
    if (changed) {
      assert.equal(history.coverage.workflowDefinitions.status, "partial");
      assert.equal(history.missingScopes.find((scope) => scope.path?.endsWith("shared.yml"))?.reason, "CALLED_WORKFLOW_REF_MISMATCH");
      assert.match(timings.criticalPathWorkSeconds.reason ?? "", /UNVERIFIED_CALLED_WORKFLOW.*ci.yml#jobs.verify/);
    } else {
      assert.equal(history.coverage.workflowDefinitions.status, "complete");
      assert.equal(timings.criticalPathWorkSeconds.value, 60);
    }
  }
});

for (const resource of ["jobs", "compare"]) {
  test("malformed " + resource + " cannot become complete empty evidence", async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    transport.get = async (request, family) => {
      if ((resource === "jobs" && /\/attempts\/\d+\/jobs$/.test(request.path))
        || (resource === "compare" && request.path.includes("/compare/"))) {
        return response({ message: "unexpected successful response" });
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD003"] });
    const dimension = resource === "jobs" ? history.coverage.history : history.coverage.changedFiles;
    assert.equal(dimension.status, "partial");
    const missing = history.missingScopes.find((scope) => scope.resource === (resource === "jobs" ? "actions.runs.jobs" : "compare.files"));
    assert.match(missing?.reason ?? "", resource === "jobs" ? /NETWORK_ERROR/ : /RUN_DIFF_UNVERIFIED/);
    if (resource === "compare") assert.equal(history.runs[0]?.pullDiffs?.[0]?.files, null);
  });
}

for (const kind of ["not-found", "null", "object", "empty"] as const) {
  test("preserves branch protection evidence for a branch-rules " + kind + " response", async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    let classicReads = 0;
    transport.get = async (request, family) => {
      if (request.path.includes("/rules/branches/")) {
        if (kind === "not-found") throw new GitHubError("NOT_FOUND", "resource not found", 404);
        return response(kind === "empty" ? [] : kind === "null" ? null : { message: "unexpected response" });
      }
      if (request.path.endsWith("/protection")) {
        classicReads += 1;
        throw new GitHubError("NOT_FOUND", "branch is not protected", 404);
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD001", "CD003"] });
    const coverage = buildCoverage({ apiVersion: "test", ghVersion: "test",
      requestedFrom: history.requestedFrom, requestedTo: history.requestedTo }, history.coverage);
    assert.equal(history.coverage.changedFiles.status, "complete");
    if (kind === "empty") {
      assert.equal(history.protection?.ruleCount, 0);
      assert.equal(history.protection?.classicProtection, false);
      assert.equal(history.coverage.protectionRules.status, "complete");
      assert.equal(classicReads, 1);
      assert.equal(composeCoverage(coverage, "CD001").writeAllowed, true);
      return;
    }
    assert.equal(history.protection, null);
    assert.equal(history.coverage.protectionRules.status, "unavailable");
    assert.match(history.coverage.protectionRules.reasons.join(" "), kind === "not-found" ? /NOT_FOUND/ : /NETWORK_ERROR/);
    assert.equal(classicReads, 0, "a failed rules lookup cannot establish absence of protection");
    assert.equal(composeCoverage(coverage, "CD001").writeAllowed, false);
  });
}

test("stops a collection that outlives its deadline", async () => {
  const runner: GhRunner = (_argv, _timeoutMs, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  await assert.rejects(
    syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, runner, deadlineMs: 50 }),
    (error: unknown) => error instanceof DeadlineExceededError,
  );
});

test("immutable workflow reads share parsing only when their path and source match", async () => {
  const path = ".github/workflows/ci.yml", moved = ".github/workflows/other.yml";
  const refs = ["1", "2", "3", "4"].map((digit) => digit.repeat(40));
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const fetched = new Set<string>();
  transport.get = async (request, family) => {
    if (request.path.endsWith("/actions/runs")) {
      const workflow_runs = refs.map((sha, index) => ({ id: 100 + index, path: index === 3 ? moved : path, name: "CI",
        head_sha: sha, head_branch: "main", event: "push", run_attempt: 1, conclusion: "success", status: "completed",
        created_at: "2026-10-19T10:00:00Z", pull_requests: [] }));
      return response({ total_count: workflow_runs.length, workflow_runs });
    }
    if (request.path.includes("/contents/")) {
      const ref = request.query?.ref;
      assert.ok(ref && refs.includes(ref));
      fetched.add(ref);
      const text = ref === refs[2] ? WORKFLOW + "# changed source\n" : WORKFLOW;
      return response({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    return original(request, family);
  };
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  const [first, duplicate, changed, other] = history.runs.map((run) => run.definition);
  assert.ok(first && duplicate && changed && other);
  assert.equal(first, duplicate);
  assert.notEqual(changed.sha256, first.sha256);
  assert.equal(other.sha256, first.sha256);
  assert.equal(other.path, moved);
  assert.deepEqual([...fetched].sort(), refs);
});

test("marks changed files partial when pull request files are denied", async () => {
  const result = await syncRepositoryHistory({
    owner: "o",
    repo: "r",
    config: config(),
    now: NOW,
    enabledRules: ["CD003"],
    transport: fakeTransport({ files: () => { throw new GitHubError("PERMISSION_DENIED", "Resource not accessible by integration", 403); } }),
  });
  assert.equal(result.history.coverage.changedFiles.status, "partial");
  assert.deepEqual(result.history.coverage.changedFiles.reasons, ["RUN_DIFF_UNVERIFIED"]);
  assert.equal(result.history.runs[0]?.pullDiffs?.[0]?.files, null);
  assert.ok(result.history.missingScopes.some((scope) => scope.resource === "compare.files"));
  assert.equal(result.history.coverage.history.status, "complete");
  assert.equal(result.history.coverage.workflowDefinitions.status, "complete");
});

for (const error of [
  new GitHubError("PERMISSION_DENIED", "comparison is inaccessible", 403),
  new GitHubError("BUDGET_EXHAUSTED", "comparison budget is exhausted"),
  new GitHubError("NETWORK_ERROR", "comparison service timed out", 0),
]) {
  test("preserves the cause of an unavailable PR comparison: " + error.code, async () => {
    const head = "a".repeat(40), base = "b".repeat(40);
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    let comparisons = 0;
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) {
        return response({ total_count: 1, workflow_runs: [{ id: 100, name: "CI", path: ".github/workflows/ci.yml",
          head_sha: head, head_branch: "feature", event: "pull_request", created_at: "2026-10-19T10:00:00Z",
          status: "completed", conclusion: "success", run_attempt: 1,
          pull_requests: [{ number: 5, base: { sha: base, ref: "main", repo: { id: 1 } },
            head: { sha: head, ref: "feature", repo: { id: 1 } } }] }] });
      }
      if (request.path.includes("/compare/")) {
        comparisons++;
        throw error;
      }
      if (request.path.endsWith("/pulls/5/files")) return response([]);
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD003"] });
    assert.equal(comparisons, 1);
    assert.equal(history.runs[0]?.pullDiffs?.[0]?.files, null);
    const scope = history.missingScopes.find((missing) => missing.resource === "compare.files" && missing.runId === "100");
    assert.equal(scope?.reason, "RUN_DIFF_UNVERIFIED: " + error.code + ": " + error.message);
    assert.equal(scope?.resumable, true);
  });
}

test("collects changed files when the pull request is readable", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.includes("/compare/")) {
      return response({ base_commit: { sha: PULL_BASE }, files: [{ filename: "src/app.ts", previous_filename: "src/old.ts" }] });
    }
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD003"] });
  assert.equal(result.history.coverage.changedFiles.status, "complete");
  assert.deepEqual(result.history.runs[0]?.pullDiffs?.[0]?.files, ["src/app.ts", "src/old.ts"]);
  const { metrics } = analyseHistoryTimings(result.history);
  assert.equal(metrics.queueSeconds.value, 5);
  assert.equal(metrics.executionSpanSeconds.value, 65);
  assert.equal(metrics.criticalPathWorkSeconds.value, 60);
});

test("counts fetched jobs per job instead of per page", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (/\/attempts\/\d+\/jobs$/.test(request.path)) {
      const jobs = [11, 12].map((id) => ({
        id,
        name: "build-" + String(id),
        conclusion: "success",
        started_at: "2026-10-19T10:00:10Z",
        completed_at: "2026-10-19T10:01:10Z",
        labels: ["ubuntu-latest"],
        runner_name: "GitHub Actions 1",
      }));
      return response({ total_count: jobs.length, jobs });
    }
    return original(request, family);
  };
  const progress: number[] = [];
  const result = await syncRepositoryHistory({
    owner: "o",
    repo: "r",
    config: config(),
    now: NOW,
    transport,
    onProgress: (snapshot) => progress.push(snapshot.jobsFetched),
  });
  assert.deepEqual(progress, [2]);
  assert.equal(result.history.runs[0]?.jobs.length, 2);
  assert.equal(result.history.coverage.history.status, "complete");
});

test("marks history partial with RUN_LIMIT_REACHED when the run window is truncated", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) {
      const base = await original(request, family);
      return { ...base, headers: { link: '<https://api.github.com/repositories/1/actions/runs?page=2>; rel="next"' } };
    }
    return original(request, family);
  };
  const baseConfig = config();
  const truncatedConfig = { ...baseConfig, history: { ...baseConfig.history, maxRuns: 1 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: truncatedConfig, now: NOW, transport });
  assert.equal(result.history.coverage.history.status, "partial");
  assert.deepEqual(result.history.coverage.history.reasons, ["RUN_LIMIT_REACHED"]);
});

test("keeps complete run evidence when artifacts stop at the page cap", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/artifacts")) {
      return response(
        {
          total_count: 999,
          artifacts: [{ id: 1, name: "build", size_in_bytes: 10, created_at: "2026-10-19T10:00:00Z", expires_at: "2026-11-19T10:00:00Z" }],
        },
        { link: '<https://api.github.com/repositories/1/actions/artifacts?page=2>; rel="next"' },
      );
    }
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(result.history.artifacts.length, 3);
  assert.equal(result.history.coverage.history.status, "complete");
  assert.deepEqual(result.history.coverage.history.reasons, []);
  assert.equal(result.history.artifactsCoverage?.status, "partial");
  assert.deepEqual(result.history.artifactsCoverage?.reasons, ["ARTIFACT_RUN_LIMIT_REACHED"]);
  assert.ok(result.history.missingScopes.some((scope) => scope.reason === "ARTIFACT_RUN_LIMIT_REACHED"));
  const complete = composeCoverage(buildCoverage({ apiVersion: "x", ghVersion: "x", requestedFrom: NOW.toISOString(), requestedTo: NOW.toISOString() }, {}), "CD001");
  const actual = composeCoverage(buildCoverage({ apiVersion: "x", ghVersion: "x", requestedFrom: NOW.toISOString(), requestedTo: NOW.toISOString() }, { history: result.history.coverage.history }), "CD001");
  assert.equal(actual.level, complete.level);
  assert.equal(actual.writeAllowed, complete.writeAllowed);
});

test("marks history partial when jobs stop at the page cap", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  transport.get = async (request, family) => {
    if (/\/attempts\/\d+\/jobs$/.test(request.path)) {
      return response(
        {
          total_count: 999,
          jobs: [{
            id: 11 + Number(request.query?.page ?? "1"),
            name: "build",
            conclusion: "success",
            started_at: "2026-10-19T10:00:10Z",
            completed_at: "2026-10-19T10:01:10Z",
            labels: ["ubuntu-latest"],
            runner_name: "GitHub Actions 1",
          }],
        },
        { link: '<https://api.github.com/repositories/1/actions/runs/100/attempts/1/jobs?page=2>; rel="next"' },
      );
    }
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(result.history.runs[0]?.jobs.length, 10);
  assert.equal(result.history.coverage.history.status, "partial");
  assert.deepEqual(result.history.coverage.history.reasons, ["JOB_PAGE_LIMIT_REACHED"]);
  assert.ok(
    result.history.missingScopes.some((scope) => scope.family === "jobs" && scope.reason === "JOB_PAGE_LIMIT_REACHED" && scope.resumable),
  );
});

test("marks changed files partial when a comparison reaches GitHub's file cap", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  transport.get = async (request, family) => {
    if (request.path.includes("/compare/")) {
      return response({ base_commit: { sha: PULL_BASE }, files: Array.from({ length: 300 }, (_, index) => ({ filename: "src/" + index })) });
    }
    return original(request, family);
  };
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD003"] });
  assert.equal(history.runs[0]?.pullDiffs?.[0]?.files, null);
  assert.equal(history.coverage.changedFiles.status, "partial");
  assert.deepEqual(history.coverage.changedFiles.reasons, ["RUN_DIFF_UNVERIFIED"]);
  assert.ok(history.missingScopes.some((scope) => scope.resource === "compare.files" && scope.runId === "100"));
});

test("records a discovery scope when the workflow list stops at the page cap", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/workflows")) {
      return response(
        { total_count: 999, workflows: [{ id: 7, name: "CI", path: ".github/workflows/ci.yml", state: "active" }] },
        { link: '<https://api.github.com/repositories/1/actions/workflows?page=2>; rel="next"' },
      );
    }
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(result.history.workflows.length, 10);
  assert.ok(
    result.history.missingScopes.some(
      (scope) => scope.family === "discovery" && scope.resource === "actions.workflows" && scope.reason === "WORKFLOW_LIMIT_REACHED",
    ),
  );
});

test("reports RUN_LIMIT_REACHED when the final page holds more runs than the window", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const run = (id: number) => ({
    id,
    name: "CI",
    path: ".github/workflows/ci.yml",
    workflow_id: 7,
    head_sha: shaFor(id),
    head_branch: "main",
    event: "push",
    created_at: "2026-10-19T10:00:00Z",
    run_attempt: 1,
    conclusion: "success",
    pull_requests: [],
  });
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) {
      // No link header: these three rows are the entire final page.
      return response({ total_count: 3, workflow_runs: [run(1), run(2), run(3)] });
    }
    return original(request, family);
  };
  const baseConfig = config();
  const truncatedConfig = { ...baseConfig, history: { ...baseConfig.history, maxRuns: 2 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: truncatedConfig, now: NOW, transport });
  assert.equal(result.history.runs.length, 2);
  assert.equal(result.history.coverage.history.status, "partial");
  assert.deepEqual(result.history.coverage.history.reasons, ["RUN_LIMIT_REACHED"]);
});

test("resolves run.path ref suffixes through the workflow_id listing", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const contentsRequests: { path: string; query?: Readonly<Record<string, string>> }[] = [];
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string; readonly query?: Readonly<Record<string, string>> }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) {
      return response({
        total_count: 1,
        workflow_runs: [{
          id: 100,
          name: "CI",
          path: ".github/workflows/ci.yml@main",
          workflow_id: 7,
          head_sha: PULL_HEAD,
          head_branch: "main",
          event: "push",
          created_at: "2026-10-19T10:00:00Z",
          run_attempt: 1,
          conclusion: "success",
          pull_requests: [],
        }],
      });
    }
    if (request.path.includes("/contents/")) contentsRequests.push({ path: request.path, query: request.query });
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(result.history.runs[0]?.workflowPath, ".github/workflows/ci.yml");
  assert.equal(result.history.runs[0]?.jobs[0]?.workflowPath, ".github/workflows/ci.yml");
  assert.equal(contentsRequests.length, 1);
  assert.equal(contentsRequests[0]?.path, "/repos/o/r/contents/.github/workflows/ci.yml");
  assert.equal(contentsRequests[0]?.query?.ref, PULL_HEAD);
});

test("keeps a real @ in a workflow filename and strips a refs suffix without workflow_id", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const contentsPaths: string[] = [];
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) {
      return response({
        total_count: 2,
        workflow_runs: [
          {
            id: 100,
            name: "release",
            path: ".github/workflows/release@2.yml",
            head_sha: shaFor(100),
            head_branch: "feature",
            event: "push",
            created_at: "2026-10-19T10:00:00Z",
            run_attempt: 1,
            conclusion: "success",
            pull_requests: [],
          },
          {
            id: 101,
            name: "CI",
            path: ".github/workflows/ci.yml@refs/heads/main",
            head_sha: shaFor(101),
            head_branch: "main",
            event: "push",
            created_at: "2026-10-19T10:00:00Z",
            run_attempt: 1,
            conclusion: "success",
            pull_requests: [],
          },
        ],
      });
    }
    if (request.path.includes("/contents/")) contentsPaths.push(request.path);
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.deepEqual(result.history.runs.map((run) => run.workflowPath), [".github/workflows/release@2.yml", ".github/workflows/ci.yml"]);
  assert.ok(contentsPaths.some((path) => path.includes("release%402.yml")), "a real @ must stay encoded, not become a ref split");
  assert.equal(result.history.coverage.workflowDefinitions.status, "complete");
});

test("hands unused jobs quota to the definitions stage", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) {
      const workflowRuns = Array.from({ length: 5 }, (_, index) => ({
        id: 100 + index,
        name: "CI",
        path: ".github/workflows/ci.yml",
        workflow_id: 7,
        head_sha: shaFor(index + 1),
        head_branch: "main",
        event: "push",
        created_at: "2026-10-19T10:00:00Z",
        run_attempt: 1,
        conclusion: "success",
        pull_requests: [],
      }));
      return response({ total_count: workflowRuns.length, workflow_runs: workflowRuns });
    }
    return original(request, family);
  };
  const baseConfig = config();
  const tightDefinitions = {
    ...baseConfig,
    history: { ...baseConfig.history, quotas: { discovery: 40, jobs: 220, definitions: 2, policyAndFiles: 80 } },
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: tightDefinitions, now: NOW, transport });
  assert.equal(result.history.runs.length, 5);
  assert.ok(result.history.runs.every((run) => run.definitionResolution === "resolved"));
  assert.equal(result.history.coverage.workflowDefinitions.status, "complete");
  assert.ok(result.budget.snapshot().families.definitions.borrowed > 0);
});

test("rejects before collecting anything when the caller already aborted", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let calls = 0;
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    calls += 1;
    return original(request, family);
  };
  const controller = new AbortController();
  controller.abort(new Error("stop now"));
  await assert.rejects(
    syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, signal: controller.signal }),
    /stop now/,
  );
  assert.equal(calls, 0);
});

test("stops collecting when the caller aborts between runs", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let calls = 0;
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    calls += 1;
    return original(request, family);
  };
  const controller = new AbortController();
  await assert.rejects(
    syncRepositoryHistory({
      owner: "o",
      repo: "r",
      config: config(),
      now: NOW,
      transport,
      signal: controller.signal,
      onProgress: ({ runsProcessed }) => {
        if (runsProcessed === 1) controller.abort(new Error("cancelled by caller"));
      },
    }),
    /cancelled by caller/,
  );
  assert.equal(calls, 6); // repository, workflows, runs, jobs, and two immutable parent definitions
});

test("a genuinely empty run window is complete, not a partial collection", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: 0, workflow_runs: [] });
    return original(request, family);
  };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(result.history.runs.length, 0);
  assert.equal(result.history.coverage.history.status, "complete");
  assert.deepEqual(result.history.coverage.history.reasons, []);
});

test("rejects a lookback outside the config contract before any request", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let calls = 0;
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    calls += 1;
    return original(request, family);
  };
  const tooLong = { ...config(), history: { ...config().history, lookbackDays: 31 } };
  await assert.rejects(
    syncRepositoryHistory({ owner: "o", repo: "r", config: tooLong, now: NOW, transport }),
    /lookbackDays maximum must be <= 30/,
  );
  assert.equal(calls, 0);
});

test("propagates authentication failures instead of recording them", async () => {
  const transport = {
    async get(): Promise<GhResponse> {
      throw new GitHubError("AUTH_REQUIRED", "gh auth login is required", 401);
    },
  } as unknown as GhTransport;
  await assert.rejects(
    syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport }),
    /AUTH_REQUIRED|gh auth login/,
  );
});

function workflowRuns(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: 300 + index,
    name: "CI",
    path: ".github/workflows/ci.yml",
    workflow_id: 7,
    head_sha: shaFor(300 + index),
    head_branch: "main",
    event: "push",
    created_at: "2026-10-19T10:00:00Z",
    run_attempt: 1,
    conclusion: "success",
    pull_requests: [],
  }));
}

function jobResponse(runId: number, page = 1): GhResponse {
  return response({
    total_count: 1,
    jobs: [{
      id: runId * 10 + page,
      name: "build",
      conclusion: "success",
      started_at: "2026-10-19T10:00:10Z",
      completed_at: "2026-10-19T10:01:10Z",
      labels: ["ubuntu-latest"],
      runner_name: "GitHub Actions 1",
    }],
  });
}

for (const scenario of [
  { name: "short terminal page", sizes: [20], totals: [21], complete: false },
  { name: "empty terminal page", sizes: [0], totals: [21], complete: false },
  { name: "a decreasing total across pages", sizes: [10, 10], totals: [21, 20], complete: false },
  { name: "all reported runs collected", sizes: [10, 10], totals: [20, 20], complete: true },
]) {
  test("run listing completeness: " + scenario.name, async (t) => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const runs = workflowRuns(20);
    let pagesRead = 0;
    let offset = 0;
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) {
        const page = pagesRead++;
        assert.ok(page < scenario.sizes.length, "do not probe past a terminal page");
        const items = runs.slice(offset, offset + scenario.sizes[page]!);
        offset += items.length;
        return response({ total_count: scenario.totals[page], workflow_runs: items },
          pagesRead < scenario.sizes.length ? { link: '<https://api.github.com/next>; rel="next"' } : {});
      }
      if (request.path.endsWith("/attempts/1/jobs")) {
        return jobResponse(Number(/\/runs\/(\d+)\//.exec(request.path)?.[1]));
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
    assert.equal(history.runs.length, offset, "keep every successfully collected run");
    assert.equal(pagesRead, scenario.sizes.length);
    assert.equal(history.coverage.history.status, scenario.complete ? "complete" : "partial");
    assert.deepEqual(history.coverage.history.reasons, scenario.complete ? [] : ["RUN_COLLECTION_INCOMPLETE"]);
    const coverage = buildCoverage({ apiVersion: "test", ghVersion: "test",
      requestedFrom: history.requestedFrom, requestedTo: history.requestedTo }, { history: history.coverage.history });
    assert.equal(composeCoverage(coverage, "CD001").writeAllowed, scenario.complete);
    t.diagnostic("collected " + offset + "/" + Math.max(...scenario.totals) + "; writeAllowed=" + scenario.complete);
  });
}

for (const scenario of [
  { name: "short terminal page", sizes: [1], totals: [2], complete: false },
  { name: "empty terminal page", sizes: [0], totals: [1], complete: false },
  { name: "decreasing total", sizes: [1, 1], totals: [3, 2], complete: false },
  { name: "complete multi-page listing", sizes: [1, 1], totals: [2, 2], complete: true },
  { name: "genuinely empty listing", sizes: [0], totals: [0], complete: true },
]) {
  test("job listing completeness: " + scenario.name, async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    let reads = 0;
    transport.get = async (request, family) => {
      if (request.path.endsWith("/attempts/1/jobs")) {
        const page = reads++;
        assert.ok(page < scenario.sizes.length, "never probe beyond the terminal page");
        const body = jobResponse(100, page + 1).body as { jobs: unknown[] };
        return response({ total_count: scenario.totals[page], jobs: body.jobs.slice(0, scenario.sizes[page]) },
          reads < scenario.sizes.length ? { link: '<https://api.github.com/next>; rel="next"' } : {});
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
    assert.equal(reads, scenario.sizes.length);
    assert.equal(history.runs[0]?.jobs.length, scenario.sizes.reduce((sum, size) => sum + size, 0));
    assert.equal(history.coverage.history.status, scenario.complete ? "complete" : "partial");
    assert.deepEqual(history.coverage.history.reasons, scenario.complete ? [] : ["JOB_COLLECTION_INCOMPLETE"]);
    assert.deepEqual(history.missingScopes.filter(scope => scope.family === "jobs"), scenario.complete ? [] : [{
      family: "jobs", resource: "actions.runs.jobs", runId: "100", attempt: 1,
      path: null, pullRequest: null, branch: null, from: null, to: null,
      reason: "JOB_COLLECTION_INCOMPLETE", resumable: true,
    }]);
  });
}

test("job listing completeness counts each attempt independently", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  transport.get = async (request, family) => {
    if (request.path.endsWith("/actions/runs")) {
      return response({ total_count: 1, workflow_runs: workflowRuns(1).map(run => ({ ...run, run_attempt: 2 })) });
    }
    const attempt = /\/attempts\/(\d+)\/jobs$/.exec(request.path)?.[1];
    if (attempt !== undefined) {
      const first = jobResponse(300).body as { jobs: unknown[] };
      const second = jobResponse(300, 2).body as { jobs: unknown[] };
      const jobs = attempt === "2" ? [...first.jobs, ...second.jobs] : first.jobs;
      return response({ total_count: jobs.length, jobs });
    }
    return original(request, family);
  };
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  assert.equal(history.coverage.history.status, "complete");
  assert.deepEqual(history.runs[0]?.jobs.map(job => job.attempt), [2, 2, 1]);
  assert.deepEqual(history.missingScopes.filter(scope => scope.family === "jobs"), []);
});

for (const incomplete of [true, false]) {
  test("job listing completeness gates CD005 eligibility: incomplete=" + incomplete, async (t) => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const runs = workflowRuns(20);
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
      if (request.path.endsWith("/attempts/1/jobs")) {
        const runId = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
        const body = jobResponse(runId).body as { jobs: unknown[] };
        return response({ total_count: incomplete ? 2 : 1, jobs: body.jobs });
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
    const definition = history.runs[0]?.definition;
    assert.ok(definition);
    const coverage = buildCoverage({ apiVersion: history.apiVersion ?? "test", ghVersion: history.ghVersion ?? "test",
      requestedFrom: history.requestedFrom, requestedTo: history.requestedTo }, history.coverage);
    const { findings } = cd005.evaluate({ history, coverage, workflows: [definition], mode: "history",
      generatedAt: NOW.toISOString(), config: config(), identity: { bindingId: "b_test",
        repositoryId: history.repositoryId, repositoryFullName: history.repositoryFullName,
        rootIdentityHash: "sha256:" + "c".repeat(64) } });
    assert.equal(findings.length, 1, "retain the timeout review candidate");
    const finding = findings[0]!;
    t.diagnostic("20 observed samples; patchability=" + finding.patchability);
    assert.equal(finding.patchability, incomplete ? "review-only" : "eligible");
    if (incomplete) assert.ok(finding.blockers.includes("COVERAGE_SUBSET"));
  });
}

test("job pagination keeps new rows after an overlap and counts each id once", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const pages = [[1, 1], [1, 2], [3]];
  let reads = 0;
  transport.get = async (request, family) => {
    if (request.path.endsWith("/attempts/1/jobs")) {
      const page = pages[reads++];
      assert.ok(page, "no unexpected page request");
      const jobs = page.flatMap((id) => (jobResponse(100, id).body as { jobs: unknown[] }).jobs);
      return response({ total_count: 3, jobs }, reads < pages.length
        ? { link: '<https://api.github.com/repositories/1/actions/runs/100/attempts/1/jobs?page=2>; rel="next"' } : {});
    }
    return original(request, family);
  };
  const progress: number[] = [];
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport,
    onProgress: (snapshot) => progress.push(snapshot.jobsFetched) });
  assert.equal(reads, 3);
  assert.deepEqual(history.runs[0]?.jobs.map((job) => job.jobId), ["1001", "1002", "1003"]);
  assert.deepEqual(progress, [3]);
  assert.equal(history.missingScopes.filter((scope) => scope.reason === "JOB_PAGINATION_CHANGED").length, 1);
  assert.equal(history.coverage.history.status, "partial");
});

test("overlapping job pages cannot turn 19 timeout samples into 20", async (t) => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const runs = workflowRuns(19);
  let overlappingReads = 0;
  transport.get = async (request, family) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
    if (request.path.endsWith("/attempts/1/jobs")) {
      const runId = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
      const result = jobResponse(runId);
      if (runId === 300 && ++overlappingReads === 1) {
        return { ...result, headers: { link: '<https://api.github.com/repositories/1/actions/runs/300/attempts/1/jobs?page=2>; rel="next"' } };
      }
      return result;
    }
    return original(request, family);
  };
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport });
  const definition = history.runs[0]?.definition;
  assert.ok(definition);
  const evidence = cd005Recommendations(history, definition.path, definition.sha256, "build");
  t.diagnostic("accepted job rows: " + history.runs.reduce((n, run) => n + run.jobs.length, 0)
    + "; qualifying timeout samples: " + (evidence[0]?.sampleCount ?? 0));
  assert.deepEqual(evidence, [], "duplicate rows must not pass the 20-sample timeout gate");
  assert.equal(history.runs[0]?.jobs.length, 1);
  assert.equal(history.coverage.history.status, "partial");
  assert.ok(history.coverage.history.reasons.includes("JOB_PAGINATION_CHANGED"));
});

for (const emptyNextPage of [false, true]) {
  test("stops non-progressing job pages: empty=" + emptyNextPage, async (t) => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    let reads = 0;
    transport.get = async (request, family) => {
      if (request.path.endsWith("/attempts/1/jobs")) {
        reads += 1;
        const result = emptyNextPage && reads > 1 ? response({ total_count: 1, jobs: [] }) : jobResponse(100);
        return { ...result, headers: { link: '<https://api.github.com/repositories/1/actions/runs/100/attempts/1/jobs?page=2>; rel="next"' } };
      }
      return original(request, family);
    };
    const progress: number[] = [];
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport,
      onProgress: (snapshot) => progress.push(snapshot.jobsFetched) });
    t.diagnostic("job page requests: " + reads + "; stored jobs: " + history.runs[0]?.jobs.length);
    assert.equal(reads, 2);
    assert.equal(history.runs[0]?.jobs.length, 1);
    assert.deepEqual(progress, [1]);
    assert.equal(history.coverage.history.status, "partial");
    const scopes = history.missingScopes.filter((scope) => scope.reason === "JOB_PAGINATION_CHANGED");
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0]?.runId, "100");
    assert.equal(scopes[0]?.attempt, 1);
    assert.equal(scopes[0]?.resumable, true);
  });
}

for (const scenario of [
  { name: "overlapping pages", pages: [[0, 1], [1, 2]], maxRuns: 3, expected: [300, 301, 302], nextOnLast: false },
  { name: "duplicates inside a page", pages: [[0, 0, 1]], maxRuns: 4, expected: [300, 301], nextOnLast: false },
  { name: "duplicate tail at the limit", pages: [[0, 1, 1]], maxRuns: 2, expected: [300, 301], nextOnLast: false },
  { name: "a non-progressing next page", pages: [[0, 1], [0, 1]], maxRuns: 10, expected: [300, 301], nextOnLast: true },
  { name: "an empty page with a next link", pages: [[0, 1], []], maxRuns: 10, expected: [300, 301], nextOnLast: true },
]) {
  test("counts unique runs and degrades coverage for " + scenario.name, async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const runs = workflowRuns(3);
    const jobReads: number[] = [];
    let runReads = 0;
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) {
        const page = scenario.pages[runReads++];
        assert.ok(page, "a page with no new runs must stop pagination");
        const hasNext = runReads < scenario.pages.length || scenario.nextOnLast;
        return response({ total_count: 3, workflow_runs: page.map((index) => runs[index]) },
          hasNext ? { link: '<https://api.github.com/next>; rel="next"' } : {});
      }
      if (request.path.endsWith("/attempts/1/jobs")) {
        const id = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
        jobReads.push(id);
        return jobResponse(id);
      }
      return original(request, family);
    };
    const base = config();
    const result = await syncRepositoryHistory({ owner: "o", repo: "r", now: NOW, transport,
      config: { ...base, history: { ...base.history, maxRuns: scenario.maxRuns } } });
    assert.deepEqual(result.history.runs.map((run) => Number(run.runId)), scenario.expected);
    assert.deepEqual(jobReads.sort(), [...scenario.expected].sort(), "one job collection per unique run");
    assert.equal(runReads, scenario.pages.length);
    assert.equal(result.history.coverage.history.status, "partial");
    assert.ok(result.history.coverage.history.reasons.includes("RUN_PAGINATION_CHANGED"));
    assert.ok(!result.history.coverage.history.reasons.includes("RUN_LIMIT_REACHED"));
  });
}

test("collects jobs with bounded concurrency while keeping repository order", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const runs = workflowRuns(4);
  let active = 0;
  let maxActive = 0;
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
    if (request.path.endsWith("/attempts/1/jobs")) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      const runId = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
      return jobResponse(runId);
    }
    return original(request, family);
  };
  const base = config();
  const concurrent = { ...base, history: { ...base.history, concurrentRequests: 2 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: concurrent, now: NOW, transport });
  assert.equal(maxActive, 2, "no more than concurrentRequests job reads may be in flight");
  assert.deepEqual(result.history.runs.map((run) => run.runId), ["300", "301", "302", "303"]);
  assert.ok(result.history.runs.every((run) => run.jobs.length === 1));
});

test("records a jobs failure for only the affected run and completes the sync", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const runs = workflowRuns(2);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
    if (request.path.includes("/actions/runs/301/")) {
      throw new GitHubError("PERMISSION_DENIED", "Resource not accessible by integration", 403);
    }
    if (request.path.endsWith("/attempts/1/jobs")) {
      const runId = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
      return jobResponse(runId);
    }
    return original(request, family);
  };
  const base = config();
  const concurrent = { ...base, history: { ...base.history, concurrentRequests: 2 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: concurrent, now: NOW, transport });
  assert.deepEqual(result.history.runs.map((run) => run.runId), ["300", "301"]);
  assert.equal(result.history.runs[0]?.jobs.length, 1);
  assert.equal(result.history.runs[1]?.jobs.length, 0);
  const jobScopes = result.history.missingScopes.filter((scope) => scope.family === "jobs");
  assert.equal(jobScopes.length, 1);
  assert.equal(jobScopes[0]?.runId, "301");
  assert.equal(result.history.coverage.history.status, "partial");
});

test("aborts the whole sync when one concurrent job read needs authentication", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const runs = workflowRuns(2);
  (transport as unknown as { get: typeof original }).get = async (request: { readonly path: string }, family: Parameters<typeof original>[1]) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
    if (request.path.includes("/actions/runs/301/")) {
      throw new GitHubError("AUTH_REQUIRED", "gh auth login is required", 401);
    }
    return original(request, family);
  };
  const base = config();
  const concurrent = { ...base, history: { ...base.history, concurrentRequests: 2 } };
  await assert.rejects(
    syncRepositoryHistory({ owner: "o", repo: "r", config: concurrent, now: NOW, transport }),
    /gh auth login/,
  );
});

test("records a jobs page cap once while collecting runs concurrently", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  const runs = workflowRuns(2);
  transport.get = async (request, family) => {
    if (request.path.endsWith("/actions/runs")) return response({ total_count: runs.length, workflow_runs: runs });
    if (/\/attempts\/\d+\/jobs$/.test(request.path)) {
      const runId = Number(/\/actions\/runs\/(\d+)\//.exec(request.path)?.[1]);
      return response(
        { total_count: 999, jobs: [{
          id: runId * 100 + Number(request.query?.page ?? "1"),
          name: "build",
          conclusion: "success",
          started_at: "2026-10-19T10:00:10Z",
          completed_at: "2026-10-19T10:01:10Z",
          labels: ["ubuntu-latest"],
          runner_name: "GitHub Actions 1",
        }] },
        { link: '<https://api.github.com/repositories/1/actions/runs/' + String(runId) + '/attempts/1/jobs?page=2>; rel="next"' },
      );
    }
    return original(request, family);
  };
  const base = config();
  const concurrent = { ...base, history: { ...base.history, concurrentRequests: 2 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: concurrent, now: NOW, transport });
  assert.equal(result.history.runs[0]?.jobs.length, 10);
  assert.equal(result.history.runs[1]?.jobs.length, 10);
  assert.deepEqual(result.history.coverage.history.reasons, ["JOB_PAGE_LIMIT_REACHED"]);
  assert.equal(result.history.missingScopes.filter((scope) => scope.family === "jobs").length, 2);
});

test("caps the total request budget with maxRequests", async () => {
  const base = config();
  const capped = { ...base, history: { ...base.history, maxRequests: 250 } };
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: capped, now: NOW, transport: fakeTransport() });
  assert.equal(result.budget.limit, 250);
  assert.equal(result.budget.remaining, 250);
});


test("CD003 fetches an immutable run diff once per base/head pair", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let compares = 0;
  transport.get = async (request, family) => {
    if (request.path.endsWith("/actions/runs")) {
      const workflow_runs = workflowRuns(2).map((run) => ({ ...run, event: "pull_request", head_sha: PULL_HEAD, pull_requests: [pullRef()] }));
      return response({ total_count: workflow_runs.length, workflow_runs });
    }
    if (request.path.includes("/compare/")) {
      compares++;
      assert.ok(request.path.endsWith(PULL_BASE + "..." + PULL_HEAD));
      return response({ base_commit: { sha: PULL_BASE }, files: [{ filename: "src/old.ts", previous_filename: "README.md" }] });
    }
    return original(request, family);
  };
  const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD003"] });
  assert.equal(compares, 1);
  assert.deepEqual(history.runs.map((run) => run.pullDiffs?.[0]?.files), [
    ["src/old.ts", "README.md"], ["src/old.ts", "README.md"],
  ]);
});

for (const kind of ["merge", "wrong-parent", "different-bytes", "fork"] as const) {
  test("PR workflow proof " + kind + " does not fall back to a moving merge ref", async () => {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const merge = "c".repeat(40);
    const pull = pullRef();
    if (kind === "fork") pull.head.repo.id = 999;
    const refs: string[] = [];
    transport.get = async (request, family) => {
      if (request.path.endsWith("/actions/runs")) {
        const head_sha = kind === "merge" || kind === "wrong-parent" ? merge : PULL_HEAD;
        return response({ total_count: 1, workflow_runs: [{ ...workflowRuns(1)[0], event: "pull_request", head_sha, pull_requests: [pull] }] });
      }
      if (request.path.endsWith("/git/commits/" + merge)) {
        assert.equal(family, "definitions");
        return response({ sha: merge, parents: [{ sha: PULL_BASE }, { sha: kind === "merge" ? PULL_HEAD : "d".repeat(40) }] });
      }
      if (request.path.includes("/contents/")) {
        const ref = request.query?.ref ?? "";
        refs.push(ref);
        const text = kind === "different-bytes" && ref === PULL_HEAD ? WORKFLOW + "# different\n" : WORKFLOW;
        return response({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
      }
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD001"] });
    const run = history.runs[0]!;
    assert.equal(run.jobs.length, 1, "runner time remains observable without the definition");
    if (kind === "merge") {
      assert.deepEqual(refs, [merge]);
      assert.equal(run.definitionResolution, "resolved");
      assert.equal(run.definitionEvidence?.kind, "merge-commit");
      assert.deepEqual(run.definitionEvidence?.refs, [merge]);
    } else {
      assert.deepEqual(refs, kind === "different-bytes" ? [PULL_BASE, PULL_HEAD] : []);
      assert.equal(run.definition, null);
      assert.equal(run.definitionEvidence, undefined);
      assert.equal(history.coverage.workflowDefinitions.status, "partial");
      assert.equal(history.coverage.workflowDefinitions.missingScopes[0]?.reason,
        kind === "fork" ? "PR_SNAPSHOT_UNVERIFIABLE" : "PR_MERGE_DEFINITION_UNVERIFIABLE");
    }
  });
}

test("optional PR, protection and artifact families follow the selected rules", async () => {
  for (const enabledRules of [["CD005"], ["CD003"], ["CD008"]]) {
    const transport = fakeTransport();
    const original = transport.get.bind(transport);
    const calls: string[] = [];
    transport.get = async (request, family) => {
      calls.push(request.path);
      return original(request, family);
    };
    const { history } = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules });
    assert.equal(calls.some((path) => path.includes("/compare/")), enabledRules.includes("CD003"));
    assert.equal(calls.some((path) => path.includes("/rules/branches/")), enabledRules.includes("CD003"));
    assert.equal(calls.some((path) => path.endsWith("/actions/artifacts")), enabledRules.includes("CD008"));
    assert.equal(calls.some((path) => path.endsWith("/artifact-and-log-retention")), enabledRules.includes("CD008"));
    assert.equal(calls.some((path) => path.includes("/pulls/")), false);
    if (!enabledRules.includes("CD003")) assert.deepEqual(history.coverage.changedFiles.reasons, ["NOT_REQUESTED"]);
    if (!enabledRules.includes("CD008")) assert.deepEqual(history.coverage.retentionPolicy.reasons, ["NOT_REQUESTED"]);
  }
});

test("quality sync collects supplemental PR files while normal report rules stay unchanged", async () => {
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let compares = 0;
  transport.get = async (request, family) => {
    if (request.path.includes("/compare/")) compares++;
    return original(request, family);
  };
  const options = { owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD001"] as const };
  const workflows = [parseWorkflow(".github/workflows/ci.yml", WORKFLOW)];
  const normal = await collectWorkspaceHistory(process.cwd(), workflows, options);
  assert.equal(compares, 0);
  const quality = await collectWorkspaceHistory(process.cwd(), workflows, { ...options, reviewQuality: true });
  assert.ok(compares > 0);
  assert.ok(quality.history.runs.some((run) => run.pullDiffs?.some((diff) => diff.files !== null)));
  assert.deepEqual(quality.report.ruleResults.map((row) => row.ruleId), normal.report.ruleResults.map((row) => row.ruleId));
});

test("sync preserves cost evidence and only standard public jobs qualify as free", async () => {
  const result = await syncRepositoryHistory({ owner: "o", repo: "r", config: config(), now: NOW,
    transport: fakeTransport(), enabledRules: ["CD005"] });
  const history = historyFromRecord(historyRecord(result.history));
  assert.equal(history.repositoryOwnerType, "Organization");
  assert.equal(history.repositoryVisibility, "public");
  const run = history.runs[0]!;
  const job = run.jobs[0]!;
  assert.equal(job.runnerGroupName, "GitHub Actions");
  const binding = createLocalBinding(process.cwd(), NOW.toISOString(), { repositoryFullName: "o/r" }).binding;
  function metrics(jobs: typeof run.jobs) {
    return buildHistoryReport({ binding, workflows: [], config: DEFAULT_CONFIG, generatedAt: NOW.toISOString(),
      history: { ...history, runs: [{ ...run, jobs }] }, enabledRules: [] }).report.metrics;
  }
  assert.equal(metrics([job]).estimatedMarginalUsd.basis, RUNNER_COST.free);
  assert.equal(metrics([job]).actualBilledUsd.status, "unknown");
  assert.notEqual(metrics([{ ...job, runnerGroupName: null }]).estimatedMarginalUsd.basis, RUNNER_COST.free);
  const large = { ...job, jobId: "12", sku: null, labels: ["macos-15-xlarge"] };
  assert.equal(metrics([large]).estimatedMarginalUsd.basis, RUNNER_COST.larger);
  assert.equal(metrics([job, large]).estimatedMarginalUsd.status, "unknown");
  assert.equal(metrics([job, large]).estimatedMarginalUsd.basis, RUNNER_COST.mixed);
  const self = metrics([{ ...job, labels: ["self-hosted", "linux"], sku: null }]);
  assert.equal(self.estimatedMarginalUsd.status, "not_applicable");
  assert.equal(self.observedRunnerSeconds.value, 60);
  assert.equal(metrics([]).estimatedMarginalUsd.status, "unknown");
});

test("billing is opt-in and does not replace history metrics or break sync on denial", async t => {
  const dir = mkdtempSync(join(tmpdir(), "diet-billing-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const transport = fakeTransport();
  const original = transport.get.bind(transport);
  let calls = 0;
  transport.get = async (request, family) => {
    if (!request.path.includes("/settings/billing/")) return original(request, family);
    calls++;
    if (calls === 1) throw new GitHubError("PERMISSION_DENIED", "private detail", 403);
    return response({ organization: "o", timePeriod: { year: 2026, month: 10 }, usageItems: [
      { product: "Actions", unitType: "minutes", grossQuantity: 600, grossAmount: 5, discountAmount: 2, netAmount: 3 },
    ] });
  };
  const options = { usageCache: PatchStore.open(dir).billing.usage, owner: "o", repo: "r", config: config(), now: NOW, transport, enabledRules: ["CD005"] as const };
  const normal = await syncRepositoryHistory(options);
  assert.equal(calls, 0);
  assert.equal(normal.history.monthlyUsage, undefined);
  const denied = await syncRepositoryHistory({ ...options, billingUsage: true });
  assert.equal(denied.monthlyUsage?.status, "permission");
  assert.doesNotMatch(JSON.stringify(denied.history), /private detail/);
  assert.deepEqual(denied.history.coverage, normal.history.coverage);
  const { history, report, synced } = await collectWorkspaceHistory(process.cwd(), [], { ...options, billingUsage: true });
  const stored = historyFromRecord(historyRecord(history));
  assert.equal(stored.monthlyUsage, undefined);
  assert.ok(synced.monthlyUsage?.status === "available");
  assert.equal(synced.monthlyUsage.netUsd, "3");
  assert.equal(report.metrics.actualBilledUsd.status, "unknown");
  assert.equal(report.metrics.estimatedMarginalUsd.value, "0.000000");
  assert.equal(calls, 2);
  const cached = await syncRepositoryHistory({ ...options, billingUsage: true });
  assert.deepEqual(cached.monthlyUsage, synced.monthlyUsage);
  assert.equal((await syncRepositoryHistory(options)).monthlyUsage, undefined);
  assert.equal(calls, 2, "no extra billing requests on cache hit or after opt-out");
});
