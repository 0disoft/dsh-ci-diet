import { auditChanges } from "../../src/core/analysis/regression.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runStaticScan } from "../../src/core/scan/scan.ts";
import { npmCacheTargets } from "../../src/core/rules/npm-cache.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import { buildRequestedPlan } from "../../src/core/patch/request-plan.ts";
import { claimsFromTokens } from "../../src/core/patch/eligibility.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { approvePlan, approvalConfirmation } from "../../src/core/patch/approval.ts";
import { applyPlan, revertChange } from "../../src/core/patch/apply.ts";
import { applyEdits, planNpmCacheEdit } from "../../src/core/patch/edits.ts";
import { semanticProblems } from "../../src/core/patch/semantic.ts";
import { isolatedEnv } from "../helpers/test-env.ts";

const PATH = ".github/workflows/ci.yml";
const SOURCE = "name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '22' # keep this comment\n      - run: npm ci\n      - run: npm test\n";

function fixture(t: { after(fn: () => void): void }, source = SOURCE) {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, PATH), source);
  writeFileSync(join(root, "package.json"), '{"name":"fixture","private":true}');
  writeFileSync(join(root, "package-lock.json"), '{"name":"fixture","lockfileVersion":3,"packages":{}}');
  for (const args of [["init", "--quiet"], ["add", "--", "package.json", "package-lock.json"]]) execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe", timeout: 5000 });
  return root;
}

function planned(root: string) {
  const now = new Date();
  const scan = runStaticScan({ workspaceRoot: root });
  const finding = scan.report.findings.find((f) => f.ruleId === "CD006");
  assert.ok(finding);
  assert.equal(finding.standaloneRunnerSeconds.status, "unknown");
  const requested = buildRequestedPlan({ binding: scan.binding, workflow: scan.workflows[0]!, text: readFileSync(join(root, PATH), "utf8"),
    rule: "CD006", allowedRules: ["CD006"], jobKey: "test", stepIndex: 1, minutes: null, finding, coverage: scan.report.coverage,
    claims: claimsFromTokens([]), history: null, evidenceRef: "test:cache", issuedBy: { channel: "human-cli", subjectId: "tester" }, now });
  assert.equal(requested.ok, true, JSON.stringify(requested));
  if (!requested.ok) throw new Error("plan failed");
  const store = PatchStore.open(join(root, ".ci-diet"));
  store.saveBinding(scan.binding);
  store.saveAttestation(requested.attestation);
  store.savePlan(requested.plan, { coverageWriteAllowed: true, reportId: scan.report.reportId });
  return { store, now, plan: requested.plan };
}

test("offline cache scan -> plan -> human approval -> apply -> revert preserves tests and source", async (t) => {
  const root = fixture(t);
  const { store, now, plan } = planned(root);
  const options = { store, now, planId: plan.planId, subjectId: "tester", allowedRules: ["CD006"] as const };
  assert.equal((await applyPlan(options)).state, "not_applied");
  approvePlan({ ...options, channel: "human-cli", confirmation: approvalConfirmation(plan) });
  const applied = await applyPlan(options);
  assert.equal(applied.state, "applied", JSON.stringify(applied));
  const result = readFileSync(join(root, PATH), "utf8");
  assert.match(result, /cache: npm/);
  assert.match(result, /cache-dependency-path: package-lock.json/);
  assert.match(result, /node-version: '22' # keep this comment/);
  assert.match(result, /run: npm ci\n      - run: npm test/);
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
  const reverted = await revertChange({ store, changeId: applied.change!.changeId, now });
  assert.equal(reverted.state, "REVERTED");
  assert.equal(readFileSync(join(root, PATH), "utf8"), SOURCE);
});

test("a lockfile changed after approval invalidates the cache plan", async (t) => {
  const root = fixture(t);
  const { store, now, plan } = planned(root);
  approvePlan({ store, now, planId: plan.planId, subjectId: "tester", channel: "human-cli", confirmation: approvalConfirmation(plan) });
  writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3,"packages":{"new":{}}}');
  const result = await applyPlan({ store, now, planId: plan.planId, subjectId: "tester" });
  assert.equal(result.state, "not_applied");
  assert.ok(result.reasons.includes("DEPENDENCY_HASH_MISMATCH"), JSON.stringify(result));
  assert.equal(readFileSync(join(root, PATH), "utf8"), SOURCE);
});

test("cache candidates skip existing caches, unsupported versions, conditions and alternate roots", () => {
  for (const source of [
    SOURCE.replace("node-version:", "cache: npm\n          node-version:"),
    SOURCE.replace("node-version:", "package-manager-cache: false\n          node-version:"),
    SOURCE.replace("setup-node@v4", "setup-node@v6"),
    SOURCE.replace("- run: npm ci", "- run: npm ci\n        working-directory: app"),
    SOURCE.replace("node-version:", "cache-dependency-path: app/package-lock.json\n          node-version:"),
    SOURCE.replace("- run: npm ci", "- run: npm ci\n        if: success()"),
    SOURCE.replace("checkout@v4", "checkout@v4\n        with:\n          repository: other/repo"),
    SOURCE.replace("- run: npm test", "- uses: actions/cache@v4"),
    SOURCE.replace("    runs-on:", "    defaults:\n      run:\n        working-directory: '${{ matrix.dir }}'\n    runs-on:"),
  ]) assert.equal(npmCacheTargets(parseWorkflow(PATH, source)).length, 0, source);
});

test("no cache finding without a tracked root lockfile", (t) => {
  const root = fixture(t);
  execFileSync("git", ["rm", "--cached", "--", "package-lock.json"], { cwd: root, windowsHide: true, stdio: "pipe", timeout: 5000 });
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
});

test("does not key package-lock when npm ci actually uses shrinkwrap", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "npm-shrinkwrap.json"), '{"lockfileVersion":3}');
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
});

test("cache insertion preserves CRLF and rejects changes outside its two inputs", () => {
  for (const source of [SOURCE, SOURCE.replace("        with:\n          node-version: '22' # keep this comment\n", "")].map((s) => s.replaceAll("\n", "\r\n"))) {
    const workflow = parseWorkflow(PATH, source);
    const edit = planNpmCacheEdit(source, workflow.jobs[0]!, workflow.jobs[0]!.steps[1]!).edit!;
    const result = applyEdits(source, [edit]).text;
    assert.doesNotMatch(result, /(?<!\r)\n|\r\r/);
    assert.deepEqual(semanticProblems({ original: workflow, originalText: source, resultText: result, edits: [edit] }), []);
    assert.ok(semanticProblems({ original: workflow, originalText: source, resultText: result.replace("npm test", "echo skipped"), edits: [edit] }).length > 0);
  }
});

test("CLI creates an offline CD006 plan in a fresh state directory", (t) => {
  const root = fixture(t);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../../src/cli/index.ts"), "plan", "--cwd", root,
    "--state-dir", join(root, "state"), "--rule", "CD006", "--workflow", PATH, "--job", "test", "--step", "1", "--json"],
  { env: isolatedEnv(), encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).payload.ruleIds[0], "CD006");
  assert.equal(readFileSync(join(root, PATH), "utf8"), SOURCE);
});


test("latest setup-node supports nested npm locks but respects automatic caching and opt-outs", async (t) => {
  const root = fixture(t, SOURCE.replace("setup-node@v4", "setup-node@v7"));
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 1);
  writeFileSync(join(root, "package.json"), '{"packageManager":"npm@11.0.0"}');
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
  writeFileSync(join(root, "package.json"), '{}');
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "app/package.json"), '{}');
  writeFileSync(join(root, "app/package-lock.json"), '{"lockfileVersion":3}');
  execFileSync("git", ["add", "--", "app/package.json", "app/package-lock.json"], { cwd: root, windowsHide: true });
  writeFileSync(join(root, PATH), SOURCE.replace("setup-node@v4", "setup-node@v7").replace("- run: npm ci", "- run: npm ci\n        working-directory: app"));
  const { store, now, plan } = planned(root);
  approvePlan({ store, planId: plan.planId, now, confirmation: approvalConfirmation(plan), subjectId: "tester", channel: "human-cli" });
  assert.equal((await applyPlan({ store, planId: plan.planId, now, subjectId: "tester" })).state, "applied");
  assert.match(readFileSync(join(root, PATH), "utf8"), /cache-dependency-path: app\/package-lock.json/);
});

test("pnpm store caching preserves frozen installs and all test commands", async (t) => {
  const source = SOURCE.replace("- uses: actions/setup-node@v4", "- uses: pnpm/action-setup@v4\n      - uses: actions/setup-node@v7").replace("npm ci", "pnpm install --frozen-lockfile");
  const root = fixture(t, source);
  writeFileSync(join(root, "pnpm-lock.yaml"), 'lockfileVersion: 9\n');
  execFileSync("git", ["add", "--", "pnpm-lock.yaml"], { cwd: root, windowsHide: true });
  const scan = runStaticScan({ workspaceRoot: root });
  const finding = scan.report.findings.find((f) => f.ruleId === "CD006")!;
  assert.ok(finding);
  const target = npmCacheTargets(scan.workflows[0]!, root)[0]!;
  assert.equal(target.manager, "pnpm");
  const request = buildRequestedPlan({ binding: scan.binding, workflow: scan.workflows[0]!, text: source,
    rule: "CD006", allowedRules: ["CD006"], jobKey: "test", stepIndex: 2, minutes: null, finding,
    coverage: scan.report.coverage, claims: claimsFromTokens([]), history: null, evidenceRef: "test", issuedBy: { channel: "human-cli", subjectId: "tester" }, now: new Date() });
  assert.ok(request.ok, JSON.stringify(request));
  if (!request.ok) return;
  const store = PatchStore.open(join(root, "state"));
  store.saveBinding(scan.binding); store.saveAttestation(request.attestation); store.savePlan(request.plan, { coverageWriteAllowed: true, reportId: null });
  const now = new Date();
  approvePlan({ store, now, planId: request.plan.planId, confirmation: approvalConfirmation(request.plan), subjectId: "tester", channel: "human-cli" });
  const applied = await applyPlan({ store, now, planId: request.plan.planId, subjectId: "tester" });
  assert.equal(applied.state, "applied", JSON.stringify(applied));
  assert.match(readFileSync(join(root, PATH), "utf8"), /cache: pnpm/);
  assert.match(readFileSync(join(root, PATH), "utf8"), /pnpm install --frozen-lockfile/);
});


test("modern automatic-cache declarations and explicit opt-outs are preserved", (t) => {
  const root = fixture(t);
  for (const major of [5, 6, 7]) {
    const source = SOURCE.replace("setup-node@v4", "setup-node@v" + major);
    writeFileSync(join(root, "package.json"), '{"devEngines":{"packageManager":{"name":"npm"}}}');
    assert.equal(npmCacheTargets(parseWorkflow(PATH, source), root).length, 0);
    writeFileSync(join(root, "package.json"), '{}');
    assert.equal(npmCacheTargets(parseWorkflow(PATH, source), root).length, 1);
    assert.equal(npmCacheTargets(parseWorkflow(PATH, source.replace("node-version:", "package-manager-cache: false\n          node-version:")), root).length, 0);
  }
});

const BUN_SOURCE = SOURCE.replace("actions/setup-node@v4", "oven-sh/setup-bun@v2").replace("node-version: '22'", "bun-version: latest").replaceAll("npm ci", "bun install --frozen-lockfile");
function bunFixture(t: { after(fn: () => void): void }, source = BUN_SOURCE) {
  const root = fixture(t, source);
  writeFileSync(join(root, "bun.lock"), '{"lockfileVersion":1}');
  execFileSync("git", ["add", "--", "bun.lock"], { cwd: root, windowsHide: true, timeout: 5000 });
  return root;
}
test("Bun cache plan preserves frozen install and tests through approval/apply/revert", async (t) => {
  const root = bunFixture(t);
  const { store, now, plan } = planned(root);
  approvePlan({ store, now, planId: plan.planId, subjectId: "tester", channel: "human-cli", confirmation: approvalConfirmation(plan) });
  const result = await applyPlan({ store, now, planId: plan.planId, subjectId: "tester" });
  assert.equal(result.state, "applied", JSON.stringify(result));
  const text = readFileSync(join(root, PATH), "utf8");
  assert.match(text, /uses: actions\/cache@v4/);
  assert.match(text, /steps.ci_diet_bun.outputs.bun-version/);
  assert.match(text, /hashFiles\('bun.lock'\)/);
  assert.match(text, /bun install --frozen-lockfile/);
  assert.match(text, /npm test/);
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
  assert.equal((await revertChange({ store, changeId: result.change!.changeId, now })).state, "REVERTED");
  assert.equal(readFileSync(join(root, PATH), "utf8"), BUN_SOURCE);
});
test("Bun lock changes invalidate approval and custom cache settings stay ineligible", async (t) => {
  const root = bunFixture(t), { store, now, plan } = planned(root);
  approvePlan({ store, now, planId: plan.planId, subjectId: "tester", channel: "human-cli", confirmation: approvalConfirmation(plan) });
  writeFileSync(join(root, "bun.lock"), '{"lockfileVersion":1,"changed":true}');
  assert.ok((await applyPlan({ store, now, planId: plan.planId, subjectId: "tester" })).reasons.includes("DEPENDENCY_HASH_MISMATCH"));
  writeFileSync(join(root, "bunfig.toml"), '[install.cache]\ndir="elsewhere"');
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
});
test("Bun canonical insertion handles CRLF and rejects changes to tests or arbitrary cache paths", (t) => {
  const source = BUN_SOURCE.replaceAll("\n", "\r\n"), root = bunFixture(t, source);
  const { plan } = planned(root), edits = plan.payload.edits;
  const original = parseWorkflow(PATH, source), result = applyEdits(source, edits).text;
  assert.deepEqual(semanticProblems({ original, originalText: source, resultText: result, edits }), []);
  assert.doesNotMatch(result, /(?<!\r)\n|\r\r/);
  for (const text of [result.replace("npm test", "echo skipped"), result.replace("~/.bun/install/cache", "~/.ssh")]) {
    assert.ok(semanticProblems({ original, originalText: source, resultText: text, edits }).length > 0);
  }
});
test("Bun excludes dynamic directories, overridden env, existing caches and untracked locks", (t) => {
  for (const source of [BUN_SOURCE.replace("- run: bun install", "- run: bun install" ).replace("--frozen-lockfile", "--frozen-lockfile\n        working-directory: '${{ matrix.dir }}'"),
    BUN_SOURCE.replace("on: [push, pull_request]", "on: [push, pull_request]\nenv:\n  BUN_INSTALL_CACHE_DIR: custom"),
    BUN_SOURCE.replace("- run: npm test", "- uses: actions/cache@v4")]) {
    const root = bunFixture(t, source);
    assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
  }
  const root = bunFixture(t);
  execFileSync("git", ["rm", "--cached", "--", "bun.lock"], { cwd: root, windowsHide: true, timeout: 5000, stdio: "pipe" });
  assert.equal(runStaticScan({ workspaceRoot: root }).report.findings.filter((f) => f.ruleId === "CD006").length, 0);
});

test("digest flags a disabled Bun cache or its setup after application", async t => {
  const root = bunFixture(t);
  const { store, now, plan } = planned(root);
  approvePlan({ store, now, planId: plan.planId, subjectId: "tester", channel: "human-cli", confirmation: approvalConfirmation(plan) });
  const result = await applyPlan({ store, now, planId: plan.planId, subjectId: "tester" });
  assert.equal(result.state, "applied");
  const file = join(root, PATH);
  const text = readFileSync(file, "utf8");
  const check = () => auditChanges(store, plan.payload.bindingId, root, 524288)[0]!;
  writeFileSync(file, "# unchanged steps\n" + text);
  assert.equal(check().state, "maintained");
  for (const action of ["actions/cache@v4", "oven-sh/setup-bun@v2"]) {
    writeFileSync(file, text.replace("uses: " + action, "uses: " + action + "\n        if: false"));
    const audit = check();
    assert.equal(audit.state, "modified");
    assert.equal(audit.review, true);
  }
});

test("CD006 resolves equivalent working directories to the same tracked lockfile", async (t) => {
  const root = fixture(t);
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "app/package.json"), "{}");
  writeFileSync(join(root, "app/package-lock.json"), '{"lockfileVersion":3}');
  execFileSync("git", ["add", "--", "app/package.json", "app/package-lock.json"], { cwd: root, windowsHide: true });
  for (const dir of ["app", "app//", "./app/./"]) {
    writeFileSync(join(root, PATH), SOURCE.replace("- run: npm ci", "- run: npm ci\n        working-directory: " + dir));
    const scan = runStaticScan({ workspaceRoot: root });
    assert.equal(scan.report.findings.filter(f => f.ruleId === "CD006").length, 1, dir);
    assert.equal(npmCacheTargets(scan.workflows[0]!, root)[0]?.lockfile, "app/package-lock.json");
  }
  const { store, now, plan } = planned(root);
  const options = { store, now, planId: plan.planId, subjectId: "tester", allowedRules: ["CD006"] as const };
  approvePlan({ ...options, channel: "human-cli", confirmation: approvalConfirmation(plan) });
  assert.equal((await applyPlan(options)).state, "applied");
  const result = readFileSync(join(root, PATH), "utf8");
  assert.ok(result.includes("cache-dependency-path: app/package-lock.json"));
  assert.ok(result.includes("working-directory: ./app/./"));
});

for (const withInputs of [true, false]) {
  test("CD006 quotes a leading @ in the lockfile path " + (withInputs ? "with existing inputs" : "when adding with"), async (t) => {
    const setup = withInputs ? SOURCE : SOURCE.replace("        with:\n          node-version: '22' # keep this comment\n", "");
    const source = setup.replace("- run: npm ci", "- run: npm ci\n        working-directory: ./@scope/app");
    const root = fixture(t, source);
    mkdirSync(join(root, "@scope/app"), { recursive: true });
    writeFileSync(join(root, "@scope/app/package.json"), "{}");
    writeFileSync(join(root, "@scope/app/package-lock.json"), '{"lockfileVersion":3}');
    execFileSync("git", ["add", "--", "@scope/app"], { cwd: root, windowsHide: true });
    const { store, now, plan } = planned(root);
    const options = { store, now, planId: plan.planId, subjectId: "tester", allowedRules: ["CD006"] as const };
    approvePlan({ ...options, channel: "human-cli", confirmation: approvalConfirmation(plan) });
    const applied = await applyPlan(options);
    assert.equal(applied.state, "applied", JSON.stringify(applied));
    const workflow = parseWorkflow(PATH, readFileSync(join(root, PATH), "utf8"));
    assert.equal(workflow.parseError, null);
    const inputs = workflow.jobs[0]!.steps[1]!.withEntries;
    assert.equal(inputs.find(entry => entry.key === "cache-dependency-path")?.literal, "@scope/app/package-lock.json");
    assert.equal((await revertChange({ store, changeId: applied.change!.changeId, now })).state, "REVERTED");
    assert.equal(readFileSync(join(root, PATH), "utf8"), source);
  });
}

for (const [layout, source] of [
  ["separate install marker", BUN_SOURCE.replace("- run: bun", "- # install\n        run: bun")],
  ["wide setup indentation", BUN_SOURCE.replace("- uses: oven", "-   uses: oven")
    .replace("        with:", "          with:").replace("          bun-version:", "            bun-version:")],
] as const) {
  test("Bun cache insertion preserves the step sequence with " + layout, async (t) => {
    const root = bunFixture(t, source);
    const { store, now, plan } = planned(root);
    const options = { store, now, planId: plan.planId, subjectId: "tester" };
    approvePlan({ ...options, channel: "human-cli", confirmation: approvalConfirmation(plan) });
    const applied = await applyPlan(options);
    assert.equal(applied.state, "applied", JSON.stringify(applied));
    const text = readFileSync(join(root, PATH), "utf8");
    const workflow = parseWorkflow(PATH, text);
    assert.equal(workflow.parseError, null);
    assert.deepEqual(workflow.jobs[0]!.steps.map(step => step.uses ?? step.run), [
      "actions/checkout@v4", "oven-sh/setup-bun@v2", "actions/cache@v4", "bun install --frozen-lockfile", "npm test",
    ]);
    assert.equal((await revertChange({ store, changeId: applied.change!.changeId, now })).state, "REVERTED");
    assert.equal(readFileSync(join(root, PATH), "utf8"), source);
  });
}
