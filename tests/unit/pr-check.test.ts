import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { executeCli } from "../../src/cli/index.ts";
import { comparePrWorkflows } from "../../src/core/analysis/pr-check.ts";
import { findingTarget } from "../../src/core/patch/target.ts";
import { runStaticScan } from "../../src/core/scan/scan.ts";
import { ruleFindingTarget } from "../../src/core/rules/types.ts";

const WORKFLOW = ".github/workflows/ci,percent%.yml";
const GENERATED_AT = "2026-12-10T00:00:00Z";
const CACHED = [
  "name: CI é", "on: push", "jobs:", "  check:", "    runs-on: ubuntu-latest", "    steps:",
  "      - uses: actions/checkout@v4", "      - uses: actions/setup-node@v4", "        with:", "          cache: npm",
  "      - run: npm ci", "      - uses: actions/upload-artifact@v4", "        with:", "          name: logs", "          retention-days: 3",
  "  matrix:", "    runs-on: ubuntu-latest", "    strategy:", "      matrix:", "        node: [18, 19, 20, 21, 22, 24]",
  "    steps:", "      - run: npm test", "",
].join("\n");

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-pr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path: string, text: string | Buffer) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=.git/ci-diet-no-hooks", "commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  git("remote", "add", "origin", "https://github.com/owner/pr-fixture.git");
  write("package.json", "{}\n");
  write("package-lock.json", '{"lockfileVersion":3}\n');
  return { root, git, write, commit, compare: (base: string, head: string) =>
    comparePrWorkflows({ workspaceRoot: root, base, head, generatedAt: GENERATED_AT }) };
}

test("PR check uses committed workflow and dependency evidence and ignores comments or changed lock contents", async (t) => {
  const repo = fixture(t);
  repo.write(WORKFLOW, CACHED);
  const clean = repo.commit("cached");
  const uncached = CACHED.replace("        with:\n          cache: npm\n", "");
  repo.write(WORKFLOW, uncached);
  const regression = repo.commit("remove cache");
  repo.write(WORKFLOW, "# 한 줄\n" + uncached.replace("      - uses: actions/setup-node@v4", "      - run: node --version\n      - uses: actions/setup-node@v4"));
  repo.write("package-lock.json", '{"lockfileVersion":3,"packages":{}}\n');
  const edited = repo.commit("only comments, a version check and dependencies changed");
  repo.write("package-lock.json", "invalid worktree file");
  repo.write(WORKFLOW, CACHED);
  const status = repo.git("status", "--porcelain");
  const first = repo.compare(clean, regression);
  assert.equal(first.complete, true);
  assert.equal(first.unchangedCount, 1);
  assert.equal(first.introduced.length, 1);
  const candidate = first.introduced[0]!;
  assert.equal(candidate.ruleId, "CD006");
  assert.equal(candidate.file, WORKFLOW);
  assert.match(uncached.split("\n")[candidate.line - 1]!, /uses: actions\/setup-node/);
  const second = repo.compare(regression, edited);
  assert.equal(second.complete, true);
  assert.equal(second.unchangedCount, 2);
  assert.deepEqual(second.introduced, []);
  const fromClean = repo.compare(clean, edited);
  assert.equal(fromClean.introduced[0]?.key, candidate.key);
  assert.notEqual(fromClean.introduced[0]?.findingId, candidate.findingId);
  assert.equal(repo.git("status", "--porcelain"), status);

  let stdout = "", stderr = "";
  const summaryFile = join(repo.root, "job-summary.md");
  const json = join(repo.root, "pr-check.json");
  const cli = await executeCli(["pr-check", "--cwd", repo.root, "--base", clean, "--head", regression,
    "--format", "github", "--json-out", json, "--fail-on-new"], {
    cwd: repo.root, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
    env: { GITHUB_STEP_SUMMARY: summaryFile },
  });
  assert.equal(cli, 4, stderr);
  assert.match(stdout, /::warning file=\.github\/workflows\/ci%2Cpercent%25\.yml,line=8,title=CI Diet CD006::/);
  assert.match(readFileSync(summaryFile, "utf8"), /New \| \.github\/workflows\/ci,percent%\.yml:8 \| CD006/);
  const artifact = JSON.parse(readFileSync(json, "utf8"));
  assert.equal(artifact.complete, true);
  assert.deepEqual(artifact.introduced, first.introduced);
});

test("unreadable baselines and manifest evidence are reported without promoting uncertain candidates", (t) => {
  const repo = fixture(t);
  const uncached = CACHED.replace("        with:\n          cache: npm\n", "");
  repo.write(WORKFLOW, Buffer.from([0xff, 0xfe]));
  const unreadable = repo.commit("bad UTF-8");
  repo.write(WORKFLOW, uncached);
  repo.write("package-lock.json", '{"lockfileVersion":999}\n');
  const badLock = repo.commit("unsupported baseline lock");
  repo.write("package-lock.json", '{"lockfileVersion":3}\n');
  const head = repo.commit("valid lock");
  for (const base of [unreadable, "unavailable-pr-base"]) {
    const report = repo.compare(base, head);
    assert.equal(report.complete, false);
    assert.deepEqual(report.introduced, []);
    assert.deepEqual(report.unverified.map((candidate) => candidate.ruleId), ["CD004", "CD006"]);
    assert.equal(report.gaps[0]?.side, "base");
  }
  const report = repo.compare(badLock, head);
  assert.equal(report.unchangedCount, 1);
  assert.equal(report.unverified[0]?.ruleId, "CD006");
  assert.deepEqual(report.gaps, [{
    side: "base", workflowPath: WORKFLOW, resource: "package-lock.json", reason: "DEPENDENCY_UNSUPPORTED", rule: "CD006",
  }]);
  repo.write(WORKFLOW, uncached.replace("retention-days: 3", "retention-days: 30"));
  const retention = repo.commit("new artifact retention candidate");
  assert.deepEqual(repo.compare(head, retention).introduced.map((finding) => finding.ruleId), ["CD008"]);
});


function traceBlobReads(root: string, name: string, read: () => ReturnType<typeof comparePrWorkflows>) {
  const trace = join(root, ".git", name + ".jsonl");
  const prior = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  let report: ReturnType<typeof comparePrWorkflows>;
  try { report = read(); }
  finally {
    if (prior === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = prior;
  }
  const commands = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter(({ event, argv }) => event === "start" && Array.isArray(argv) && argv.includes("cat-file"))
    .map(({ argv }) => argv);
  return { report, commands };
}

test("twenty workflows at the same commit use one workflow batch and one dependency batch", (t) => {
  const repo = fixture(t);
  const uncached = CACHED.replace("        with:\n          cache: npm\n", "")
    .replace("      - run: npm ci", "      - run: npm ci\n        working-directory: packages/ui");
  const paths = Array.from({ length: 20 }, (_, i) => ".github/workflows/workflow-" + i + ".yml");
  paths.forEach((path, i) => repo.write(path, uncached.replace("name: CI é", "name: CI " + i % 10)));
  repo.write("packages/ui/package.json", '{"name":"ui"}');
  repo.write("packages/ui/package-lock.json", '{"lockfileVersion":3}');
  const base = repo.commit("20 workflow paths, 10 distinct workflow blobs");
  assert.equal(new Set(paths.map((path) => repo.git("rev-parse", base + ":" + path))).size, 10);
  const same = traceBlobReads(repo.root, "same-commit", () => repo.compare(base, "HEAD"));
  assert.equal(same.report.complete, true);
  assert.equal(same.report.base.commit, same.report.head.commit);
  assert.equal(same.report.unchangedCount, 40);
  assert.deepEqual(same.report.introduced, []);
  t.diagnostic("20 workflow files at the same commit: " + same.commands.length + " cat-file processes");
  assert.equal(same.commands.length, 2);
  assert.ok(same.commands.every((args) => args.includes("--batch")));

  repo.write(paths[0]!, "# new comment\n" + uncached);
  const head = repo.commit("one new workflow blob");
  const changed = traceBlobReads(repo.root, "one-blob", () => repo.compare(base, head));
  assert.equal(changed.report.complete, true);
  assert.equal(changed.report.unchangedCount, 40);
  assert.deepEqual(changed.report.introduced, []);
  assert.equal(changed.commands.length, 3, "the changed side reads only its new workflow blob and reuses the dependency batch");
});

test("live rule targets and persisted evidence resolve the same patch location and fingerprint", (t) => {
  const repo = fixture(t);
  const uncached = CACHED.replace("        with:\n          cache: npm\n", "");
  repo.write(WORKFLOW, uncached);
  repo.commit("cache candidate");
  const { report } = runStaticScan({ workspaceRoot: repo.root, generatedAt: GENERATED_AT, enabledRules: ["CD006"] });
  const finding = report.findings[0]!;
  const live = ruleFindingTarget(finding);
  assert.ok(live?.ruleId === "CD006");
  assert.equal(live.manager, "npm");
  assert.equal(live.lockfile, "package-lock.json");
  assert.match(Buffer.from(uncached).subarray(live.range.startByte, live.range.endByte).toString("utf8"), /actions\/setup-node/);
  const persisted = JSON.parse(JSON.stringify(finding)) as typeof finding;
  assert.equal(ruleFindingTarget(persisted), null);
  assert.deepEqual(findingTarget(finding), { jobKey: "check", stepIndex: 1 });
  assert.deepEqual(findingTarget(persisted), findingTarget(finding));
  assert.equal(persisted.fingerprint, finding.fingerprint);
});

test("a shallow PR checkout reports its missing base ref and exports JSON without passing", async (t) => {
  const repo = fixture(t);
  repo.write(WORKFLOW, CACHED);
  const base = repo.commit("base");
  repo.write(WORKFLOW, CACHED.replace("        with:\n          cache: npm\n", ""));
  const head = repo.commit("head");
  const shallow = mkdtempSync(join(tmpdir(), "ci-diet-shallow-"));
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--quiet", "--depth=1", pathToFileURL(repo.root).href, shallow]);
  const artifact = join(shallow, "pr-check.json");
  const summary = join(shallow, "summary.md");
  let stdout = "";
  const exit = await executeCli(["pr-check", "--base", base, "--head", head, "--format", "github", "--json-out", artifact], {
    cwd: shallow, stdout: { write: (line) => { stdout += line; } }, env: { GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(exit, 3, "a missing ref is incomplete even without --require-complete");
  assert.match(stdout, /::warning title=CI Diet missing base commit::/);
  assert.ok(stdout.includes(base));
  assert.match(readFileSync(summary, "utf8"), /fetch-depth: 0/);
  const report = JSON.parse(readFileSync(artifact, "utf8"));
  assert.equal(report.complete, false);
  assert.equal(report.base.commit, null);
  assert.equal(report.head.commit, head);
  assert.deepEqual(report.introduced, []);
  assert.equal(report.gaps[0]?.resource, base);
  assert.equal(report.gaps[0]?.reason, "GIT_REF_UNAVAILABLE");

  const template = parse(readFileSync(new URL("../../docs/guide/ci-diet-pr-check.yml", import.meta.url), "utf8"));
  assert.deepEqual(template.on, { pull_request: null });
  assert.deepEqual(template.permissions, { contents: "read" });
  const steps = template.jobs["ci-diet"].steps;
  assert.equal(steps[0].with.ref, "${{ github.event.pull_request.head.sha }}");
  assert.equal(steps[0].with["fetch-depth"], 0);
  assert.equal(steps[0].with["persist-credentials"], false);
  assert.match(steps[3].run, /--format github --json-out .* --require-complete/);
  assert.match(steps[4].uses, /^actions\/upload-artifact@/);
});
