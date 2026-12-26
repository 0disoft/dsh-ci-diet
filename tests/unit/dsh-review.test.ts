import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { measureChangeEffect } from "../../src/core/analysis/change-effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ReviewService, registerReview, REVIEW_CHANNEL, REVIEW_ENDPOINT } from "../../src/dsh/host/review.ts";
import { usageScope } from "../../src/core/billing/usage-cache.ts";
import { PRICING_SNAPSHOT } from "../../src/core/data/index.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { defaultPluginSettings, engineSettingsOf } from "../../src/core/config/plugin-settings.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { buildPatchPlan, buildPolicySnapshots, dependencyHashOf } from "../../src/core/patch/plan.ts";
import { planConcurrencyEdit } from "../../src/core/patch/edits.ts";
import { createAttestation } from "../../src/core/patch/attestation.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import { runStaticScan } from "../../src/core/scan/scan.ts";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { digestOf } from "../../src/shared/cdj1.ts";

const SOURCE = "on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
type ReviewView = Extract<Awaited<ReturnType<ReviewService["execute"]>>, { changes: unknown[] }>;
function fixture(t: { after(fn: () => void): void }) {
  const temp = mkdtempSync(join(tmpdir(), "ci-diet-review-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = realpathSync(temp);
  const workflowPath = ".github/workflows/ci.yml";
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  const file = join(root, workflowPath);
  writeFileSync(file, SOURCE);
  const now = new Date();
  const binding = createLocalBinding(root, now.toISOString(), { repositoryFullName: "owner/repo" }).binding;
  const stateDir = join(root, "state");
  const store = PatchStore.open(stateDir);
  store.saveBinding(binding);
  const workflow = parseWorkflow(workflowPath, SOURCE);
  const edit = planConcurrencyEdit(SOURCE, workflow, binding.repositoryId).edit!;
  const attestation = createAttestation({ bindingId: binding.bindingId, workflowPath, workflowHash: workflow.sha256,
    dependencyHash: dependencyHashOf([]), scope: "workflow", jobKey: null, stepKey: null,
    claims: { ciOnly: true, replaceSafe: true, artifactPurpose: "unknown", consumerMinDays: null, reviewedOpaqueNodes: [] },
    evidenceRefs: ["test:review"], issuedBy: { channel: "human-cli", subjectId: "tester" }, now });
  store.saveAttestation(attestation);
  const fetchedAt = now.toISOString();
  store.saveHistory(binding.bindingId, {
    repositoryId: binding.repositoryId, repositoryFullName: "owner/repo", defaultBranch: "main",
    requestedFrom: fetchedAt, requestedTo: fetchedAt, runs: [], pulls: new Map(), workflows: [], artifacts: [],
    protection: { defaultBranch: "main", ruleCount: 0, classicProtection: true, fetchedAt },
    retention: { days: 90, maximumAllowedDays: 90, fetchedAt },
    coverage: buildCoverage({ apiVersion: "2026-03-10", ghVersion: "gh 2", requestedFrom: fetchedAt, requestedTo: fetchedAt }, {}),
    missingScopes: [],
  });
  const built = buildPatchPlan({ binding, workflow, text: SOURCE, edits: [edit], attestations: [attestation],
    policies: buildPolicySnapshots({ binding, protection: { defaultBranch: "main", ruleCount: 0, classicProtection: true, fetchedAt: now.toISOString() },
      retention: { days: 90, maximumAllowedDays: 90, fetchedAt: now.toISOString() }, now }), blockers: [], coverageWriteAllowed: true, now });
  store.savePlan(built.plan, { coverageWriteAllowed: true, reportId: null });
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
  let enabled = true;
  const service = new ReviewService((id) => { if (id !== "session") throw new Error("SESSION_NOT_FOUND"); return root; },
    () => ({ engine, localApplyEnabled: enabled }));
  const call = (action: string, extra = {}) => service.execute({ sessionId: "session", action, ...extra }, "browser", new AbortController().signal);
  return { root, file, stateDir, store, binding, plan: built.plan, call, service, engine, disable: () => { enabled = false; } };
}

test("dashboard lists an actionable draft until its workflow changes or a reviewer approves it", async t => {
  const f = fixture(t);
  const check = async (expected: number) => {
    const view = await f.call("load", { compact: true, dashboard: true });
    assert.ok("dashboard" in view && view.dashboard && view.tasks);
    assert.equal(view.dashboard.approvals, expected);
    assert.deepEqual(view.tasks.filter(task => task.stage === "approvals").map(task => task.id),
      expected ? [f.plan.planId] : []);
  };
  assert.equal(f.plan.status.state, "draft");
  await check(1);
  writeFileSync(f.file, SOURCE + "# changed\n");
  await check(0);
  writeFileSync(f.file, SOURCE);
  await check(1);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  await check(0);
});

test("dashboard requests renewed approval exactly at expiry and stops at plan expiry", async t => {
  const f = fixture(t);
  const approve = () => f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const pending = async (expected: number) => {
    const view = await f.call("load", { dashboard: true });
    assert.ok("dashboard" in view && view.dashboard && view.tasks);
    assert.equal(view.dashboard.approvals, expected);
    assert.deepEqual(view.tasks.filter(task => task.stage === "approvals").map(task => task.id),
      expected ? [f.plan.planId] : []);
  };
  await approve();
  const expires = Date.parse(f.store.readNonce(f.plan.planId)!.createdAt) + f.engine.config.apply.approvalTtlSeconds * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: expires - 1 });
  await pending(0);
  t.mock.timers.tick(1);
  await pending(1);
  await approve();
  await pending(0);
  t.mock.timers.setTime(Date.parse(f.plan.payload.expiresAt));
  await pending(0);
});

test("review approves as human-ui, applies once, and restores original bytes", async (t) => {
  const f = fixture(t);
  const initial = await f.call("load") as { plans: { sourceValid: boolean; diff: unknown[] }[] };
  assert.equal(initial.plans[0]!.sourceValid, true);
  assert.ok(initial.plans[0]!.diff.length > 0);
  await assert.rejects(f.call("approve", { id: f.plan.planId, confirmation: "wrong" }), /NONCE_INVALID/);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  assert.equal(f.store.readNonce(f.plan.planId)?.channel, "human-ui");
  const applied = await f.call("apply", { id: f.plan.planId }) as { state: string; change: { changeId: string } };
  assert.equal(applied.state, "applied");
  assert.match(readFileSync(f.file, "utf8"), /concurrency/);
  await assert.rejects(f.call("apply", { id: f.plan.planId }), /SOURCE_HASH_MISMATCH|PLAN_ALREADY_USED/);
  const changeId = applied.change.changeId;
  const progress = await f.call("load", { compact: true, dashboard: true });
  assert.ok("tasks" in progress && progress.tasks);
  const task = progress.tasks.find(item => item.id === changeId);
  assert.ok(task && "reason" in task);
  assert.equal(task.stage, "collect");
  assert.equal(task.reason, "TRANSITION_REQUIRED");
  assert.equal(f.store.readChange(changeId)?.state, "APPLIED");
  await assert.rejects(f.call("revert", { id: changeId }), /CONFIRMATION_REQUIRED/);
  assert.equal((await f.call("revert", { id: changeId, confirmation: changeId }) as { state: string }).state, "REVERTED");
  const reverted = await f.call("load", { compact: true, dashboard: true });
  assert.ok("tasks" in reverted && reverted.tasks);
  assert.equal(reverted.tasks.some(item => item.id === changeId), false);
  await assert.rejects(f.call("suggest", { id: changeId }), /CHANGE_NOT_APPLIED/);
  assert.equal(readFileSync(f.file, "utf8"), SOURCE);
});

test("review fails closed for changed/deleted source, disabled writes and foreign plans", async (t) => {
  const f = fixture(t);
  writeFileSync(f.file, SOURCE + "# changed\n");
  const data = await f.call("load") as { plans: { sourceValid: boolean; diff: unknown[]; blockers: string[] }[] };
  assert.equal(data.plans[0]!.sourceValid, false);
  assert.deepEqual(data.plans[0]!.diff, []);
  await assert.rejects(f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) }), /SOURCE_HASH_MISMATCH/);
  rmSync(f.file);
  assert.match(JSON.stringify(await f.call("load")), /SOURCE_UNAVAILABLE/);
  f.disable();
  await assert.rejects(f.call("approve", { id: f.plan.planId }), /LOCAL_APPLY_DISABLED/);
  await assert.rejects(f.call("revert", { id: "foreign" }), /LOCAL_APPLY_DISABLED/);
  const other = new ReviewService(() => tmpdir(), () => ({ engine: f.engine, localApplyEnabled: true }));
  await assert.rejects(other.execute({ action: "apply", sessionId: "session", id: f.plan.planId }, "browser", new AbortController().signal), /BINDING_NOT_FOUND/);
  await assert.rejects(f.call("load", { cwd: tmpdir() }), /INVALID_REQUEST/);
});

test("review reads each workflow once per load and refreshes before approval", async (t) => {
  const f = fixture(t);
  const otherPath = ".github/workflows/other.yml";
  const otherFile = join(f.root, otherPath);
  writeFileSync(otherFile, SOURCE);
  // Forty plans across two workflows, including an outdated source hash.
  for (let i = 1; i < 40; i += 1) {
    const payload = { ...f.plan.payload,
      workflowPath: i < 20 ? f.plan.payload.workflowPath : otherPath,
      createdAt: new Date(Date.now() + i * 1000).toISOString(),
      sourceHash: i === 1 ? "sha256:" + "0".repeat(64) : f.plan.payload.sourceHash };
    const planDigest = digestOf(payload);
    f.store.savePlan({ ...f.plan, payload, planDigest, planId: "p_" + planDigest.slice(7, 31) },
      { coverageWriteAllowed: true, reportId: null });
  }
  const planFiles = new Set(readdirSync(join(f.stateDir, "plans")).map((file) => join(f.stateDir, "plans", file)));
  const planBytes = [...planFiles].reduce((total, file) => total + readFileSync(file).byteLength, 0);
  let planReads = 0, bytesRead = 0;
  const reads = new Map<string, number>();
  let unreadable = false;
  const read = fs.readFileSync;
  const mocked = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === f.file || args[0] === otherFile) reads.set(args[0], (reads.get(args[0]) ?? 0) + 1);
    if (args[0] === f.file && unreadable) throw Object.assign(new Error("unreadable workflow"), { code: "EACCES" });
    const result = read(...args);
    if (planFiles.has(String(args[0]))) {
      planReads += 1;
      bytesRead += Buffer.byteLength(result);
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    type Loaded = { plans: { sourceValid: boolean; diff: unknown[]; blockers: string[] }[] };
    const initial = await f.call("load") as Loaded;
    t.diagnostic("plan JSON reads: " + planReads + "; bytes: " + bytesRead + "; single-pass bytes: " + planBytes);
    assert.equal(planReads, 80, "40 plans and their metadata must each be read once per load");
    assert.equal(bytesRead, planBytes);
    assert.equal(initial.plans.length, 40);
    assert.equal(initial.plans.filter((plan) => plan.sourceValid).length, 39);
    const outdated = initial.plans.find((plan) => !plan.sourceValid)!;
    assert.ok(outdated.blockers.includes("SOURCE_HASH_MISMATCH"));
    assert.deepEqual(outdated.diff, []);
    assert.deepEqual([...reads.values()], [1, 1], "40 previews must read only two workflow sources");
    t.diagnostic("workflow reads: 40 -> 2; source bytes: " + 40 * Buffer.byteLength(SOURCE) + " -> " + 2 * Buffer.byteLength(SOURCE));

    writeFileSync(f.file, SOURCE + "# changed\n");
    await assert.rejects(f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) }), /SOURCE_HASH_MISMATCH/);
    const updated = await f.call("load") as Loaded;
    assert.equal(updated.plans.filter((plan) => plan.sourceValid).length, 20);
    assert.equal(reads.get(f.file), 3, "approval and reload must each read fresh source");
    assert.equal(reads.get(otherFile), 2);

    unreadable = true;
    const inaccessible = await f.call("load") as Loaded;
    assert.equal(inaccessible.plans.filter((plan) => plan.blockers.includes("SOURCE_UNAVAILABLE")).length, 20);
    assert.equal(reads.get(f.file), 4, "an unreadable source is attempted once per load");
    unreadable = false;
    rmSync(f.file);
    const deleted = await f.call("load") as Loaded;
    assert.equal(deleted.plans.filter((plan) => plan.blockers.includes("SOURCE_UNAVAILABLE")).length, 20);
    writeFileSync(f.file, SOURCE);
    const restored = await f.call("load") as Loaded;
    assert.equal(restored.plans.filter((plan) => plan.sourceValid).length, 39, "failed reads must not survive a request");
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("loading the review validates each change journal once while looking up measurements", async (t) => {
  const f = fixture(t);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const applied = await f.call("apply", { id: f.plan.planId });
  assert.ok("change" in applied && applied.change !== null);
  const changeIds = [applied.change.changeId];
  for (let index = 0; index < 31; index++) {
    const changeId = "c_" + index.toString(16).padStart(16, "0");
    changeIds.push(changeId);
    f.store.saveChange({ ...applied.change, changeId });
  }

  const journalPaths = new Set(changeIds.map((id) => join(f.stateDir, "changes", id + ".json")));
  const measurementPaths = new Set(changeIds.map((id) => join(f.stateDir, "cache", "effect-" + id + ".json")));
  const journalReads = new Map<string, number>(), measurementReads = new Set<string>();
  const read = fs.readFileSync;
  const spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    const path = String(args[0]);
    if (journalPaths.has(path)) journalReads.set(path, (journalReads.get(path) ?? 0) + 1);
    if (measurementPaths.has(path)) measurementReads.add(path);
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const view = await f.call("load");
    assert.ok("changes" in view && view.changes !== undefined);
    assert.deepEqual(view.changes.map(({ changeId }) => changeId).sort(), changeIds.sort());
    assert.deepEqual(journalReads, new Map([...journalPaths].map((path) => [path, 1])));
    assert.deepEqual(measurementReads, measurementPaths);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("review reloads coverage metadata for approval and apply and fails closed when missing or malformed", async (t) => {
  const f = fixture(t);
  await f.call("load");
  const metaPath = join(f.stateDir, "plans", f.plan.planId + ".meta.json");
  const setCoverage = (allowed: unknown) => writeFileSync(metaPath, JSON.stringify({ coverageWriteAllowed: allowed, reportId: null }));
  const approval = { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) };
  setCoverage(false);
  await assert.rejects(f.call("approve", approval), /COVERAGE_INSUFFICIENT_FOR_WRITE/);
  assert.equal(f.store.readNonce(f.plan.planId), null);
  rmSync(metaPath);
  const missing = await f.call("load") as { plans: { blockers: string[] }[] };
  assert.ok(missing.plans[0]!.blockers.includes("COVERAGE_INSUFFICIENT_FOR_WRITE"));
  setCoverage("true");
  await assert.rejects(f.call("load"), /PlanMeta schema mismatch/);
  setCoverage(true);
  await f.call("approve", approval);
  setCoverage(false);
  await assert.rejects(f.call("apply", { id: f.plan.planId }), /COVERAGE_INSUFFICIENT_FOR_WRITE/);
  assert.equal(readFileSync(f.file, "utf8"), SOURCE);
});

test("read-only report load scopes binding and never creates directories or repairs index", async (t) => {
  const f = fixture(t);
  const scan = runStaticScan({ workspaceRoot: f.root });
  // Use the same binding; static scans may have a distinct remote identity.
  f.store.saveReport({ ...scan.report, bindingId: f.binding.bindingId });
  const indexes = join(f.stateDir, "index");
  for (const file of readdirSync(indexes)) rmSync(join(indexes, file));
  const loaded = await f.call("load") as { report: { reportId: string } };
  assert.equal(loaded.report.reportId, scan.report.reportId);
  assert.deepEqual(readdirSync(indexes), []);
  const absent = join(f.root, "absent");
  const service = new ReviewService(() => f.root, () => ({ engine: { ...f.engine, stateDir: absent }, localApplyEnabled: false }));
  const result = await service.execute({ action: "load", sessionId: "session" }, "browser", new AbortController().signal) as { report: unknown };
  assert.equal(result.report, null);
  assert.equal(existsSync(absent), false);
});

test("review keeps approval TTL enforcement in the existing apply engine", async (t) => {
  const f = fixture(t);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const nonce = f.store.readNonce(f.plan.planId)!;
  f.store.saveNonce(f.plan.planId, { ...nonce, createdAt: new Date(Date.now() - 601_000).toISOString() });
  const result = await f.call("apply", { id: f.plan.planId }) as { state: string; reasons: readonly string[] };
  assert.equal(result.state, "not_applied");
  assert.ok(result.reasons.includes("NONCE_INVALID"));
  assert.equal(readFileSync(f.file, "utf8"), SOURCE);
});

test("review respects zero as a disabled workflow size limit", async (t) => {
  const f = fixture(t);
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir: f.stateDir, storageWorkflowMaxBytes: 0 });
  const service = new ReviewService(() => f.root, () => ({ engine, localApplyEnabled: true }));
  const result = await service.execute({ action: "load", sessionId: "session" }, "browser", new AbortController().signal) as { plans: { sourceValid: boolean }[] };
  assert.equal(result.plans[0]!.sourceValid, true);
});

for (const host of ["0.2", "0.3"]) {
  test("browser review requires an active owner browser before resolving a session on DSH " + host, async (t) => {
    const f = fixture(t);
    type Route = { path: string; methods: string[]; requestBody: string; fetch(request: Request): Promise<Response> };
    type Admission = { rejection: number } | { peer: { id: string; principal: { kind: string } } };
    let admission: Admission = { rejection: 401 };
    let announceRoute: (route: Route) => void = (route) => { throw new Error("Unexpected route " + route.path); };
    const mounted = new Promise<Route>((resolve) => { announceRoute = resolve; });
    const connection = {
      browserPeer: { id: "browser" },
      admit: () => admission,
      fetch: { register(route: Route) { announceRoute(route); return async () => {}; } },
    };
    const browserId = host === "0.3" ? "login" : "browser";
    const sessionReads: string[] = [];
    const modelTools: unknown[] = [];
    const ctx = new Context();
    const dispose = [
      ctx.provide("connection", connection),
      ctx.provide("sessions", { get(id: string) { sessionReads.push(id); return { header: { cwd: f.root } }; } }),
      ctx.provide("webServer", {}),
      ctx.provide("tools", { register(tool: unknown) { modelTools.push(tool); } }),
    ];
    t.after(async () => { for (const release of dispose.reverse()) await release(); });
    if (host === "0.3") {
      dispose.push(ctx.provide("connection.authentication", {}));
      dispose.push(ctx.provide("deviceHub", { hasPresence: (peer: { id: string }) => peer.id === browserId }));
    }
    registerReview(ctx, () => ({ engine: f.engine, localApplyEnabled: true }));
    const route = await mounted;
    assert.equal(route.path, REVIEW_CHANNEL + "/" + REVIEW_ENDPOINT);
    assert.deepEqual(route.methods, ["POST"]);
    assert.equal(route.requestBody, "buffered");
    const request = () => new Request("http://localhost" + route.path, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: "test", method: REVIEW_ENDPOINT, payload: { action: "load", sessionId: "session" } }),
    });
    const deniedAdmissions: Admission[] = [
      { rejection: 401 },
      { peer: { id: "api-owner", principal: { kind: "owner" } } },
      { peer: { id: browserId, principal: { kind: "guest" } } },
    ];
    if (host === "0.3") deniedAdmissions.push({ peer: { id: "browser", principal: { kind: "owner" } } });
    for (const deniedAdmission of deniedAdmissions) {
      admission = deniedAdmission;
      const denied = await route.fetch(request());
      assert.equal(denied.status, 403);
      assert.equal(await denied.text(), "BROWSER_OWNER_REQUIRED");
      assert.deepEqual(sessionReads, []);
    }

    admission = { peer: { id: browserId, principal: { kind: "owner" } } };
    const allowed = await route.fetch(request());
    assert.equal(allowed.status, 200);
    const reply: unknown = await allowed.json();
    assert.ok(reply !== null && typeof reply === "object" && "result" in reply);
    const result = reply.result;
    assert.ok(result !== null && typeof result === "object" && "ok" in result);
    assert.equal(result.ok, true);
    assert.deepEqual(sessionReads, ["session"]);
    assert.deepEqual(modelTools, []);
  });
}

test("review sends only chart data while preserving full measurement evidence in the cache", async (t) => {
  const f = fixture(t);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const applied = await f.call("apply", { id: f.plan.planId }) as { change: { changeId: string } };
  const change = f.store.readChange(applied.change.changeId)!;
  const sample = (id: number, before: boolean) => ({ id, attempt: 1, conclusion: "success",
    workflowHash: before ? change.before.hash : change.after.hash,
    observation: { id, attempt: 1, repository: "owner/repo", workflow: change.workflowPath, branch: "main", event: "push", sha: String(id),
      timing: { startedAt: "2026-10-25T00:00:00Z", graph: null },
      jobs: Array.from({ length: 100 }, (_, j) => ({ name: "job_" + j, labels: ["ubuntu-latest"], seconds: before ? 60 : 50,
        startedAt: "2026-10-25T00:00:05Z", completedAt: before ? "2026-10-25T00:01:05Z" : "2026-10-25T00:00:55Z",
        steps: Array.from({ length: 20 }, (_, s) => ({ name: "step_" + s, seconds: 2 })) })) } });
  const before = Array.from({ length: 10 }, (_, i) => sample(i + 1, true));
  const after = Array.from({ length: 10 }, (_, i) => sample(i + 101, false));
  const effect = measureChangeEffect(change, before, after);
  f.store.saveMeasurement(effect, new Date());
  const cache = join(f.stateDir, "cache", "effect-" + change.changeId + ".json");
  const original = readFileSync(cache, "utf8");
  const saved = f.store.readMeasurement(change.changeId)!;
  const view = await f.call("load") as ReviewView;
  const measurement = view.changes[0]!.measurement;
  assert.ok(measurement !== null);
  const fullBytes = Buffer.byteLength(JSON.stringify(saved));
  const viewBytes = Buffer.byteLength(JSON.stringify(measurement));
  t.diagnostic(JSON.stringify({ fullBytes, viewBytes, runs: 20, jobsPerRun: 100, stepsPerJob: 20 }));
  assert.equal("comparisons" in measurement.effect, false);
  assert.ok(viewBytes < fullBytes / 20, "browser payload must omit unused raw evidence");
  assert.equal(measurement.measuredAt, saved.measuredAt);
  assert.equal(measurement.effect.observedReductionSeconds, effect.observedReductionSeconds);
  assert.deepEqual(measurement.effect.criticalPathScenario, { status: "unavailable", reason: "VERIFIED_TRANSITION_REQUIRED" });
  assert.deepEqual(measurement.effect.before.observedExecutionSpan, { samples: 10, medianSeconds: 65 });
  assert.deepEqual(measurement.effect.after.observedExecutionSpan, { samples: 10, medianSeconds: 55 });
  assert.deepEqual(measurement.effect.blockers, effect.blockers);
  assert.deepEqual(measurement.effect.warnings, effect.warnings);
  for (const phase of ["before", "after"] as const) {
    for (const key of ["selectedRuns", "successes", "failures", "otherConclusions", "successRate", "rerunRate",
      "rerunAttempts", "meanSuccessfulRunnerSeconds"] as const) assert.equal(measurement.effect[phase][key], effect[phase][key]);
    assert.deepEqual(measurement.effect[phase].runs, effect[phase].runs.map(({ id, attempt, observation }) => ({ id, attempt, observation: observation === null ? null
      : { jobs: observation.jobs.map(({ seconds }) => ({ seconds })) } })));
  }
  assert.equal(readFileSync(cache, "utf8"), original, "loading must not rewrite or shrink saved evidence");
  assert.deepEqual(f.store.readMeasurement(change.changeId), saved);
  const failed = { ...after[9]!, conclusion: "failure", observation: null };
  f.store.saveMeasurement(measureChangeEffect(change, before, [...after.slice(0, -1), failed]), new Date());
  const mixed = await f.call("load") as typeof view;
  assert.deepEqual(mixed.changes[0]!.measurement!.effect.after.runs.at(-1), { id: failed.id, attempt: failed.attempt, observation: null });
  assert.equal(mixed.changes[0]!.measurement!.effect.after.successRate, 0.9);
});

test("browser measurement is workspace-bound, read-only on load, and independent of local apply", async (t) => {
  const f = fixture(t), signal = new AbortController().signal;
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const applied = await f.call("apply", { id: f.plan.planId }) as { change: { changeId: string } };
  const change = f.store.readChange(applied.change.changeId)!;
  const observation = (id: number, seconds: number) => ({ id, attempt: 1, repository: "owner/repo", workflow: change.workflowPath,
    branch: "main", event: "push", sha: String(id).repeat(40), jobs: [{ name: "test", labels: ["ubuntu-latest"], seconds, steps: [] }] });
  const effect = measureChangeEffect(change,
    [{ id: 1, attempt: 1, conclusion: "success", workflowHash: change.before.hash, observation: observation(1, 30) }],
    [{ id: 2, attempt: 1, conclusion: "success", workflowHash: change.after.hash, observation: observation(2, 35) }]);
  let calls = 0;
  const service = new ReviewService(() => f.root, () => ({ engine: f.engine, localApplyEnabled: false }), async (repo, journal, before, after) => {
    calls++; assert.equal(repo, "owner/repo"); assert.equal(journal.changeId, change.changeId);
    assert.deepEqual(before, [1]); assert.deepEqual(after, [2]); return effect;
  });
  const request = { action: "measure", sessionId: "session", id: change.changeId, beforeRuns: [1], afterRuns: [2] };
  assert.equal((await service.execute(request, "browser", signal) as { state: string }).state, "measured");
  const view = await service.execute({ action: "load", sessionId: "session" }, "browser", signal) as { changes: { measurement: { effect: { observedReductionSeconds: number } } }[] };
  assert.equal(view.changes[0]!.measurement.effect.observedReductionSeconds, -5);
  assert.equal(calls, 1, "rendering never starts another GitHub collection");
  const off = new ReviewService(() => f.root, () => ({ engine: { ...f.engine, networkEnabled: false }, localApplyEnabled: false }));
  await assert.rejects(off.execute(request, "browser", signal), /NETWORK_DISABLED/);
  await assert.rejects(service.execute({ ...request, beforeRuns: [] }, "browser", signal), /INVALID_RUN_SELECTION/);
  await assert.rejects(service.execute({ ...request, id: "foreign" }, "browser", signal), /CHANGE_NOT_FOUND/);
  const file = join(f.stateDir, "cache", "effect-" + change.changeId + ".json");
  const saved = JSON.parse(readFileSync(file, "utf8")); saved.effect.observedReductionSeconds = 999;
  writeFileSync(file, JSON.stringify(saved));
  assert.equal(f.store.readMeasurement(change.changeId), null, "tampered cached metrics are not displayed");
  const invalid = await service.execute({ action: "load", sessionId: "session" }, "browser", signal) as typeof view;
  assert.equal(invalid.changes[0]!.measurement, null);
  assert.throws(() => new PatchStore(f.stateDir, { storeMaxBytes: 1, warningPercent: 90, cacheMaxBytes: 0, pruneAppliedBackups: false })
    .saveMeasurement(effect, new Date()), /STORAGE_QUOTA_EXCEEDED/);
});

test("compact review defers source and effect reads and pages tied timestamps across writes", async (t) => {
  const f = fixture(t);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const applied = await f.call("apply", { id: f.plan.planId });
  assert.ok("change" in applied && applied.change);
  const base = applied.change;
  const ids = Array.from({ length: 12 }, (_, i) => "c_test_" + String(i).padStart(2, "0"));
  for (const changeId of ids) f.store.saveChange({ ...base, changeId });
  const foreign = { ...base, bindingId: "b_other", changeId: "c_foreign" };
  f.store.saveChange(foreign);
  f.store.savePlan({ ...f.plan, planId: "p_foreign", payload: { ...f.plan.payload, bindingId: foreign.bindingId } },
    { coverageWriteAllowed: true, reportId: null });
  const effects = t.mock.method(PatchStore.prototype, "readMeasurement");
  const reads: string[] = [];
  const read = fs.readFileSync;
  const spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    reads.push(String(args[0]));
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const compact = (extra = {}) => f.call("load", { compact: true, ...extra });
    const page = await compact();
    assert.ok("pages" in page && page.pages);
    assert.equal(page.pages.changeCount, 13);
    assert.equal(page.changes.length, 10);
    assert.equal(page.plans.length, 1);
    assert.ok(!("diff" in page.plans[0]!));
    assert.equal(effects.mock.callCount(), 0);
    assert.ok(!reads.includes(f.file));
    assert.ok(!reads.some(path => path.includes("foreign")));
    const firstIds = page.changes.map(row => row.changeId);
    const expected = [...ids, base.changeId].sort().reverse();
    assert.deepEqual(firstIds, expected.slice(0, 10));
    f.store.saveChange({ ...base, changeId: "c_new", updatedAt: new Date(Date.parse(base.updatedAt) + 1000).toISOString() });
    rmSync(join(f.stateDir, "changes", firstIds.at(-1) + ".json"));
    const next = await compact({ section: "changes", after: page.pages.changes });
    assert.ok("pages" in next && next.pages);
    assert.deepEqual(next.changes.map(row => row.changeId), expected.slice(10));
    assert.equal(next.pages.changes, null);
    assert.equal(effects.mock.callCount(), 0);
    const detail = await compact({ section: "change", id: firstIds[0] });
    assert.ok("changes" in detail && detail.changes.length === 1);
    assert.equal(effects.mock.callCount(), 1);
    const plan = await compact({ section: "plan", id: f.plan.planId });
    assert.ok("plans" in plan && "diff" in plan.plans[0]!);
    assert.ok(reads.includes(f.file));
    await assert.rejects(compact({ section: "plan", id: "p_foreign" }), /PLAN_NOT_FOUND/);
    await assert.rejects(compact({ section: "change", id: "c_foreign" }), /CHANGE_NOT_FOUND/);
    await assert.rejects(compact({ section: "changes", after: "not-a-cursor" }), /INVALID_REQUEST/);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("journal catalogs rebuild from originals without repairing files during review", async (t) => {
  const f = fixture(t);
  await f.call("approve", { id: f.plan.planId, confirmation: f.plan.planDigest.slice(-12) });
  const applied = await f.call("apply", { id: f.plan.planId });
  assert.ok("change" in applied && applied.change);
  const plans = join(f.stateDir, "index", "journal-plans-v1.json");
  const changes = join(f.stateDir, "index", "journal-changes-v1.json");
  rmSync(plans);
  writeFileSync(changes, "corrupt");
  const view = await f.call("load", { compact: true });
  assert.ok("pages" in view && view.pages);
  assert.equal(view.changes[0]?.changeId, applied.change.changeId);
  assert.equal(view.plans[0]?.id, f.plan.planId);
  assert.equal(existsSync(plans), false);
  assert.equal(readFileSync(changes, "utf8"), "corrupt");
  PatchStore.open(f.stateDir).saveChange({ ...applied.change, state: "REVERTED" });
  const updated = await f.call("load", { compact: true });
  assert.ok("changes" in updated && updated.changes[0]?.state === "REVERTED");
  assert.doesNotThrow(() => JSON.parse(readFileSync(changes, "utf8")));
});

test("DSH 0.3 review accepts the authenticated desktop owner without a browser presence stream", async t => {
  const f = fixture(t);
  const ctx = new Context();
  type Peer = { id: string; principal: { kind: string }; signal?: AbortSignal };
  type Route = { kind: string; auth: string; path: string;
    handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): Promise<void> };
  const owner = { id: "private-desktop", principal: { kind: "owner" } };
  let peer: Peer | undefined = owner;
  const sessions: string[] = [];
  let mount: (route: Route) => void;
  const mounted = new Promise<Route>(resolve => { mount = resolve; });
  const dispose = [
    ctx.provide("sessions", { get(id: string) { sessions.push(id); return { header: { cwd: f.root } }; } }),
    ctx.provide("connection", { admit(req: IncomingMessage) {
      return req.headers.cookie === "dsh-desktop-session=fixture" ? { peer: owner } : { rejection: 401 };
    } }),
    ctx.provide("connection.authentication", {}),
    ctx.provide("deviceHub", {
      hasPresence: (p: Peer) => p.id === "active-browser",
      lookup: (p: Peer) => p.id === "bound-desktop" ? { kind: "desktop" } : undefined,
    }),
    ctx.provide("webServer", { register(route: Route) { mount(route); return () => {}; } }),
  ];
  t.after(async () => { for (const release of dispose.reverse()) await release(); });
  registerReview(ctx, () => ({ engine: { ...f.engine, stateDir: join(f.root, "empty") }, localApplyEnabled: true }));
  const route = await mounted;
  assert.equal(route.kind, "exact");
  assert.equal(route.auth, "required");
  assert.equal(route.path, "/api/ci-diet-review");
  const server = createServer((req, res) => { void route.handler(req, res, peer); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + route.path;
  const load = (cookie = "", extra = {}) => fetch(url, {
    method: "POST", headers: { "content-type": "application/json", cookie, ...extra },
    body: JSON.stringify({ type: "client-request", rpcId: "test", method: REVIEW_ENDPOINT,
      payload: { action: "load", sessionId: "desktop", compact: true } }),
  });
  const cookie = "dsh-desktop-session=fixture";
  for (peer of [undefined, { ...owner }, { ...owner, signal: AbortSignal.abort() },
    { id: "bound-desktop", principal: { kind: "guest" } }]) {
    assert.equal((await load(cookie)).status, 403);
  }
  peer = owner;
  for (const invalid of ["", "dsh-desktop-session=invalid", cookie + "; extra=1"]) {
    assert.equal((await load(invalid)).status, 403);
  }
  assert.equal((await load(cookie, { authorization: "Bearer fixture" })).status, 403);
  assert.deepEqual(sessions, []);
  for (peer of [owner, { ...owner, id: "bound-desktop" }, { ...owner, id: "active-browser" }]) {
    const response = await load(peer === owner ? cookie : "");
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), {
      type: "server-response", rpcId: "test",
      result: { ok: true, value: { root: f.root, bindingId: null, localApplyEnabled: true } },
    });
  }
  assert.deepEqual(sessions, ["desktop", "desktop", "desktop"]);
});

test("review only shows saved GitHub usage for the opted-in profile", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 19, 1) });
  const { root, store, binding, engine } = fixture(t);
  const summary = { status: "available" as const, month: "2026-12", collectedAt: "2026-12-19T00:00:00Z",
    minutes: "50", grossUsd: "2", discountUsd: "1", netUsd: "1" };
  const history = { ...store.readLatestHistory(binding.bindingId)!, monthlyUsage: summary };
  const { report } = buildHistoryReport({ binding, history, workflows: [], config: engine.config,
    generatedAt: history.requestedTo, enabledRules: [] });
  store.saveHistorySnapshot(binding, history, report);
  for (const billingUsage of [false, true]) {
    const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false, billingUsage }));
    const loaded = await service.execute({ action: "load", sessionId: "s", compact: true }, "browser", new AbortController().signal);
    assert.ok(loaded && typeof loaded === "object");
    assert.deepEqual("monthlyUsage" in loaded ? loaded.monthlyUsage : undefined, billingUsage ? summary : undefined);
  }
});

test("review joins a refreshed usage snapshot without rewriting history or reading account totals", async t => {
  const { root, store, binding, engine } = fixture(t);
  const history = { ...store.readLatestHistory(binding.bindingId)!, repositoryOwnerType: "Organization" as const, repositoryOwnerId: "9" };
  const { report } = buildHistoryReport({ binding, history, workflows: [], config: engine.config,
    generatedAt: history.requestedTo, enabledRules: [] });
  store.saveHistorySnapshot(binding, history, report);
  const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false, billingUsage: true }));
  const controller = new AbortController();
  const load = () => service.execute({ action: "load", sessionId: "s", compact: true }, "browser", controller.signal);
  const before = await load();
  const now = new Date();
  for (const account of [true, false]) {
    const usage = await store.billing.usage.collect(usageScope(history, account)!, now, controller.signal, async () => ({
      status: "available", month: now.toISOString().slice(0, 7), collectedAt: now.toISOString(),
      minutes: "60", grossUsd: "4", discountUsd: "0", netUsd: account ? "50" : "4",
    }));
    const result = await load();
    assert.ok(result && typeof result === "object");
    if (account) assert.deepEqual(result, before);
    else assert.deepEqual(result, { ...before, monthlyUsage: usage });
  }
  const saved = store.readHistoryEvidence(binding.bindingId)!;
  assert.equal(saved.report.reportId, report.reportId);
  assert.equal(saved.history.monthlyUsage, undefined);
});

import { runCli } from "../helpers/cli.ts";

test("automatic advice uses saved history, compares optional monthly discounts and leaves reports unchanged", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 1) });
  const { root, store, binding, engine, stateDir } = fixture(t);
  const history = { ...store.readLatestHistory(binding.bindingId)!, repositoryOwnerType: "Organization" as const, repositoryOwnerId: "9" };
  const { report } = buildHistoryReport({ binding, history, workflows: [], config: engine.config,
    generatedAt: history.requestedTo, enabledRules: [] });
  store.saveHistorySnapshot(binding, history, report);
  const signal = new AbortController().signal;
  const now = new Date();
  for (const offset of [-1, 0]) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    await store.billing.usage.collect(usageScope(history)!, date, signal, async () => ({
      status: "available", month: date.toISOString().slice(0, 7), collectedAt: date.toISOString(),
      minutes: "60", grossUsd: "4", discountUsd: offset ? "1" : "3", netUsd: offset ? "3" : "1",
    }));
  }
  for (const billingUsage of [false, true]) {
    const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false, billingUsage }));
    const result = await service.execute({ action: "load", sessionId: "s", compact: true, costs: true }, "browser", signal);
    assert.ok(result && typeof result === "object" && "costs" in result);
    assert.equal(JSON.stringify(result.costs).includes("25.00% → 75.00%"), billingUsage);
    if (!billingUsage) assert.equal("monthlyUsage" in result, false);
    const args = ["simulate", "--auto", "--state-dir", stateDir, "--cwd", root, "--json"];
    const cli = await runCli(billingUsage ? [...args, "--billing-usage"] : args);
    assert.equal(cli.status, 0, cli.stderr);
    const body = JSON.parse(cli.stdout);
    assert.equal(body.reportId, report.reportId);
    assert.equal(body.combined.listMicroUsd, null);
    assert.equal(body.discountShare?.percentagePoints ?? null, billingUsage ? 50 : null);
  }
  const service = new ReviewService(() => root, () => ({ engine, localApplyEnabled: false, billingUsage: true }));
  async function checkDiscount(expected: number | null) {
    const view = await service.execute({ action: "load", sessionId: "s", compact: true, costs: true }, "browser", signal);
    assert.ok(view && typeof view === "object" && "costs" in view && view.costs);
    assert.equal(view.costs.some(row => row.key === "discount"), expected !== null);
    const cli = await runCli(["simulate", "--auto", "--billing-usage", "--state-dir", stateDir, "--cwd", root, "--json"]);
    assert.equal(cli.status, 0, cli.stderr);
    const { discountShare } = JSON.parse(cli.stdout);
    if (expected === null) assert.equal(discountShare, null);
    else assert.deepEqual(discountShare, {
      beforeAt: "2026-12-01T00:00:00.000Z", afterAt: "2027-01-01T00:00:00.001Z",
      before: 0.25, after: 0.5, percentagePoints: expected,
    });
  }
  const refresh = (date: Date, grossUsd: string, discountUsd: string) =>
    store.billing.usage.collect(usageScope(history)!, date, signal, async () => ({
      status: "available", month: "2027-01", collectedAt: date.toISOString(),
      minutes: "60", grossUsd, discountUsd, netUsd: discountUsd,
    }), true);
  await refresh(new Date(now.getTime() + 1), "4", "2");
  await checkDiscount(null);
  t.mock.timers.tick(1);
  await checkDiscount(25);
  await refresh(new Date(), "0", "0");
  await checkDiscount(null);
  assert.notEqual((await runCli(["simulate", "--auto", "--job", "test", "--state-dir", stateDir, "--cwd", root])).status, 0);
  assert.deepEqual(store.readHistoryEvidence(binding.bindingId)?.report, report);
});

test("review returns the two saved price versions separately", async t => {
  const { store, root, binding, engine, call } = fixture(t);
  const history = store.readLatestHistory(binding.bindingId)!;
  const model = { pricingSnapshotId: "earlier-rate", observedAt: PRICING_SNAPSHOT.observedAt, rows: PRICING_SNAPSHOT.rows };
  const { report } = buildHistoryReport({ binding, history, workflows: [], config: engine.config,
    pricingSnapshot: { ...PRICING_SNAPSHOT, ...model, contentHash: digestOf(model) },
    generatedAt: history.requestedTo, enabledRules: [] });
  store.saveHistorySnapshot(binding, history, report);
  const scan = runStaticScan({ workspaceRoot: root });
  store.saveReport({ ...scan.report, bindingId: binding.bindingId });
  const view = await call("load", { compact: true });
  assert.ok(view && typeof view === "object" && "staticPriceVersion" in view);
  assert.equal(view.priceVersion, "earlier-rate");
  assert.equal(view.staticPriceVersion, scan.report.pricingSnapshot.pricingSnapshotId);
});

test("review reads one generation per combined request and keeps plain loads report-only", async t => {
  const { store, binding, engine, call } = fixture(t);
  const history = store.readLatestHistory(binding.bindingId)!;
  const { report } = buildHistoryReport({ binding, history, workflows: [], config: engine.config,
    generatedAt: history.requestedTo, enabledRules: [] });
  assert.ok(store.saveHistorySnapshot(binding, history, report));
  const read = fs.readFileSync;
  const reads: string[] = [];
  const spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    const file = String(args[0]).split(/[\\/]/).at(-1);
    if (file === "history.json" || file === "report.json") reads.push(file);
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    await call("load", { compact: true });
    assert.deepEqual(reads, ["report.json"]);
    for (let i = 0; i < 2; i++) {
      reads.length = 0;
      const view = await call("load", { compact: true, quality: true, costs: true, reliability: true });
      assert.ok("report" in view && view.report?.reportId === report.reportId);
      assert.ok(view.qualityReport && view.costs?.length);
      assert.deepEqual(view.retries, []);
      assert.deepEqual(reads.sort(), ["history.json", "report.json"]);
    }
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  const newer = new Date(Date.parse(history.requestedTo) + 1000).toISOString();
  assert.ok(store.saveHistory(binding.bindingId, { ...history, requestedTo: newer }));
  const snapshot = store.reports.readReviewSnapshot(binding.bindingId, true);
  assert.equal(snapshot?.latest?.requestedTo, newer);
  assert.equal(snapshot?.evidence.history.requestedTo, history.requestedTo);
});

test("candidate pages filter the full report and invalidate cursors after query or review changes", async t => {
  const f = fixture(t);
  writeFileSync(f.file, "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        n: [1,2,3,4,5,6]\n");
  const { report } = runStaticScan({ workspaceRoot: f.root });
  const sample = report.findings[0]!;
  const findings = Array.from({ length: 65 }, (_, i) => {
    const key = i.toString(16).padStart(24, "0");
    return { ...sample, findingId: "f_" + key, fingerprint: "sha256:" + key.padEnd(64, "0") };
  });
  f.store.saveReport({ ...report, bindingId: f.binding.bindingId, findings });
  const dashboard = { compact: true, dashboard: true };
  const start = await f.call("load", dashboard);
  assert.ok("tasks" in start && start.tasks && start.taskPage?.next);
  assert.equal(start.tasks.length, 50);
  const rest = await f.call("load", { ...dashboard, taskCursor: start.taskPage.next });
  assert.ok("tasks" in rest && rest.tasks && rest.taskPage?.previous);
  assert.equal(rest.taskPage.offset, 50);
  assert.equal(rest.taskPage.next, null);
  const all = [...start.tasks, ...rest.tasks];
  assert.equal(new Set(all.map(item => item.id)).size, start.taskPage.total);
  assert.deepEqual(new Set(all.filter(item => item.stage === "candidates").map(item => item.id)), new Set(findings.map(item => item.findingId)));
  const back = await f.call("load", { ...dashboard, taskCursor: rest.taskPage.previous });
  assert.ok("tasks" in back);
  assert.deepEqual(back.tasks, start.tasks);
  assert.equal(f.store.readNonce(f.plan.planId), null);
  await assert.rejects(f.call("load", { ...dashboard, taskCursor: "invalid" }), /INVALID_REQUEST/);
  const full = await f.call("load", { compact: true });
  assert.ok("report" in full && full.report);
  assert.equal(full.report.findings.length, 65);
  const first = await f.call("load", { compact: true, candidates: true });
  assert.ok("report" in first && first.report && "page" in first.report);
  assert.equal(first.report.findings.length, 30);
  assert.equal(first.report.page.total, 65);
  assert.equal(first.report.page.top, first.report.findings[0]?.title);
  const after = first.report.page.next;
  const query = { rule: "", workflow: "", state: "", search: "" };
  const filter = { goal: "cost", showHidden: false, query };
  const base = { compact: true, section: "candidates", id: report.reportId, candidates: filter };
  async function page(overrides: object) {
    const result = await f.call("load", { ...base, ...overrides });
    assert.ok("candidates" in result && result.candidates && "page" in result.candidates);
    return result.candidates;
  }
  const second = await page({ after });
  const last = await page({ after: second.page.next });
  assert.equal(last.page.next, null);
  assert.deepEqual([...first.report.findings, ...second.findings, ...last.findings], full.report.findings);
  assert.deepEqual((await page({ after: last.page.previous })).findings, second.findings);
  const end = last.findings.at(-1)!;
  const search = await page({ after, candidates: { ...filter, query: { ...query, search: end.id.toUpperCase() } } });
  assert.deepEqual(search.findings, [end]);
  assert.equal(search.page.matched, 1);
  assert.equal((await page({ after, candidates: { ...filter, goal: "storage" } })).page.offset, 0);
  await f.call("evaluate", { reportId: report.reportId, id: end.id, reason: "OnlyLast", verdict: "deferred", suppressDays: 1 });
  const updated = await page({ after });
  assert.equal(updated.page.offset, 0);
  assert.equal(updated.page.hidden, 1);
  const reset = await f.call("load", { ...dashboard, taskCursor: start.taskPage.next });
  assert.ok("taskPage" in reset && reset.taskPage);
  assert.equal(reset.taskPage.offset, 0);
  assert.equal(reset.taskPage.total, start.taskPage.total - 1);
  assert.equal(updated.page.matched, 64);
  const hidden = await page({ candidates: { ...filter, showHidden: true, query: { ...query, state: "deferred", search: "onlylast" } } });
  assert.equal(hidden.findings[0]?.id, end.id);
  assert.equal(hidden.findings.length, 1);
  await assert.rejects(f.call("load", { ...base, after: "1:bad" }), /INVALID_REQUEST/);
  await assert.rejects(f.call("load", { ...base, candidates: { ...filter, goal: "bogus" } }), /INVALID_REQUEST/);
  await assert.rejects(f.call("load", { ...base, id: "r_other" }), /REPORT_CHANGED/);
});
