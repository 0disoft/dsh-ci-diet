import { impact } from "../../src/core/analysis/impact.ts";
import { auditChanges, targetState } from "../../src/core/analysis/regression.ts";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { buildPatchPlan, buildPolicySnapshots, dependencyHashOf } from "../../src/core/patch/plan.ts";
import { applyEdits, planConcurrencyEdit, planTimeoutEdit } from "../../src/core/patch/edits.ts";
import { digestOf } from "../../src/shared/cdj1.ts";
import { createAttestation } from "../../src/core/patch/attestation.ts";
import { approvePlan, approvalConfirmation } from "../../src/core/patch/approval.ts";
import { acquireStoreLock, applyPlan, revertChange } from "../../src/core/patch/apply.ts";
import type { AppliedChange } from "../../src/core/contracts/schema.ts";
import type { HistoryBundle } from "../../src/core/history/model.ts";
import { buildCoverage } from "../../src/core/analysis/coverage.ts";
import { buildHistoryReport } from "../../src/core/analysis/report.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { systemIds } from "../../src/core/support/clock.ts";

const WORKFLOW = [
  "name: CI",
  "on:",
  "  pull_request:",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: npm test",
  "",
].join("\n");

function workspace(text: string): { root: string; path: string; file: string } {
  // The workspace binding uses the canonical path, which can differ from the temporary path on Windows.
  const root = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "ci-diet-apply-")));
  const dir = join(root, ".github", "workflows");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ci.yml");
  writeFileSync(file, text, "utf8");
  return { root, path: ".github/workflows/ci.yml", file };
}

function setup(text = WORKFLOW, rule: "CD001" | "CD005" = "CD001") {
  const space = workspace(text);
  const now = new Date("2026-10-20T00:00:00Z");
  const binding = createLocalBinding(space.root, now.toISOString(), { repositoryFullName: "owner/repo" }).binding;
  const workflow = parseWorkflow(space.path, text);
  const edits = rule === "CD001"
    ? [planConcurrencyEdit(text, workflow, binding.repositoryId)]
    : [planTimeoutEdit(text, workflow, workflow.jobs[0] as never, 15)];
  const edit = edits[0];
  if (edit?.edit == null) throw new Error("fixture edit failed");
  const attestation = createAttestation({
    bindingId: binding.bindingId,
    workflowPath: space.path,
    workflowHash: workflow.sha256,
    dependencyHash: dependencyHashOf([]),
    scope: rule === "CD001" ? "workflow" : "job",
    jobKey: rule === "CD001" ? null : "build",
    stepKey: null,
    claims: { ciOnly: true, replaceSafe: true, artifactPurpose: "unknown", consumerMinDays: null, reviewedOpaqueNodes: [] },
    evidenceRefs: ["test:apply"],
    issuedBy: { channel: "human-cli", subjectId: "tester" },
    now,
  });
  const store = PatchStore.open(join(space.root, ".ci-diet"));
  store.saveBinding(binding);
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
  const policies = buildPolicySnapshots({
    binding,
    protection: { defaultBranch: "main", ruleCount: 0, classicProtection: true, fetchedAt },
    retention: { days: 90, maximumAllowedDays: 90, fetchedAt },
    now,
  });
  const built = buildPatchPlan({
    binding,
    workflow,
    text,
    edits: [edit.edit],
    attestations: [attestation],
    policies,
    blockers: [],
    coverageWriteAllowed: true,
    now,
  });
  store.savePlan(built.plan, { coverageWriteAllowed: true, reportId: null });
  return { ...space, binding, store, plan: built.plan, text, now };
}

for (const phase of ["age check", "owner write"]) {
  test("apply preserves a writer owner published during " + phase, async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const approved = approvePlan({ store: f.store, planId: f.plan.planId,
      confirmation: approvalConfirmation(f.plan), subjectId: "tester", channel: "human-cli", now: f.now });
    const lease = join(f.store.root, "locks", "writer");
    const ownerPath = join(lease, "owner");
    const owner = "lease_" + process.pid.toString(36) + "_live_other";
    if (phase === "age check") {
      mkdirSync(lease);
      const old = new Date(Date.now() - 11 * 60_000);
      fs.utimesSync(lease, old, old);
    }
    const stat = fs.statSync;
    const write = fs.writeFileSync;
    let published = false;
    t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      const result = stat(...args);
      if (phase === "age check" && !published && String(args[0]) === lease) {
        published = true;
        write(ownerPath, owner);
      }
      return result;
    });
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
      if (phase === "owner write" && !published && String(args[0]) === ownerPath) {
        published = true;
        write(ownerPath, owner);
      }
      return write(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" }));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(published, true);
    assert.equal(readFileSync(ownerPath, "utf8"), owner);
    assert.equal(readFileSync(f.file, "utf8"), f.text);
    assert.equal(f.store.readNonce(f.plan.planId)?.nonceId, approved.nonce.nonceId);
    assert.deepEqual(f.store.listChanges(), []);
    assert.deepEqual(readdirSync(join(f.store.root, "backups")), []);
  });
}

test("apply requires an approved plan", async () => {
  const fixture = setup();
  const result = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(result.state, "not_applied");
  assert.deepEqual(result.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("approve then apply writes the planned bytes and records a backup", async () => {
  const fixture = setup();
  const approved = approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const result = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(result.state, "applied");
  const after = readFileSync(fixture.file, "utf8");
  assert.notEqual(after, fixture.text);
  assert.match(after, /concurrency:/);
  assert.equal(result.change?.state, "APPLIED");
  const backup = fixture.store.readBackup(result.change?.changeId ?? "");
  assert.equal(backup?.beforeText, fixture.text);
  assert.equal(backup?.afterText, after);
  assert.equal(approved.plan.status.state, "approved");
});

test("apply refuses a missing live attestation instead of reviving the plan snapshot", async (t) => {
  const fixture = setup(WORKFLOW, "CD005");
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const approved = approvePlan({ store: fixture.store, planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan), subjectId: "tester", channel: "human-cli", now: fixture.now });
  const attestation = fixture.plan.payload.attestations[0]!;
  const record = join(fixture.store.root, "attestations", attestation.attestationId + ".json");
  const original = readFileSync(record);
  unlinkSync(record);

  const result = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(result.state, "not_applied");
  assert.ok(result.reasons.includes("ATTESTATION_MISSING"));
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.deepEqual(fixture.store.listChanges(), []);
  assert.deepEqual(readdirSync(join(fixture.store.root, "backups")), []);
  assert.equal(fixture.store.readNonce(fixture.plan.planId)?.nonceId, approved.nonce.nonceId);

  for (const reason of ["ATTESTATION_REVOKED", "ATTESTATION_EXPIRED"] as const) {
    fixture.store.saveAttestation({ ...attestation,
      ...(reason === "ATTESTATION_REVOKED" ? { revokedAt: fixture.now.toISOString() } : { expiresAt: fixture.now.toISOString() }),
    });
    const refused = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
    assert.equal(refused.state, "not_applied");
    assert.ok(refused.reasons.includes(reason), "live state overrides the unrevoked, unexpired snapshot");
    assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
    assert.deepEqual(fixture.store.listChanges(), []);
    assert.deepEqual(readdirSync(join(fixture.store.root, "backups")), []);
    assert.equal(fixture.store.readNonce(fixture.plan.planId)?.nonceId, approved.nonce.nonceId);
  }

  writeFileSync(record, original);
  const retry = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(retry.state, "applied", "restoring the live record allows the still-valid approval to be retried");
});

for (const rule of ["CD001", "CD005"] as const) {
  test(rule + " handles history removed after approval according to its policy requirements", async (t) => {
    const f = setup(WORKFLOW, rule);
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const approved = approvePlan({ store: f.store, planId: f.plan.planId,
      confirmation: approvalConfirmation(f.plan), subjectId: "tester", channel: "human-cli", now: f.now });
    const record = join(f.store.root, "snapshots", "history", f.binding.bindingId + ".json");
    const original = readFileSync(record);
    unlinkSync(record);
    const result = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
    if (rule === "CD005") {
      assert.equal(result.state, "applied", result.reasons.join(","));
      return;
    }
    assert.equal(result.state, "not_applied");
    assert.ok(result.reasons.includes("POLICY_STALE"));
    assert.equal(readFileSync(f.file, "utf8"), f.text);
    assert.deepEqual(f.store.listChanges(), []);
    assert.deepEqual(readdirSync(join(f.store.root, "backups")), []);
    assert.equal(f.store.readNonce(f.plan.planId)?.nonceId, approved.nonce.nonceId);
    writeFileSync(record, original);
    const retry = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
    assert.equal(retry.state, "applied", retry.reasons.join(","));
  });
}

for (const corruptedFile of ["before.yml", "after.yml"]) {
  test("apply refuses a corrupted " + corruptedFile + " before replacing the workflow", async (t) => {
    const fixture = setup();
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    approvePlan({
      store: fixture.store, planId: fixture.plan.planId,
      confirmation: approvalConfirmation(fixture.plan), subjectId: "tester",
      channel: "human-cli", now: fixture.now,
    });
    const original = fixture.store.writeBackup.bind(fixture.store);
    const corrupt = t.mock.method(fixture.store, "writeBackup", (...args: Parameters<PatchStore["writeBackup"]>) => {
      const manifest = original(...args);
      const path = join(fixture.store.root, "backups", args[0], corruptedFile);
      const bytes = readFileSync(path);
      bytes[0] = bytes[0]! ^ 1;
      writeFileSync(path, bytes);
      return manifest;
    });
    const refused = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
    assert.equal(refused.state, "not_applied");
    assert.deepEqual(refused.reasons, ["BACKUP_UNAVAILABLE"]);
    assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
    assert.equal(fixture.store.listChanges().length, 0);
    assert.notEqual(fixture.store.readNonce(fixture.plan.planId), null);
    corrupt.mock.restore();
    const retried = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
    assert.equal(retried.state, "applied");
    assert.equal((await revertChange({ store: fixture.store, changeId: retried.change!.changeId, now: fixture.now })).state, "REVERTED");
    assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  });
}

for (const corruptLegacy of [false, true]) {
test("prune keeps the binding a revert still needs" + (corruptLegacy ? " beside corrupt legacy metadata" : ""), async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(applied.state, "applied");
  const changeId = applied.change?.changeId;
  assert.ok(changeId);
  // The sync path stores the binding in its generation, not as a legacy record.
  rmSync(join(fixture.store.root, "bindings", fixture.binding.bindingId + ".json"));

  const requestedFrom = "2026-10-01T00:00:00Z";
  const requestedTo = fixture.now.toISOString();
  const snapshot: HistoryBundle = {
    repositoryId: fixture.binding.repositoryId,
    repositoryFullName: "owner/repo",
    defaultBranch: "main",
    requestedFrom,
    requestedTo,
    runs: [],
    pulls: new Map(),
    workflows: [],
    artifacts: [],
    retention: null,
    protection: null,
    coverage: buildCoverage({ apiVersion: "2026-03-10", ghVersion: "gh 2", requestedFrom, requestedTo }, {}),
    missingScopes: [],
  };
  const report = buildHistoryReport({
    binding: fixture.binding,
    workflows: [],
    history: snapshot,
    config: DEFAULT_CONFIG,
    generatedAt: requestedTo,
  }).report;
  assert.equal(fixture.store.saveHistorySnapshot(fixture.binding, snapshot, report), true);
  const legacyPath = join(fixture.store.root, "bindings", fixture.binding.bindingId + ".json");
  if (corruptLegacy) writeFileSync(legacyPath, "{");
  const pruned = fixture.store.prune(new Date("2030-01-01T00:00:00Z"), { reportDays: 90, planDays: 7, cacheDays: 30 });
  assert.equal(pruned.removedReports, corruptLegacy ? 0 : 1);
  if (corruptLegacy) {
    assert.equal(readFileSync(legacyPath, "utf8"), "{", "prune preserves the corrupt record for review");
    // Simulate an operator quarantining the corrupt legacy record. The last
    // valid generation must still support a real restore from the backup.
    rmSync(legacyPath);
  }

  const reverted = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});
}

test("status-only persistence rejects invalid status without changing stored records", (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const planFile = join(f.store.root, "plans", f.plan.planId + ".json");
  const metaFile = join(f.store.root, "plans", f.plan.planId + ".meta.json");
  const planBytes = readFileSync(planFile, "utf8");
  const metaBytes = readFileSync(metaFile, "utf8");
  assert.throws(() => f.store.updatePlanStatus(f.plan.planId, { ...f.plan.status, state: "invalid" as never }));
  assert.equal(readFileSync(planFile, "utf8"), planBytes);
  assert.equal(readFileSync(metaFile, "utf8"), metaBytes);
  assert.throws(() => f.store.updatePlanStatus("p_missing", f.plan.status), /STORE_PLAN_NOT_FOUND/);
});

test("a status write refuses a stale revision and leaves the plan unchanged", (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.store.root, "plans", f.plan.planId + ".json"), "utf8");
  assert.throws(
    () => f.store.updatePlanStatus(f.plan.planId, { ...f.plan.status, state: "approved" }, f.plan.status.revision + 1),
    /PLAN_STATUS_CONFLICT: expected revision/,
  );
  assert.equal(readFileSync(join(f.store.root, "plans", f.plan.planId + ".json"), "utf8"), before);
});

test("status compare-and-set reads the revision after acquiring the write lock", (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const rival = PatchStore.open(f.store.root);
  const revision = f.plan.status.revision;
  const newerStatus = { ...f.plan.status, revision: revision + 2 };
  const originalMkdir = fs.mkdirSync;
  let interleaved = false;
  const mocked = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof mkdirSync>) => {
    if (!interleaved && String(args[0]) === join(f.store.root, "locks", "write.claim")) {
      interleaved = true;
      // A different store writer commits just before this writer gets its lock.
      rival.updatePlanStatus(f.plan.planId, newerStatus, revision);
    }
    return originalMkdir(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => f.store.updatePlanStatus(f.plan.planId, { ...f.plan.status, revision: revision + 1 }, revision),
      /PLAN_STATUS_CONFLICT: expected revision/,
    );
    assert.equal(interleaved, true);
    assert.deepEqual(f.store.readPlan(f.plan.planId)?.plan.status, newerStatus);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  // A refused CAS must also release its lock so a fresh revision can proceed.
  f.store.updatePlanStatus(f.plan.planId, { ...newerStatus, revision: revision + 3 }, revision + 2);
  assert.equal(f.store.readPlan(f.plan.planId)?.plan.status.revision, revision + 3);
});

test("prune skips a plan whose approval claim is held", (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const later = new Date(f.now.getTime() + 8 * 24 * 60 * 60 * 1000);
  const lock = acquireStoreLock(f.store, "approve-" + f.plan.planId, 0);
  try {
    const skipped = f.store.prune(later, { reportDays: 90, planDays: 7, cacheDays: 30 });
    assert.equal(skipped.removedPlans, 0);
    assert.notEqual(f.store.readPlan(f.plan.planId), null);
  } finally {
    lock.release();
  }
  const pruned = f.store.prune(later, { reportDays: 90, planDays: 7, cacheDays: 30 });
  assert.equal(pruned.removedPlans, 1);
  assert.equal(f.store.readPlan(f.plan.planId), null);
});

test("approval does not rewrite unchanged read-only metadata", { skip: process.platform !== "win32" }, async (t) => {
  const f = setup();
  const metaFile = join(f.store.root, "plans", f.plan.planId + ".meta.json");
  const metadata = readFileSync(metaFile, "utf8");
  chmodSync(metaFile, 0o444);
  t.after(() => {
    chmodSync(metaFile, 0o666);
    rmSync(f.root, { recursive: true, force: true });
  });
  let approved;
  try {
    approved = approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
  } catch (error) {
    assert.equal(f.store.readPlan(f.plan.planId)?.plan.status.state, f.plan.status.state,
      "Failed approval must not publish approved status before a failing metadata rewrite: " + String(error));
    throw error;
  }
  assert.equal(approved.plan.status.state, "approved");
  assert.equal(f.store.readPlan(f.plan.planId)?.plan.status.approvalNonceId, approved.nonce.nonceId);
  assert.equal(readFileSync(metaFile, "utf8"), metadata);
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  assert.equal(applied.state, "applied");
});

for (const refusal of ["changed source", "out of scope", "changed before replace"] as const) {
  test("apply preserves " + refusal + " refusal when the summary event fails", async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    let plan = f.plan;
    if (refusal === "out of scope") {
      const edit = { ...plan.payload.edits[0]!, replacementUtf8: plan.payload.edits[0]!.replacementUtf8 + "permissions: {}\n" };
      const payload = { ...plan.payload, edits: [edit], resultHash: applyEdits(f.text, [edit]).hash };
      plan = { ...plan, payload, planDigest: digestOf(payload) };
      f.store.savePlan(plan, { coverageWriteAllowed: true, reportId: null });
    }
    approvePlan({ store: f.store, planId: plan.planId, confirmation: approvalConfirmation(plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const nonce = f.store.readNonce(plan.planId);
    const concurrentText = f.text + "# user edit\n";
    if (refusal === "changed source") writeFileSync(f.file, concurrentText);
    if (refusal === "changed before replace") {
      const saveChange = f.store.saveChange.bind(f.store);
      t.mock.method(f.store, "saveChange", (change: Parameters<PatchStore["saveChange"]>[0]) => {
        saveChange(change);
        if (change.state === "PREPARED") writeFileSync(f.file, concurrentText);
      });
    }
    t.mock.method(f.store, "appendEvent", () => { throw new Error("private log error details"); });
    const result = await applyPlan({ store: f.store, planId: plan.planId, now: f.now, subjectId: "tester" });
    assert.equal(result.state, "not_applied");
    assert.deepEqual(result.reasons, [refusal === "out of scope" ? "EDIT_OUT_OF_SCOPE" : "SOURCE_HASH_MISMATCH"]);
    assert.deepEqual(result.warnings, ["EVENT_LOG_UNAVAILABLE"]);
    assert.equal(result.change, null);
    assert.equal(result.resultText, null);
    assert.equal(readFileSync(f.file, "utf8"), refusal === "out of scope" ? f.text : concurrentText);
    assert.deepEqual(f.store.readNonce(plan.planId), nonce);
    assert.deepEqual(f.store.listChanges().map((change) => change.state), refusal === "changed before replace" ? ["NOT_APPLIED"] : []);
  });
}

for (const failingWrite of ["saveNonce", "updatePlanStatus"] as const) {
  test("approval can retry after " + failingWrite + " fails without permitting an unapproved apply", async (t) => {
    const f = setup();
    const approve = () => approvePlan({
      store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now,
    });
    const failure = t.mock.method(f.store, failingWrite, () => { throw new Error("injected write failure"); });
    assert.throws(approve, /injected write failure/);
    failure.mock.restore();
    const stateAfterFailure = f.store.readPlan(f.plan.planId)?.plan.status.state;
    const refused = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
    assert.equal(refused.state, "not_applied");
    assert.ok(refused.reasons.includes("NONCE_INVALID"));
    assert.equal(readFileSync(f.file, "utf8"), f.text);

    const approved = approve();
    assert.equal(stateAfterFailure, f.plan.status.state);
    assert.equal(approved.plan.status.state, "approved");
    assert.equal(f.store.readNonce(f.plan.planId)?.nonceId, approved.plan.status.approvalNonceId);
    const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
    assert.equal(applied.state, "applied");
  });
}

for (const operation of ["approve", "apply", "revert"] as const) {
  test(operation + " reports a committed action with a warning when the summary event fails", async (t) => {
    const f = setup();
    const approve = () => approvePlan({ store: f.store, planId: f.plan.planId,
      confirmation: approvalConfirmation(f.plan), subjectId: "tester", channel: "human-cli", now: f.now });
    if (operation !== "approve") approve();
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    t.mock.method(f.store, "appendEvent", () => { throw new Error("private log error details"); });
    if (operation === "approve") {
      const result = approve();
      assert.deepEqual(result.warnings, ["EVENT_LOG_UNAVAILABLE"]);
      assert.equal(f.store.readPlan(f.plan.planId)?.plan.status.state, "approved");
      assert.equal(f.store.readNonce(f.plan.planId)?.nonceId, result.plan.status.approvalNonceId);
      assert.equal(readFileSync(f.file, "utf8"), f.text);
    } else if (operation === "apply") {
      const result = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
      assert.equal(result.state, "applied");
      assert.deepEqual(result.warnings, ["EVENT_LOG_UNAVAILABLE"]);
      assert.equal(f.store.readChange(result.change!.changeId)?.state, "APPLIED");
      assert.notEqual(readFileSync(f.file, "utf8"), f.text);
    } else {
      const result = await revertChange({ store: f.store, changeId: applied!.change!.changeId, now: f.now });
      assert.equal(result.state, "REVERTED");
      assert.deepEqual(result.warnings, ["EVENT_LOG_UNAVAILABLE"]);
      assert.equal(f.store.readChange(applied!.change!.changeId)?.state, "REVERTED");
      assert.equal(readFileSync(f.file, "utf8"), f.text);
    }
  });
}

for (const defect of ["coverage-string", "nonce-channel", "nonce-subject", "nonce-time"] as const) {
  test("apply refuses malformed sidecar fields: " + defect, async () => {
    const f = setup();
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const noncePath = join(f.store.root, "plans", f.plan.planId + ".nonce.json");
    const path = defect === "coverage-string"
      ? join(f.store.root, "plans", f.plan.planId + ".meta.json")
      : noncePath;
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (defect === "coverage-string") record.coverageWriteAllowed = "false";
    else if (defect === "nonce-channel") record.channel = "agent";
    else if (defect === "nonce-subject") delete record.subjectId;
    else record.createdAt = "not a timestamp";
    const contents = JSON.stringify(record);
    writeFileSync(path, contents);
    const nonceBefore = readFileSync(noncePath, "utf8");

    await assert.rejects(
      async () => {
        const result = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
        assert.fail("Malformed sidecar returned " + result.state);
      },
      (error: unknown) => error instanceof Error && error.message.startsWith("STATE_INVALID:") && error.message.includes(path),
    );
    assert.equal(readFileSync(f.file, "utf8"), f.text);
    assert.equal(readFileSync(path, "utf8"), contents);
    assert.equal(readFileSync(noncePath, "utf8"), nonceBefore);
    assert.equal(f.store.listChanges().length, 0);
  });
}

test("apply refuses a second time because the nonce was consumed", async () => {
  const fixture = setup();
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  assert.equal((await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" })).state, "applied");
  const second = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(second.state, "not_applied");
  assert.ok(second.reasons.includes("NONCE_INVALID") || second.reasons.includes("SOURCE_HASH_MISMATCH"));
});

test("revert restores the original bytes only when the file still matches", async () => {
  const fixture = setup();
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change?.changeId ?? "";
  const reverted = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

for (const missingFile of ["manifest.json", "before.yml"] as const) {
  test("revert records a missing " + missingFile + " and retries after backup repair", async () => {
    const f = setup();
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
    assert.equal(applied.state, "applied");
    const changeId = applied.change!.changeId;
    const after = readFileSync(f.file, "utf8");
    const backupFile = join(f.store.root, "backups", changeId, missingFile);
    const backup = readFileSync(backupFile);
    unlinkSync(backupFile);
    const now = new Date(f.now.getTime() + 1000);
    const refused = await revertChange({ store: f.store, changeId, now });
    assert.deepEqual(refused, { state: "RECOVERY_REQUIRED", reason: "BACKUP_UNAVAILABLE" });
    assert.equal(f.store.readChange(changeId)?.state, "RECOVERY_REQUIRED");
    assert.equal(f.store.readChange(changeId)?.updatedAt, now.toISOString().replace(/\.\d{3}Z$/, "Z"));
    assert.equal(readFileSync(f.file, "utf8"), after);

    writeFileSync(backupFile, backup);
    const retried = await revertChange({ store: f.store, changeId, now });
    assert.equal(retried.state, "REVERTED");
    assert.equal(f.store.readChange(changeId)?.state, "REVERTED");
    assert.equal(readFileSync(f.file, "utf8"), f.text);
  });
}

for (const damaged of ["before.yml", "manifest.json"] as const) {
  test("revert refuses mismatched " + damaged + " and restores the original only after repair", async t => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const planId = f.plan.planId;
    approvePlan({ store: f.store, planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = await applyPlan({ store: f.store, planId, now: f.now, subjectId: "tester" });
    assert.equal(applied.state, "applied");
    assert.ok(applied.change);
    const { changeId } = applied.change;
    const patched = readFileSync(f.file);
    const path = join(f.store.root, "backups", changeId, damaged);
    const original = readFileSync(path);
    const backup = f.store.readBackup(changeId);
    assert.ok(backup);
    writeFileSync(path, damaged === "before.yml" ? f.text.replace("npm test", "npm lint")
      : JSON.stringify({ ...backup.manifest, beforeHash: backup.manifest.afterHash }));

    const result = await revertChange({ store: f.store, changeId, now: f.now });
    assert.deepEqual(result, { state: "RECOVERY_REQUIRED", reason: "BACKUP_HASH_MISMATCH" });
    assert.deepEqual(readFileSync(f.file), patched);
    const reopened = PatchStore.open(f.store.root);
    assert.equal(reopened.readChange(changeId)?.state, "RECOVERY_REQUIRED");
    writeFileSync(path, original);
    const retry = await revertChange({ store: reopened, changeId, now: f.now });
    assert.equal(retry.state, "REVERTED");
    assert.equal(reopened.readChange(changeId)?.state, "REVERTED");
    assert.deepEqual(readFileSync(f.file), Buffer.from(f.text));
  });
}

test("revert leaves the target untouched when the restore journal cannot be written", async (t) => {
  const f = setup();
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  const after = readFileSync(f.file, "utf8");
  t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
    if (change.state === "REVERTING") throw new Error("STORAGE_QUOTA_EXCEEDED: test store is full");
  });
  await assert.rejects(revertChange({ store: f.store, changeId, now: f.now }), /STORAGE_QUOTA_EXCEEDED/);
  assert.equal(f.store.readChange(changeId)?.state, "APPLIED");
  assert.equal(readFileSync(f.file, "utf8"), after);
  t.mock.restoreAll();
  const retried = await revertChange({ store: f.store, changeId, now: f.now });
  assert.equal(retried.state, "REVERTED");
  assert.equal(readFileSync(f.file, "utf8"), f.text);
});

test("revert converges when the journal cannot record the restored bytes", async (t) => {
  const f = setup();
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  const original = f.store.saveChange.bind(f.store);
  let failed = false;
  t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
    if (!failed && change.state === "REVERTED") {
      failed = true;
      throw new Error("STORAGE_QUOTA_EXCEEDED: test store is full");
    }
    return original(change);
  });
  await assert.rejects(revertChange({ store: f.store, changeId, now: f.now }), /STORAGE_QUOTA_EXCEEDED/);
  assert.equal(f.store.readChange(changeId)?.state, "REVERTING");
  assert.equal(readFileSync(f.file, "utf8"), f.text);
  t.mock.restoreAll();
  const retried = await revertChange({ store: f.store, changeId, now: f.now });
  assert.equal(retried.state, "REVERTED");
  assert.equal(f.store.readChange(changeId)?.state, "REVERTED");
  assert.equal(readFileSync(f.file, "utf8"), f.text);
});

test("revert finalizes when the target already holds the original bytes", async () => {
  const f = setup();
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  writeFileSync(f.file, f.text, "utf8");
  const reverted = await revertChange({ store: f.store, changeId, now: f.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(f.store.readChange(changeId)?.state, "REVERTED");
  assert.equal(readFileSync(f.file, "utf8"), f.text);
});
test("revert retry from recovery still refuses a user-edited target", async () => {
  const f = setup();
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  const change = applied.change!;
  f.store.saveChange({ ...change, state: "RECOVERY_REQUIRED" });
  const edited = readFileSync(f.file, "utf8") + "# user edit\n";
  writeFileSync(f.file, edited);
  const result = await revertChange({ store: f.store, changeId: change.changeId, now: f.now });
  assert.deepEqual(result, { state: "CONFLICT", reason: "CURRENT_BYTES_CHANGED" });
  assert.equal(f.store.readChange(change.changeId)?.state, "CONFLICT");
  assert.equal(readFileSync(f.file, "utf8"), edited);
});

for (const operation of ["apply", "revert"] as const) {
  for (const phase of ["after approval", "before replacement"] as const) {
  test(operation + " refuses a workspace root redirected " + phase, async (t) => {
    const f = setup();
    const outside = mkdtempSync(join(tmpdir(), "ci-diet-root-target-"));
    const saved = f.root + "-original";
    t.after(() => {
      if (existsSync(saved)) {
        // A directory link is removed as a link, never recursively followed.
        if (existsSync(f.root)) unlinkSync(f.root);
        renameSync(saved, f.root);
      }
      rmSync(f.root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    const original = readFileSync(f.file, "utf8");
    const outsideFile = join(outside, ".github", "workflows", "ci.yml");
    const redirect = () => {
      fs.cpSync(f.root, outside, { recursive: true });
      renameSync(f.root, saved);
      symlinkSync(outside, f.root, process.platform === "win32" ? "junction" : "dir");
    };
    if (phase === "after approval") redirect();
    else {
      const save = f.store.saveChange.bind(f.store);
      t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
        save(change);
        if (change.state === (operation === "apply" ? "APPLYING" : "REVERTING")) redirect();
      });
    }

    await assert.rejects(async () => {
      const result = operation === "apply"
        ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
        : await revertChange({ store: f.store, changeId: applied!.change!.changeId, now: f.now });
      t.diagnostic(operation + " returned " + result.state + "; outside workflow changed: " + (readFileSync(outsideFile, "utf8") !== original));
    }, /WRITE_CONFLICT/);
    assert.equal(readFileSync(outsideFile, "utf8"), original);
    assert.equal(readFileSync(join(saved, f.path), "utf8"), original);
    if (operation === "apply") {
      if (phase === "after approval") assert.deepEqual(f.store.listChanges(), []);
      else assert.equal(f.store.listChanges()[0]?.state, "NOT_APPLIED");
      assert.deepEqual(readdirSync(join(f.store.root, "backups")), []);
    } else {
      assert.equal(f.store.readChange(applied!.change!.changeId)?.state, phase === "after approval" ? "APPLIED" : "REVERTING");
    }
  });
  }

  test(operation + " refuses a parent directory redirected outside the workspace", async () => {
    const f = setup();
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    if (applied !== null) assert.equal(applied.state, "applied");
    const original = readFileSync(f.file, "utf8");
    const outside = mkdtempSync(join(tmpdir(), "ci-diet-outside-"));
    const outsideFile = join(outside, "ci.yml");
    const workflows = join(f.root, ".github", "workflows");
    const saved = join(f.root, ".github", "workflows-saved");
    writeFileSync(outsideFile, original);
    renameSync(workflows, saved);
    let linked = false;
    try {
      symlinkSync(outside, workflows, process.platform === "win32" ? "junction" : "dir");
      linked = true;
      await assert.rejects(async () => {
        const result = operation === "apply"
          ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
          : await revertChange({ store: f.store, changeId: applied!.change!.changeId, now: f.now });
        assert.fail("Redirected " + operation + " returned " + result.state);
      }, /WRITE_CONFLICT/);
      assert.equal(readFileSync(outsideFile, "utf8"), original);
      assert.equal(readFileSync(join(saved, "ci.yml"), "utf8"), original);
      if (operation === "apply") {
        assert.notEqual(f.store.readNonce(f.plan.planId), null);
        assert.equal(f.store.listChanges().length, 0);
      } else {
        assert.equal(f.store.readChange(applied!.change!.changeId)?.state, "APPLIED");
      }
    } finally {
      if (linked) unlinkSync(workflows);
      renameSync(saved, workflows);
      rmSync(outside, { recursive: true, force: true });
    }
  });
}

test("revert refuses when the working tree changed after apply", async () => {
  const fixture = setup();
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  writeFileSync(fixture.file, readFileSync(fixture.file, "utf8") + "# local edit\n", "utf8");
  const reverted = await revertChange({ store: fixture.store, changeId: applied.change?.changeId ?? "", now: fixture.now });
  assert.equal(reverted.state, "CONFLICT");
});

for (const operation of ["apply", "revert"] as const) {
  test(operation + " closes and removes its replacement after a partial write", async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    const before = readFileSync(f.file, "utf8");
    const write = fs.writeFileSync;
    let handle: number | null = null;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
      if (typeof args[0] === "number" && handle === null) {
        handle = args[0];
        write(handle, "partial bytes");
        throw Object.assign(new Error("injected partial write"), { code: "ENOSPC" });
      }
      return write(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(operation === "apply"
        ? applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
        : revertChange({ store: f.store, changeId: applied!.change!.changeId, now: f.now }), /WRITE_CONFLICT/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.notEqual(handle, null);
    assert.throws(() => fs.fstatSync(handle!), { code: "EBADF" });
    assert.equal(readFileSync(f.file, "utf8"), before);
    assert.deepEqual(readdirSync(join(f.root, ".github", "workflows")), ["ci.yml"]);
  });

  for (const collision of ["file", "hard link"] as const) {
    test(operation + " preserves a pre-existing replacement " + collision, async (t) => {
      const f = setup();
      t.after(() => rmSync(f.root, { recursive: true, force: true }));
      approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
        subjectId: "tester", channel: "human-cli", now: f.now });
      const applied = operation === "revert"
        ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
        : null;
      const before = readFileSync(f.file, "utf8");
      const stamp = Date.now();
      t.mock.method(Date, "now", () => stamp);
      const temporary = f.file + ".ci-diet-" + process.pid + "-" + stamp.toString(36) + ".tmp";
      const unrelated = join(f.root, "unrelated.txt");
      writeFileSync(unrelated, "unrelated bytes");
      if (collision === "hard link") fs.linkSync(unrelated, temporary);
      else writeFileSync(temporary, "unrelated bytes");
      await assert.rejects(operation === "apply"
        ? applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
        : revertChange({ store: f.store, changeId: applied!.change!.changeId, now: f.now }), /WRITE_CONFLICT/);
      assert.equal(readFileSync(f.file, "utf8"), before);
      assert.equal(readFileSync(temporary, "utf8"), "unrelated bytes");
      assert.equal(readFileSync(unrelated, "utf8"), "unrelated bytes");
    });
  }
}

for (const operation of ["apply", "revert"] as const) {
  test(operation + " preserves edits made after its final journal write", async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    const edited = readFileSync(f.file, "utf8") + "# concurrent user edit\n";
    const saveChange = f.store.saveChange.bind(f.store);
    let injected = false;
    t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
      saveChange(change);
      if (change.state === (operation === "apply" ? "APPLYING" : "REVERTING")) {
        injected = true;
        writeFileSync(f.file, edited);
      }
    });
    const changeId = applied?.change?.changeId ?? f.store.changeIdFor(f.plan.planId, f.now);
    await assert.rejects(operation === "apply"
      ? applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : revertChange({ store: f.store, changeId, now: f.now }), /WRITE_CONFLICT/);
    assert.equal(injected, true);
    assert.equal(readFileSync(f.file, "utf8"), edited);
    assert.equal(f.store.readChange(changeId)?.state, operation === "apply" ? "RECOVERY_REQUIRED" : "REVERTING");
    assert.notEqual(f.store.readBackup(changeId), null);
    assert.deepEqual(readdirSync(join(f.root, ".github", "workflows")), ["ci.yml"]);
    t.mock.restoreAll();
    assert.equal((await revertChange({ store: f.store, changeId, now: f.now })).state, "CONFLICT");
    assert.equal(readFileSync(f.file, "utf8"), edited);
  });

  test(operation + " rechecks the target after a failed rename before retrying", async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
      subjectId: "tester", channel: "human-cli", now: f.now });
    const applied = operation === "revert"
      ? await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
      : null;
    const edited = readFileSync(f.file, "utf8") + "# user edit during rename contention\n";
    const changeId = applied?.change?.changeId ?? f.store.changeIdFor(f.plan.planId, f.now);
    const rename = fs.renameSync;
    let attempts = 0;
    const mocked = t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
      if (args[1] === f.file && ++attempts === 1) {
        writeFileSync(f.file, edited);
        throw Object.assign(new Error("simulated rename contention"), { code: "EPERM" });
      }
      return rename(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(operation === "apply"
        ? applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" })
        : revertChange({ store: f.store, changeId, now: f.now }), /WRITE_CONFLICT/);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(attempts, 1, "a conflict must prevent the next rename attempt");
    assert.equal(readFileSync(f.file, "utf8"), edited);
    assert.notEqual(f.store.readBackup(changeId), null);
    assert.deepEqual(readdirSync(join(f.root, ".github", "workflows")), ["ci.yml"]);
  });
}

test("an error reported after a successful rename commits exactly one verified change", async t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const planId = f.plan.planId;
  approvePlan({ store: f.store, planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const expected = applyEdits(f.text, f.plan.payload.edits).text;
  const rename = fs.renameSync;
  let replacements = 0;
  const injected = t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
    rename(...args);
    if (args[1] === f.file && ++replacements === 1) {
      throw Object.assign(new Error("late rename error"), { code: "EIO" });
    }
  });
  syncBuiltinESMExports();
  let result;
  try {
    result = await applyPlan({ store: f.store, planId, now: f.now, subjectId: "tester" });
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(replacements, 1);
  assert.equal(result.state, "applied");
  assert.ok(result.warnings?.includes("REPLACE_VERIFIED_AFTER_ERROR"));
  assert.equal(result.resultText, expected);
  assert.equal(readFileSync(f.file, "utf8"), expected);
  assert.ok(result.change);
  const { changeId } = result.change;
  const store = PatchStore.open(f.store.root);
  assert.equal(store.readChange(changeId)?.state, "APPLIED");
  assert.equal(store.readNonce(planId), null);
  assert.equal(store.readBackup(changeId)?.beforeText, f.text);

  const replay = await applyPlan({ store, planId, now: f.now, subjectId: "tester" });
  assert.equal(replay.state, "not_applied");
  assert.deepEqual(replay.reasons, ["NONCE_INVALID"]);
  assert.deepEqual(store.listChanges().map(row => row.changeId), [changeId]);
  assert.equal(readFileSync(f.file, "utf8"), expected);
  assert.equal((await revertChange({ store, changeId, now: f.now })).state, "REVERTED");
  assert.equal(readFileSync(f.file, "utf8"), f.text);
});

test("a failed replacement leaves the change not applied and keeps the approval retryable", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const nonce = fixture.store.readNonce(fixture.plan.planId);
  const rename = fs.renameSync;
  let attempts = 0;
  const blocked = t.mock.method(fs, "renameSync", (...params: Parameters<typeof renameSync>) => {
    if (params[1] === fixture.file) {
      attempts++;
      throw Object.assign(new Error("injected target rename denial"), { code: "EPERM" });
    }
    return rename(...params);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" }),
      /WRITE_CONFLICT.*injected target rename denial/,
    );
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 3);
  assert.equal(fixture.store.listChanges().at(-1)?.state, "NOT_APPLIED");
  assert.deepEqual(fixture.store.readNonce(fixture.plan.planId), nonce);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.deepEqual(readdirSync(join(fixture.root, ".github", "workflows")), ["ci.yml"], "a failed replacement leaves no temporary file");
  const changeId = fixture.store.changeIdFor(fixture.plan.planId, fixture.now);
  assert.equal(fixture.store.readBackup(changeId), null, "a replacement that never landed keeps no backup");
  assert.equal(existsSync(join(fixture.store.root, "backups", changeId)), false);
  const retried = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(retried.state, "applied");
  assert.notEqual(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("a journal write failure removes the backup it prepared", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const changeId = fixture.store.changeIdFor(fixture.plan.planId, fixture.now);
  const blockedRecord = join(fixture.store.root, "changes", changeId + ".json");
  mkdirSync(blockedRecord, { recursive: true });
  await assert.rejects(
    applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" }),
  );
  assert.equal(existsSync(join(fixture.store.root, "backups", changeId)), false, "an unreferenced backup is removed");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  rmSync(blockedRecord, { recursive: true, force: true });
  const retried = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(retried.state, "applied");
});

for (const failure of ["target stat", "APPLYING journal", "both journal writes"] as const) {
  test("apply recovers from a pre-replacement failure in " + failure, async (t) => {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const args = { store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" };
    const { nonce } = approvePlan({ ...args, confirmation: approvalConfirmation(f.plan), channel: "human-cli" });
    const saveChange = f.store.saveChange.bind(f.store);
    const stat = fs.statSync;
    const primary = new Error("injected pre-replacement I/O failure");
    const secondary = new Error("injected recovery journal failure");
    let prepared = false;
    t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
      if (change.state === "APPLYING" && failure !== "target stat") throw primary;
      if (change.state === "NOT_APPLIED" && failure === "both journal writes") throw secondary;
      saveChange(change);
      if (change.state === "PREPARED") prepared = true;
    });
    t.mock.method(fs, "statSync", (...params: Parameters<typeof fs.statSync>) => {
      if (failure === "target stat" && prepared && params[0] === f.file) throw primary;
      return stat(...params);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyPlan(args), (error: unknown) => failure === "both journal writes"
        ? error instanceof AggregateError && error.message.startsWith("RECOVERY_REQUIRED")
          && error.errors[0] === primary && error.errors[1] === secondary
        : error === primary);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    const changeId = f.store.changeIdFor(f.plan.planId, f.now);
    assert.equal(readFileSync(f.file, "utf8"), f.text);
    assert.deepEqual(f.store.readNonce(f.plan.planId), nonce);
    if (failure === "both journal writes") {
      assert.equal(f.store.readChange(changeId)?.state, "PREPARED");
      assert.equal(f.store.readBackup(changeId)?.beforeText, f.text);
      assert.equal((await revertChange({ store: f.store, changeId, now: f.now })).state, "NOT_APPLIED");
    }
    assert.equal(f.store.readChange(changeId)?.state, "NOT_APPLIED");
    assert.equal(f.store.readBackup(changeId), null);
    assert.equal((await applyPlan(args)).state, "applied");
  });
}

test("a failed APPLIED journal write recovers the same change without replacing the target again", async (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const args = { store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" };
  const { nonce } = approvePlan({ ...args, confirmation: approvalConfirmation(f.plan), channel: "human-cli" });
  const saveChange = f.store.saveChange.bind(f.store);
  const failure = new Error("APPLIED journal unavailable");
  const write = t.mock.method(f.store, "saveChange", (change: AppliedChange) => {
    if (change.state === "APPLIED") throw failure;
    saveChange(change);
  });
  try {
    await assert.rejects(applyPlan(args), (error: unknown) => error === failure);
  } finally {
    write.mock.restore();
  }

  const reopened = new PatchStore(f.store.root);
  const changeId = reopened.changeIdFor(f.plan.planId, f.now);
  const patched = applyEdits(f.text, f.plan.payload.edits).text;
  const backup = reopened.readBackup(changeId);
  assert.equal(readFileSync(f.file, "utf8"), patched);
  assert.equal(reopened.readChange(changeId)?.state, "APPLYING");
  assert.deepEqual(reopened.readNonce(f.plan.planId), nonce);
  assert.equal(backup?.beforeText, f.text);
  assert.equal(backup?.afterText, patched);

  const rename = fs.renameSync;
  let targetRenames = 0;
  const spy = t.mock.method(fs, "renameSync", (...params: Parameters<typeof renameSync>) => {
    if (params[1] === f.file) targetRenames++;
    return rename(...params);
  });
  syncBuiltinESMExports();
  try {
    const recovered = await applyPlan({ ...args, store: reopened });
    assert.equal(recovered.state, "applied");
    assert.equal(recovered.change?.changeId, changeId);
    assert.equal(recovered.resultText, patched);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(targetRenames, 0);
  assert.equal(readFileSync(f.file, "utf8"), patched);
  assert.deepEqual(reopened.listChanges().map(({ changeId, state }) => ({ changeId, state })), [{ changeId, state: "APPLIED" }]);
  assert.equal(reopened.readNonce(f.plan.planId), null);
  assert.deepEqual(reopened.readBackup(changeId), backup);
});

test("a PREPARED journal can recover or revert a result already on disk", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(applied.state, "applied");
  const patched = readFileSync(fixture.file, "utf8");
  const changeId = applied.change?.changeId ?? "";
  // Simulate the crash: the bytes are written, the journal still says PREPARED.
  fixture.store.saveChange({ ...applied.change!, state: "PREPARED" });
  const converged = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(converged.state, "applied");
  assert.equal(converged.change?.state, "APPLIED");
  assert.equal(readFileSync(fixture.file, "utf8"), patched);
  assert.equal(fixture.store.readChange(changeId)?.state, "APPLIED");
  assert.equal(fixture.store.readNonce(fixture.plan.planId), null);
  // The interrupted change can still be reverted.
  fixture.store.saveChange({ ...applied.change!, state: "PREPARED" });
  const reverted = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("revert of an interrupted change whose replacement never landed marks it not applied", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change?.changeId ?? "";
  writeFileSync(fixture.file, fixture.text, "utf8");
  fixture.store.saveChange({ ...applied.change!, state: "PREPARED" });
  const reverted = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(reverted.state, "NOT_APPLIED");
  assert.equal(reverted.reason, "TARGET_UNCHANGED");
  assert.equal(fixture.store.readChange(changeId)?.state, "NOT_APPLIED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("apply rejects an approval nonce older than the TTL", async (t) => {
  const fixture = setup(WORKFLOW, "CD005");
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const later = new Date(fixture.now.getTime() + 601_000);
  const expired = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: later, subjectId: "tester" });
  assert.equal(expired.state, "not_applied");
  assert.deepEqual(expired.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  const widened = await applyPlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    now: later,
    subjectId: "tester",
    approvalTtlSeconds: 1_000,
  });
  assert.equal(widened.state, "applied");
});

test("apply rejects a nonce approved for a different subject", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "alice",
    channel: "human-cli",
    now: fixture.now,
  });
  const foreign = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "bob" });
  assert.equal(foreign.state, "not_applied");
  assert.deepEqual(foreign.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  const owner = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "alice" });
  assert.equal(owner.state, "applied");
});

test("a nonce cleanup failure after a successful replacement keeps the change applied", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  t.mock.method(fixture.store, "consumeNonce", () => {
    throw new Error("injected nonce cleanup failure");
  });
  const result = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(result.state, "applied");
  assert.equal(result.change?.state, "APPLIED");
  assert.deepEqual(result.warnings, ["NONCE_NOT_CONSUMED"]);
  assert.notEqual(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.notEqual(fixture.store.readNonce(fixture.plan.planId), null);
});


test("a surviving approval converges on an applied target instead of rewriting it", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  t.mock.method(fixture.store, "consumeNonce", () => {
    throw new Error("injected nonce cleanup failure");
  });
  const first = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(first.state, "applied");
  assert.notEqual(fixture.store.readNonce(fixture.plan.planId), null);
  const patched = readFileSync(fixture.file, "utf8");
  // The target already holds the planned result, so the second call converges on
  // the recorded change (retrying the cleanup) and never writes the file again.
  const second = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(second.state, "applied");
  assert.deepEqual(second.warnings, ["NONCE_NOT_CONSUMED"]);
  assert.equal(second.change?.changeId, first.change?.changeId);
  assert.equal(readFileSync(fixture.file, "utf8"), patched);
  assert.equal(fixture.store.listChanges().length, 1);
  assert.equal(fixture.store.readChange(first.change!.changeId)?.state, "APPLIED");
});

test("a reverted change cannot be applied again with the stale approval", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  t.mock.method(fixture.store, "consumeNonce", () => {
    throw new Error("injected nonce cleanup failure");
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const reverted = await revertChange({ store: fixture.store, changeId: applied.change!.changeId, now: fixture.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.notEqual(fixture.store.readNonce(fixture.plan.planId), null);
  const replay = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(replay.state, "not_applied");
  assert.deepEqual(replay.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.equal(fixture.store.readChange(applied.change!.changeId)?.state, "REVERTED");
});

test("a conflicted approval cannot be replayed after the bytes are restored", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  t.mock.method(fixture.store, "consumeNonce", () => {
    throw new Error("injected nonce cleanup failure");
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  writeFileSync(fixture.file, readFileSync(fixture.file, "utf8") + "# local edit\n", "utf8");
  assert.equal((await revertChange({ store: fixture.store, changeId, now: fixture.now })).state, "CONFLICT");
  // Restoring the pre-apply bytes does not revive the spent approval.
  writeFileSync(fixture.file, fixture.text, "utf8");
  const replay = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(replay.state, "not_applied");
  assert.deepEqual(replay.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.equal(fixture.store.readChange(changeId)?.state, "CONFLICT");
});
test("a conflicted revert converges once the original bytes are restored", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  const patched = readFileSync(fixture.file, "utf8");
  writeFileSync(fixture.file, patched + "# local edit\n", "utf8");
  const conflict = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(conflict.state, "CONFLICT");
  assert.equal(fixture.store.readChange(changeId)?.state, "CONFLICT");
  // The user restores the pre-apply bytes by hand: the goal already holds.
  writeFileSync(fixture.file, fixture.text, "utf8");
  const converged = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(converged.state, "REVERTED");
  assert.equal(fixture.store.readChange(changeId)?.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("a conflicted revert still warns but retries when the file holds the patched bytes", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  const patched = readFileSync(fixture.file, "utf8");
  writeFileSync(fixture.file, patched + "# local edit\n", "utf8");
  assert.equal((await revertChange({ store: fixture.store, changeId, now: fixture.now })).state, "CONFLICT");
  // Another hand edit puts back exactly the applied bytes: the revert is safe again.
  writeFileSync(fixture.file, patched, "utf8");
  const retried = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(retried.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});

test("approval at exactly the plan expiry is rejected and one millisecond earlier is accepted", (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const expiresAt = new Date(fixture.now.getTime() + 60_000);
  const payload = { ...fixture.plan.payload, expiresAt: expiresAt.toISOString().replace(/\.\d{3}Z$/, "Z") };
  const plan = { ...fixture.plan, payload, planDigest: digestOf(payload) };
  fixture.store.savePlan(plan, { coverageWriteAllowed: true, reportId: null });
  const input = {
    store: fixture.store,
    planId: plan.planId,
    confirmation: approvalConfirmation(plan),
    subjectId: "tester",
    channel: "human-cli" as const,
  };
  assert.throws(() => approvePlan({ ...input, now: expiresAt }), /PLAN_EXPIRED/);
  const approved = approvePlan({ ...input, now: new Date(expiresAt.getTime() - 1) });
  assert.equal(approved.plan.status.state, "approved");
});

test("an approval nonce expiring exactly now is rejected", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const boundary = new Date(fixture.now.getTime() + 1000);
  const expired = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: boundary, subjectId: "tester", approvalTtlSeconds: 1 });
  assert.equal(expired.state, "not_applied");
  assert.deepEqual(expired.reasons, ["NONCE_INVALID"]);
  const accepted = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: new Date(boundary.getTime() - 1), subjectId: "tester", approvalTtlSeconds: 1 });
  assert.equal(accepted.state, "applied");
});

test("wrong confirmation never approves", () => {
  const fixture = setup();
  assert.throws(
    () => approvePlan({
      store: fixture.store,
      planId: fixture.plan.planId,
      confirmation: "000000000000",
      subjectId: "tester",
      channel: "human-cli",
      now: fixture.now,
    }),
    /NONCE_INVALID/,
  );
});

test("an aborted apply leaves the target, journal, and approval untouched", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester", signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  assert.equal(fixture.store.listChanges().length, 0);
  assert.notEqual(fixture.store.readNonce(fixture.plan.planId), null);
  // The writer lease was released, so the unchanged approval can still apply.
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  assert.equal(applied.state, "applied");
});

test("apply honors a shorter configured approval lifetime", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({ store: fixture.store, planId: fixture.plan.planId, confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester", channel: "human-cli", now: fixture.now });
  const later = new Date(fixture.now.getTime() + 300_000);
  const rejected = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: later,
    subjectId: "tester", approvalTtlSeconds: 100 });
  assert.equal(rejected.state, "not_applied");
  assert.ok(rejected.reasons.includes("NONCE_INVALID"), "reasons: " + rejected.reasons.join(","));
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: later,
    subjectId: "tester", approvalTtlSeconds: 600 });
  assert.equal(applied.state, "applied");
});

test("apply honors a configured policy freshness bound", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({ store: fixture.store, planId: fixture.plan.planId, confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester", channel: "human-cli", now: fixture.now });
  const later = new Date(fixture.now.getTime() + 601_000);
  const rejected = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: later,
    subjectId: "tester", approvalTtlSeconds: 1200 });
  assert.equal(rejected.state, "not_applied");
  assert.ok(rejected.reasons.includes("POLICY_STALE"), "reasons: " + rejected.reasons.join(","));
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: later,
    subjectId: "tester", approvalTtlSeconds: 1200, policyMaxAgeSeconds: 1200 });
  assert.equal(applied.state, "applied");
});

test("an aborted revert keeps the applied change until a retry finishes it", async (t) => {
  const fixture = setup();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  approvePlan({
    store: fixture.store,
    planId: fixture.plan.planId,
    confirmation: approvalConfirmation(fixture.plan),
    subjectId: "tester",
    channel: "human-cli",
    now: fixture.now,
  });
  const applied = await applyPlan({ store: fixture.store, planId: fixture.plan.planId, now: fixture.now, subjectId: "tester" });
  const changeId = applied.change!.changeId;
  const patched = readFileSync(fixture.file, "utf8");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => revertChange({ store: fixture.store, changeId, now: fixture.now, signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(readFileSync(fixture.file, "utf8"), patched);
  assert.equal(fixture.store.readChange(changeId)?.state, "APPLIED");
  const reverted = await revertChange({ store: fixture.store, changeId, now: fixture.now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(fixture.file, "utf8"), fixture.text);
});


test("expired unused approvals can be renewed, while active or used approvals cannot", async (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const input = { store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-ui" as const, approvalTtlSeconds: 1, now: f.now };
  const first = approvePlan(input);
  assert.throws(() => approvePlan(input), /PLAN_ALREADY_APPROVED/);
  const now = new Date(f.now.getTime() + 1000);
  const renewed = approvePlan({ ...input, now });
  assert.notEqual(first.nonce.nonceId, renewed.nonce.nonceId);
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, subjectId: "tester", now });
  assert.equal(applied.state, "applied");
  assert.equal(applied.change!.approvalChannel, "human-ui");
  await revertChange({ store: f.store, changeId: applied.change!.changeId, now });
  assert.throws(() => approvePlan({ ...input, now: new Date(now.getTime() + 2000) }), /PLAN_ALREADY_USED/);
});


test("an interrupted renewal can be approved again without activating its unpublished nonce", async (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const input = { store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli" as const, approvalTtlSeconds: 1, now: f.now };
  const first = approvePlan(input);
  const next = { ...input, now: new Date(f.now.getTime() + 1000) };
  const save = f.store.saveNonce.bind(f.store);
  t.mock.method(f.store, "updatePlanStatus", () => { throw new Error("plan status write failed"); });
  t.mock.method(f.store, "saveNonce", (planId: string, nonce: typeof first.nonce) => {
    if (nonce.nonceId === first.nonce.nonceId) throw new Error("nonce rollback failed");
    save(planId, nonce);
  });
  try {
    assert.throws(() => approvePlan(next));
  } finally {
    t.mock.restoreAll();
  }

  const unpublished = f.store.readNonce(f.plan.planId);
  assert.ok(unpublished);
  assert.notEqual(unpublished.nonceId, first.nonce.nonceId);
  assert.deepEqual(f.store.readPlan(f.plan.planId)?.plan.status, first.plan.status);
  const refused = await applyPlan(next);
  assert.deepEqual(refused.reasons, ["NONCE_INVALID"]);
  assert.equal(readFileSync(f.file, "utf8"), f.text);
  assert.throws(() => approvePlan(input), /NONCE_INVALID/);
  assert.throws(() => approvePlan({ ...next, confirmation: "incorrect" }), /NONCE_INVALID/);

  const retry = { ...next, now: new Date(next.now.getTime() + 1000) };
  const renewed = approvePlan(retry);
  assert.equal(renewed.plan.status.revision, first.plan.status.revision + 1);
  assert.equal(renewed.plan.status.approvalNonceId, renewed.nonce.nonceId);
  assert.notEqual(renewed.nonce.nonceId, unpublished.nonceId);
  assert.equal((await applyPlan(retry)).state, "applied");
});

test("apply validates approved stored concurrency values before backups or writes", async (t) => {
  for (const replacement of ["concurrency:\n  group: shared\n  cancel-in-progress: true", "concurrency:\n  group: shared\n  cancel-in-progress: false"]) {
    const f = setup();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const { applyEdits } = await import("../../src/core/patch/edits.ts");
    const { digestOf } = await import("../../src/shared/cdj1.ts");
    const edits = [{ ...f.plan.payload.edits[0]!, replacementUtf8: replacement }];
    const payload = { ...f.plan.payload, edits, resultHash: applyEdits(f.text, edits).hash };
    const digest = digestOf(payload);
    const plan = { ...f.plan, payload, planDigest: digest, planId: "p_" + digest.slice(7, 31) };
    f.store.savePlan(plan, { coverageWriteAllowed: true, reportId: null });
    approvePlan({ store: f.store, planId: plan.planId, confirmation: approvalConfirmation(plan), subjectId: "tester", channel: "human-cli", now: f.now });
    const result = await applyPlan({ store: f.store, planId: plan.planId, subjectId: "tester", now: f.now });
    assert.equal(result.state, "not_applied");
    assert.ok(result.reasons.includes("EDIT_OUT_OF_SCOPE"));
    assert.equal(readFileSync(f.file, "utf8"), f.text);
    assert.equal(f.store.listChanges().length, 0);
  }
});

test("revert rereads the journal after another writer completes the revert", async (t) => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const applied = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  assert.equal(applied.state, "applied");
  assert.ok(applied.change !== null);
  const { changeId } = applied.change;
  const firstRevert = new Date(f.now.getTime() + 1000);
  const otherEdit = f.text + "# later edit\n";
  let interleaved = false;
  const result = await revertChange({
    store: f.store, changeId, now: new Date(f.now.getTime() + 2000),
    ids: { ...systemIds, suffix(length) {
      if (!interleaved) {
        interleaved = true;
        const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
          import { revertChange } from ${JSON.stringify(new URL("../../src/core/patch/apply.ts", import.meta.url).href)};
          import { PatchStore } from ${JSON.stringify(new URL("../../src/core/patch/store.ts", import.meta.url).href)};
          const [root, changeId, at] = process.argv.slice(1);
          const result = await revertChange({ store: new PatchStore(root), changeId, now: new Date(at) });
          if (result.state !== "REVERTED") throw new Error(JSON.stringify(result));
        `, f.store.root, changeId, firstRevert.toISOString()], { encoding: "utf8", timeout: 15_000 });
        assert.equal(child.status, 0, child.stderr);
        writeFileSync(f.file, otherEdit);
      }
      return systemIds.suffix(length);
    } },
  });
  assert.equal(interleaved, true);
  assert.deepEqual(result, { state: "REVERTED", reason: "CHANGE_NOT_APPLIED" });
  assert.equal(f.store.readChange(changeId)?.state, "REVERTED");
  assert.equal(f.store.readChange(changeId)?.updatedAt, firstRevert.toISOString().replace(".000Z", "Z"));
  assert.equal(readFileSync(f.file, "utf8"), otherEdit);
});

test("digest rechecks the applied target independently of unrelated workflow changes", async t => {
  const f = setup(WORKFLOW, "CD005");
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  approvePlan({ store: f.store, planId: f.plan.planId,
    confirmation: approvalConfirmation(f.plan), subjectId: "tester", channel: "human-cli", now: f.now });
  const result = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  assert.equal(result.change?.state, "APPLIED");
  const check = () => auditChanges(f.store, f.binding.bindingId, f.root, 524288)[0]!;
  const after = fs.readFileSync(f.file, "utf8");
  assert.equal(check().state, "maintained");
  writeFileSync(f.file, "# note\n" + after);
  assert.equal(check().state, "maintained");
  writeFileSync(f.file, after.replace("timeout-minutes: 15", "timeout-minutes: 30"));
  assert.equal(check().state, "modified");
  assert.equal(check().review, true);
  writeFileSync(f.file, WORKFLOW);
  assert.equal(check().state, "removed");
  writeFileSync(f.file, "jobs: [");
  assert.equal(check().state, "unknown");
  rmSync(f.file);
  assert.equal(check().state, "removed");
});

test("digest follows a moved cache step and declines ambiguous matches", () => {
  const edit = { kind: "insertMapping" as const, ruleId: "CD006" as const, semanticPath: "jobs.build.steps[0].with.cache",
    startByte: 0, endByte: 0, replacementUtf8: "" };
  const source = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n";
  const setup = "      - uses: actions/setup-node@v4\n        with:\n          cache: npm\n";
  const check = (steps: string) => targetState(source + setup, source + steps, [edit]);
  assert.equal(check("      - run: echo ok\n" + setup), "maintained");
  assert.equal(check(setup.replace("npm", "pnpm")), "modified");
  assert.equal(check("      - run: npm ci\n"), "removed");
  assert.equal(check(setup + setup), "unknown");
});

test("a changed patch algorithm requires a fresh preview even after approval", async t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.store.savePlan(f.plan, { coverageWriteAllowed: true, reportId: null, patchVersions: { CD001: "9.9.9" } });
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  const result = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  assert.equal(result.state, "not_applied");
  assert.deepEqual(result.reasons, ["RULE_NOT_ALLOWED"]);
  assert.equal(readFileSync(f.file, "utf8"), f.text);
});

test("impact counts applied changes through the period boundary and drops reverted entries", async t => {
  const f = setup(WORKFLOW, "CD005");
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: f.root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: f.root });
  const report = (elapsed: number, period: "monthly" | "quarterly") =>
    impact(f.store, [f.root], 524288, new Date(f.now.getTime() + elapsed), period);
  approvePlan({ store: f.store, planId: f.plan.planId, confirmation: approvalConfirmation(f.plan),
    subjectId: "tester", channel: "human-cli", now: f.now });
  assert.equal(report(0, "monthly").counts.applied, 0);
  const { change } = await applyPlan({ store: f.store, planId: f.plan.planId, now: f.now, subjectId: "tester" });
  assert.ok(change && change.state === "APPLIED");
  const reads = t.mock.method(f.store, "readMeasurement");
  assert.equal(report(-1, "monthly").counts.applied, 0);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(report(0, "monthly").counts.applied, 1);
  for (const [period, days] of [["monthly", 30], ["quarterly", 90]] as const) {
    const boundary = days * 86_400_000;
    reads.mock.resetCalls();
    const included = report(boundary, period);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(included.repositories[0]?.changes[0]?.observedMedianSeconds, null);
    assert.deepEqual(included.gaps, []);
    assert.deepEqual(included.repositories[0]?.changes.map(c => c.changeId), [change.changeId]);
    assert.deepEqual(included.counts, { applied: 1, maintained: 1, measured: 0, regressions: 0, improved: 0 });
    assert.deepEqual(included.rates, { maintained: 1, measured: 0, regressions: 0 });
    const expired = report(boundary + 1, period);
    assert.equal(reads.mock.callCount(), 1, "expired entries do not load measurements");
    assert.equal(expired.counts.applied, 0);
    assert.deepEqual(expired.rates, { maintained: null, measured: null, regressions: null });
  }
  const now = new Date(f.now.getTime() + 1000);
  assert.equal((await revertChange({ store: f.store, changeId: change.changeId, now })).state, "REVERTED");
  const reverted = report(1000, "monthly");
  assert.deepEqual(reverted.repositories[0]?.changes, []);
  assert.equal(reverted.counts.applied, 0);
  assert.equal(reverted.rates.maintained, null);
});

test("failed plan publication rolls back metadata and permits a clean retry", t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const meta = { coverageWriteAllowed: true, reportId: null };
  for (const retained of [false, true]) {
    const root = join(f.root, retained ? "retained" : "fresh");
    const store = PatchStore.open(root, { ...DEFAULT_CONFIG.storage, storeMaxBytes: 512 });
    const path = join(root, "plans", f.plan.planId + ".meta.json");
    const previous = JSON.stringify({ coverageWriteAllowed: false, reportId: null });
    if (retained) writeFileSync(path, previous);
    const initial = store.usage();
    assert.throws(() => store.savePlanIfAbsent(f.plan, meta), /STORAGE_QUOTA_EXCEEDED/);
    assert.equal(store.readPlan(f.plan.planId), null);
    if (retained) assert.equal(readFileSync(path, "utf8"), previous);
    else assert.equal(existsSync(path), false);
    assert.deepEqual(store.usage(), initial);
    const retry = PatchStore.open(root);
    retry.savePlanIfAbsent(f.plan, meta);
    assert.deepEqual(retry.readPlan(f.plan.planId), { plan: f.plan, meta });
  }
});
