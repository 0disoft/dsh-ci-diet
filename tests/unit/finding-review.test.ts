import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { measureChangeEffect } from "../../src/core/analysis/change-effect.ts";
import { executeCli } from "../../src/cli/index.ts";
import type { AnalysisReport } from "../../src/core/contracts/schema.ts";
import { PatchStore } from "../../src/core/patch/store.ts";
import { engineSettingsOf, defaultPluginSettings } from "../../src/core/config/plugin-settings.ts";
import { ReviewService } from "../../src/dsh/host/review.ts";

const NOW = "2026-12-10T00:00:00.000Z";
const WORKFLOW = ".github/workflows/ci.yml";
const SOURCE = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n      - run: npm ci\n";
type ReviewView = Extract<Awaited<ReturnType<ReviewService["execute"]>>, { changes: unknown[] }>;

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "ci-diet-finding-review-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const state = join(temp, "state");

  function workspace(name: string) {
    const root = join(realpathSync(temp), name);
    const file = join(root, WORKFLOW);
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(file, SOURCE);
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "--quiet");
    git("add", "package.json", "package-lock.json");
    async function cli(args: string[], at = NOW) {
      let stdout = "", stderr = "";
      const code = await executeCli([...args, "--cwd", root, "--state-dir", state], {
        cwd: root, stdout: { write: (text) => { stdout += text; } }, stderr: { write: (text) => { stderr += text; } },
        clock: { now: () => new Date(at) },
      });
      return { code, stdout, stderr };
    }
    async function scan(at = NOW): Promise<AnalysisReport> {
      const result = await cli(["scan", "--rules", "CD006", "--json"], at);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout) as AnalysisReport;
    }
    return { root, file, cli, scan };
  }

  return { state, workspace };
}

test("CLI review scopes decisions by binding and reopens candidates on expiry, source changes and a valid verdict", async (t) => {
  const f = setup(t);
  const first = f.workspace("first"), second = f.workspace("second");
  const a = await first.scan(), b = await second.scan();
  const finding = a.findings[0]!;
  assert.equal(finding.ruleId, "CD006");
  assert.equal(finding.fingerprint, b.findings[0]?.fingerprint);
  const record = ["review", "record", "--report", a.reportId, "--finding", finding.findingId];
  const defer = [...record, "--verdict", "deferred", "--reason", "Wait for the dependency upgrade", "--suppress-days", "1"];
  const saved = await first.cli([...defer, "--json"]);
  assert.equal(saved.code, 0, saved.stderr);
  const review = JSON.parse(saved.stdout);
  assert.equal(review.evaluation.source, "human-cli");
  assert.equal(review.suppression.expiresAt, "2026-12-11T00:00:00.000Z");

  const list = ["review", "list", "--json"];
  const rows = async (workspace: ReturnType<typeof f.workspace>, extra: string[] = [], at?: string) => {
    const result = await workspace.cli([...list, ...extra], at);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).reports[0];
  };
  assert.equal((await rows(first)).hidden, 1);
  assert.deepEqual((await rows(first)).findings, []);
  assert.equal((await rows(first, ["--show-hidden"])).findings[0].suppression, "active");
  assert.equal((await rows(second)).findings[0].record, null);
  assert.match((await second.cli(defer)).stderr, /REPORT_CHANGED/);
  assert.equal((await rows(first, [], "2026-12-11T00:00:00.000Z")).findings[0].suppression, "expired");
  writeFileSync(first.file, SOURCE + "# changed\n");
  assert.equal((await rows(first)).findings[0].suppression, "source-changed");
  assert.match((await first.cli(defer)).stderr, /FINDING_SOURCE_CHANGED/);
  const changed = await first.scan("2026-12-10T01:00:00.000Z");
  assert.notEqual(changed.findings[0]?.fingerprint, finding.fingerprint);
  assert.equal((await rows(first)).findings[0].record, null);
  writeFileSync(first.file, SOURCE);
  const restored = await first.scan("2026-12-10T02:00:00.000Z");
  assert.equal((await rows(first)).hidden, 1);
  const valid = await first.cli(["review", "record", "--report", restored.reportId, "--finding", finding.findingId,
    "--verdict", "valid", "--reason", "Dependency upgrade merged"], "2026-12-10T02:01:00.000Z");
  assert.equal(valid.code, 0, valid.stderr);
  assert.equal((await rows(first)).findings[0].record.evaluation.verdict, "valid");
  const history = await first.cli(["review", "history", "--json"]);
  assert.deepEqual(JSON.parse(history.stdout).records.map((row: typeof review) => row.evaluation.verdict), ["deferred", "valid"]);
});

test("DSH decisions share CLI history and cannot approve a linked patch", async (t) => {
  const f = setup(t), first = f.workspace("repo");
  const report = await first.scan(new Date().toISOString());
  const finding = report.findings[0]!;
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir: f.state });
  let localApplyEnabled = false;
  const host = new ReviewService(() => first.root, () => ({ engine, localApplyEnabled }));
  const call = (action: string, params = {}) => host.execute({ action, sessionId: "session", ...params }, "browser", new AbortController().signal);
  const args = { id: finding.findingId, reportId: report.reportId };
  const result = await call("evaluate", { ...args, verdict: "false_positive", reason: "Local test of a decision", suppressDays: 2 });
  assert.equal((result as { state: string }).state, "recorded");
  const summary = await call("load", { compact: true });
  assert.ok("pages" in summary && summary.pages);
  assert.equal(summary.pages.historyCount, 1);
  assert.deepEqual(summary.reviewHistory, []);
  const details = await call("load", { compact: true, section: "history" });
  assert.ok("reviewHistory" in details);
  assert.equal(details.reviewHistory[0]?.evaluation.reason, "Local test of a decision");
  const record = JSON.parse((await first.cli(["review", "history", "--json"])).stdout).records[0];
  assert.equal(record.evaluation.source, "human-ui");
  assert.equal(record.evaluation.verdict, "false_positive");
  await assert.rejects(call("evaluate", { ...args, reportId: "stale", verdict: "valid", reason: "reason" }), /REPORT_CHANGED/);
  await assert.rejects(call("evaluate", { ...args, bindingId: "other", verdict: "valid", reason: "reason" }), /INVALID_REQUEST/);

  const plan = await call("prepare", args) as { planId: string };
  assert.ok(plan.planId);
  const store = new PatchStore(f.state);
  const stored = store.readPlan(plan.planId)!;
  assert.equal(stored.meta.finding?.fingerprint, finding.fingerprint);
  assert.equal(store.readNonce(plan.planId), null);
  await assert.rejects(call("apply", { id: plan.planId }), /LOCAL_APPLY_DISABLED/);
  localApplyEnabled = true;
  const attempted = await call("apply", { id: plan.planId }) as { state: string };
  assert.equal(attempted.state, "not_applied");
  assert.equal(readFileSync(first.file, "utf8"), SOURCE);
  await call("approve", { id: plan.planId, confirmation: stored.plan.planDigest.slice(-12) });
  const applied = await call("apply", { id: plan.planId }) as { change: { changeId: string } };
  let view = await call("load") as ReviewView;
  assert.deepEqual(view.report?.findings[0]?.lifecycle?.planIds, [plan.planId]);
  assert.equal(view.report?.findings[0]?.suppression, "source-changed");
  assert.equal(view.reviewHistory[0]?.lifecycle?.changes[0]?.changeId, applied.change.changeId);
  assert.equal(view.reviewHistory[0]?.lifecycle?.changes[0]?.measuredAt, null);

  const change = store.readChange(applied.change.changeId)!;
  const now = new Date();
  const sample = (id: number, before: boolean) => {
    const completed = before ? "2026-12-10T00:01:00Z" : "2026-12-10T00:00:45Z";
    return { id, attempt: 1, conclusion: "success", workflowHash: before ? change.before.hash : change.after.hash,
      observation: { id, attempt: 1, repository: "owner/repo", workflow: change.workflowPath, branch: "main", event: "push", sha: String(id),
        jobs: [{ name: "test", labels: ["ubuntu-latest"], seconds: before ? 60 : 45,
          startedAt: NOW, completedAt: completed, steps: [] }] } };
  };
  store.saveMeasurement(measureChangeEffect(change, [sample(1, true)], [sample(2, false)]), now);
  view = await call("load") as ReviewView;
  assert.equal(view.reviewHistory[0]?.lifecycle?.changes[0]?.measuredAt, now.toISOString());
  const pruningTime = new Date(now.getTime() + 8 * 86_400_000);
  store.prune(pruningTime, { reportDays: 90, planDays: 7, cacheDays: 30 });
  view = await call("load") as ReviewView;
  assert.equal(view.plans.length, 0);
  assert.equal(view.reviewHistory[0]?.lifecycle?.changes[0]?.changeId, applied.change.changeId);
  assert.equal(view.reviewHistory[0]?.lifecycle?.changes[0]?.measuredAt, now.toISOString());
});

test("guided analysis and goal review share offline dashboard and quality evidence", async t => {
  const first = setup(t).workspace("dashboard");
  const scan = await first.cli(["analyze"]);
  assert.equal(scan.code, 0, scan.stderr);
  assert.match(scan.stdout, /ci-diet review list/);
  const report = await first.cli(["review", "dashboard", "--json"]);
  assert.equal(report.code, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).counts.candidates, 1);
  assert.equal((await first.cli(["review", "list", "--goal", "storage"])).code, 0);
  assert.equal((await first.cli(["review", "list", "--goal", "invalid"])).code, 1);
  assert.equal(JSON.parse((await first.cli(["review", "quality", "--json"])).stdout).observed[0].rule, "CD006@0.1.0");
  assert.equal((await first.cli(["review", "cache"])).code, 0);
});

test("next respects suppression and deferred decisions remain open", async t => {
  const first = setup(t).workspace("tasks");
  const report = await first.scan();
  assert.equal(JSON.parse((await first.cli(["next","--json","--limit","1"])).stdout).tasks.length,1);
  await first.cli(["review","record","--report",report.reportId,"--finding",report.findings[0]!.findingId,"--verdict","deferred","--reason","later","--suppress-days","2"]);
  const view = JSON.parse((await first.cli(["review","dashboard","--json"])).stdout);
  assert.equal(view.counts.reviewed,0);
  assert.equal(view.counts.deferred,1);
  assert.equal(view.tasks.length,0);
});

test("impact is offline, has explicit empty denominators and requires scoped forecasts", async t => {
  const first = setup(t).workspace("impact");
  await first.scan();
  const result = await first.cli(["impact","--period","quarterly","--json"]);
  assert.equal(result.code,0,result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.rates.measured,null);
  assert.equal(report.verifiedCausalSavings,false);
  assert.equal((await first.cli(["impact","--change","c_missing"])).code,1);
  assert.match((await first.cli(["impact","--format","html"])).stdout,/<!doctype html>/);
});
