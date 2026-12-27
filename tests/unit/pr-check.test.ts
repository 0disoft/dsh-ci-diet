import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const POLICY = ".github/ci-diet-policy.json";
const BASELINE = ".github/ci-diet-baseline.json";
const UNCACHED = CACHED.replace("        with:\n          cache: npm\n", "");

async function check(root: string, base: string, head: string, ...args: string[]) {
  let stdout = "", stderr = "";
  const code = await executeCli(["pr-check", "--base", base, "--head", head, ...args], {
    cwd: root, stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } },
  });
  return { code, stdout, stderr };
}

test("only the committed base policy sets levels and expired exceptions cannot suppress a rule", async t => {
  const repo = fixture(t);
  const exception = { file: WORKFLOW, ruleId: "CD006", expires: "2026-12-10", reason: "migration" };
  const policy = { version: 1, rules: { CD004: "notice", CD006: "error", CD008: "off" }, exceptions: [exception] };
  repo.write(POLICY, JSON.stringify(policy));
  const base = repo.commit("require cache");
  repo.write(WORKFLOW, UNCACHED.replace("retention-days: 3", "retention-days: 45"));
  repo.write(POLICY, JSON.stringify({ version: 1, rules: { CD006: "off" } }));
  const head = repo.commit("downgrade policy in PR");
  repo.write(POLICY, "invalid working copy");
  const active = repo.compare(base, head);
  assert.deepEqual(active.introduced.map(row => row.severity), ["notice"]);
  assert.equal(active.tracking.exempted[0]?.exception?.reason, "migration");
  const expired = comparePrWorkflows({ workspaceRoot: repo.root, base, head, generatedAt: "2026-12-11T00:00:00Z" });
  assert.equal(expired.tracking.exempted.length, 0);
  assert.deepEqual(expired.policy.expired, [exception]);
  assert.equal(expired.introduced.find(row => row.ruleId === "CD006")?.severity, "error");

  repo.write(POLICY, JSON.stringify({ ...policy, exceptions: [] }));
  repo.git("rm", WORKFLOW);
  const strict = repo.commit("no exceptions");
  const result = await check(repo.root, strict, head, "--format", "github", "--rules", "CD004");
  assert.equal(result.code, 4, result.stderr);
  assert.match(result.stdout, /::error file=.*CI Diet CD006/);
  assert.match(result.stdout, /::notice file=.*CI Diet CD004/);
  assert.doesNotMatch(result.stdout, /CD008/);
  repo.write(POLICY, JSON.stringify({ version: 1, rules: { CD006: "warning", CD004: "off", CD008: "off" } }));
  const warn = repo.commit("warn only");
  assert.equal((await check(repo.root, warn, head, "--fail-on-new")).code, 0);
  for (const invalid of [{ ...policy, rules: { CD005: "error" } }, { ...policy, exceptions: [{ ...exception, reason: " " }] },
    { ...policy, exceptions: [{ ...exception, expires: "2026-02-31" }] }]) {
    repo.write(POLICY, JSON.stringify(invalid));
    assert.throws(() => repo.compare(repo.commit("invalid policy"), head), /INVALID_PR_POLICY/);
  }
});

test("reviewed baseline tracks retained, fixed, recurrent and version-invalidated debt", async t => {
  const repo = fixture(t);
  repo.write(WORKFLOW, UNCACHED);
  const start = repo.commit("debt");
  const exported = await check(repo.root, start, start, "--export-baseline", BASELINE);
  assert.equal(exported.code, 0, exported.stderr);
  const original = readFileSync(join(repo.root, BASELINE), "utf8");
  assert.notEqual((await check(repo.root, start, start, "--export-baseline", BASELINE)).code, 0);
  assert.equal(readFileSync(join(repo.root, BASELINE), "utf8"), original);
  const approved = repo.commit("approve baseline");
  repo.write(WORKFLOW, CACHED);
  const fixed = repo.commit("enable cache");
  const delta = repo.compare(approved, fixed);
  assert.equal(delta.tracking.maintained.length, 1);
  assert.deepEqual(delta.tracking.resolved.map(row => row.ruleId), ["CD006"]);
  repo.write(BASELINE, JSON.stringify(delta.baseline));
  const updated = repo.commit("preserve resolved key");
  repo.write(WORKFLOW, UNCACHED);
  repo.write(BASELINE, original);
  const regression = repo.commit("revert cache and edit baseline");
  const result = repo.compare(updated, regression);
  assert.equal(result.tracking.recurrentCount, 1);
  assert.equal(result.introduced[0]?.state, "recurrent");
  assert.equal((await check(repo.root, updated, regression, "--fail-on-new")).code, 4);
  const old = JSON.parse(original);
  old.entries[0].ruleVersion = "0.0.1";
  repo.write(BASELINE, JSON.stringify(old));
  const stale = repo.commit("older rule");
  const rechecked = repo.compare(stale, stale);
  assert.equal(rechecked.tracking.stale.length, 1);
  assert.equal(rechecked.introduced[0]?.key, old.entries[0].key);
  repo.write(WORKFLOW, "jobs: [");
  const bad = repo.commit("invalid workflow");
  const incomplete = repo.compare(approved, bad);
  assert.deepEqual(incomplete.tracking.resolved, []);
  assert.equal((await check(repo.root, approved, bad, "--export-baseline", "incomplete.json")).code, 3);
  assert.throws(() => readFileSync(join(repo.root, "incomplete.json")), /ENOENT/);
});

test("GitHub summaries render workflow path punctuation literally while JSON preserves the path", async t => {
  const repo = fixture(t);
  const base = repo.commit("dependencies");
  const file = ".github/workflows/[build]_ci.yml";
  repo.write(file, CACHED);
  const head = repo.commit("matrix workflow");
  const summary = join(repo.root, "summary.md");
  const json = join(repo.root, "report.json");
  const code = await executeCli(["pr-check", "--base", base, "--head", head, "--format", "github", "--json-out", json], {
    cwd: repo.root, stdout: { write() {} }, env: { GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(code, 0);
  const markdown = readFileSync(summary, "utf8");
  assert.ok(markdown.includes(".github/workflows/&#91;build&#93;&#95;ci.yml:"));
  assert.ok(!markdown.includes(file));
  assert.equal(JSON.parse(readFileSync(json, "utf8")).introduced[0].file, file);
});

test("a PR exception suppresses only its exact file and rule through the last UTC second", async t => {
  const repo = fixture(t);
  const other = ".github/workflows/ci-other.yml";
  const exception = { file: WORKFLOW, ruleId: "CD006", expires: "2026-12-10", reason: "migration" };
  repo.write(POLICY, JSON.stringify({ version: 1, rules: { CD004: "error", CD006: "error" }, exceptions: [exception] }));
  const base = repo.commit("scope cache exception");
  const small = UNCACHED.replace("[18, 19, 20, 21, 22, 24]", "[20]");
  repo.write(WORKFLOW, small);
  const exempt = repo.commit("exempt cache only");
  repo.write(other, small);
  const otherFile = repo.commit("also missing cache outside exception");
  repo.git("rm", other);
  repo.write(WORKFLOW, UNCACHED);
  const otherRule = repo.commit("also large matrix in exempt file");

  async function gate(head: string, code: number, at = "2026-12-10T23:59:59.999Z") {
    let stdout = "", stderr = "";
    const actual = await executeCli(["pr-check", "--base", base, "--head", head, "--json", "--fail-on-new"], {
      cwd: repo.root, clock: { now: () => new Date(at) },
      stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } },
    });
    assert.equal(actual, code, stderr);
    const report: ReturnType<typeof comparePrWorkflows> = JSON.parse(stdout);
    assert.equal(report.complete, true);
    return report;
  }
  for (const [head, code, blocked] of [
    [exempt, 0, []], [otherFile, 4, [[other, "CD006", "error"]]], [otherRule, 4, [[WORKFLOW, "CD004", "error"]]],
  ] as const) {
    const report = await gate(head, code);
    assert.deepEqual(report.tracking.exempted.map(row => [row.file, row.ruleId, row.exception]), [[WORKFLOW, "CD006", exception]]);
    assert.deepEqual(report.introduced.map(row => [row.file, row.ruleId, row.severity]), blocked);
  }
  const expired = await gate(exempt, 4, "2026-12-11T00:00:00.000Z");
  assert.deepEqual(expired.tracking.exempted, []);
  assert.deepEqual(expired.introduced.map(row => [row.file, row.ruleId, row.severity]), [[WORKFLOW, "CD006", "error"]]);
});

test("partial fixes preserve the approved peak and distinguish recurrent from excess uploads", async t => {
  const repo = fixture(t);
  function uploads(count: number) {
    const step = "      - uses: actions/upload-artifact@v4\n        with:\n          path: logs/\n          retention-days: 30\n";
    repo.write(WORKFLOW, "on: push\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n" + step.repeat(count));
    return repo.commit("record " + count + " uploads");
  }
  const start = uploads(2);
  const first = await check(repo.root, start, start, "--export-baseline", BASELINE);
  assert.equal(first.code, 0, first.stderr);
  const initial = repo.compare(start, start).baseline;
  assert.ok(initial);
  assert.equal(initial.entries.length, 1);
  const entry = initial.entries[0]!;
  assert.equal(entry.ruleId, "CD008");
  assert.equal(entry.count, 2);
  assert.equal(entry.peak, 2);
  const approved = repo.commit("approve two matching uploads");

  const reduced = uploads(1);
  const partial = repo.compare(approved, reduced);
  assert.deepEqual(partial.introduced, []);
  assert.equal(partial.unchangedCount, 1);
  assert.deepEqual(partial.tracking.resolved, [{ ...entry, count: 1 }]);
  assert.deepEqual(partial.baseline?.entries, [{ ...entry, count: 1 }]);
  assert.equal((await check(repo.root, approved, reduced, "--fail-on-new")).code, 0);
  repo.write(BASELINE, JSON.stringify(partial.baseline));
  const refreshed = repo.commit("approve one remaining upload");

  const increased = uploads(3);
  const report = repo.compare(refreshed, increased);
  assert.equal(report.complete, true);
  assert.deepEqual(report.tracking.maintained.map(row => row.key), [entry.key]);
  assert.deepEqual(report.tracking.resolved, []);
  assert.equal(report.tracking.recurrentCount, 1);
  assert.deepEqual(report.introduced.map(row => [row.key, row.state]), [[entry.key, "recurrent"], [entry.key, "new"]]);
  assert.deepEqual(report.baseline?.entries, [{ ...entry, count: 3, peak: 3 }]);
  assert.equal((await check(repo.root, refreshed, increased, "--fail-on-new")).code, 4);
});

test("GitHub step summaries never overwrite earlier text or mix with PR JSON outputs", async t => {
  const repo = fixture(t);
  const base = repo.commit("base");
  const summary = join(repo.root, "summary.md");
  const previous = "Earlier step output\n";
  const run = async (flag: string) => {
    writeFileSync(summary, previous);
    let stderr = "";
    const code = await executeCli(["pr-check", "--base", base, "--format", "github", flag, "./summary.md"], {
      cwd: repo.root, env: { GITHUB_STEP_SUMMARY: summary },
      stdout: { write() {} }, stderr: { write(value) { stderr += value; } },
    });
    return { code, stderr, text: readFileSync(summary, "utf8") };
  };
  for (const flag of ["--json-out", "--export-baseline"]) {
    const result = await run(flag);
    assert.equal(result.code, 1, flag);
    assert.match(result.stderr, /INCOMPATIBLE_PR_CHECK_OPTIONS/);
    assert.equal(result.text, previous);
  }
  const markdown = await run("--out");
  assert.equal(markdown.code, 0, markdown.stderr);
  assert.ok(markdown.text.startsWith(previous));
  assert.equal(markdown.text.match(/### CI Diet/g)?.length, 1);
});

test("PR outputs reject aliases of the same directory entry before writing any files", async t => {
  const repo = fixture(t);
  const base = repo.commit("base");
  const real = join(repo.root, "real"), alias = join(repo.root, "alias");
  mkdirSync(real);
  symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  const run = async (...args: string[]) => {
    let stderr = "";
    const code = await executeCli(["pr-check", "--base", base, "--format", "github", ...args], {
      cwd: repo.root, env: {}, stdout: { write() {} }, stderr: { write(value) { stderr += value; } },
    });
    return { code, stderr };
  };
  const baseline = join(real, "baseline.json");
  writeFileSync(baseline, "original");
  for (const flag of ["--out", "--json-out"]) {
    const result = await run(flag, baseline, "--export-baseline", join(alias, "baseline.json"));
    assert.equal(readFileSync(baseline, "utf8"), "original");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /INCOMPATIBLE_PR_CHECK_OPTIONS/);
  }
  const output = join(real, "new", "report");
  const conflict = await run("--out", output, "--json-out", join(alias, "new", "report"));
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /INCOMPATIBLE_PR_CHECK_OPTIONS/);
  assert.equal(existsSync(dirname(output)), false);

  const separate = await run("--out", output, "--json-out", join(alias, "new", "report.json"));
  assert.equal(separate.code, 0, separate.stderr);
  assert.match(readFileSync(output, "utf8"), /### CI Diet/);
  assert.equal(JSON.parse(readFileSync(output + ".json", "utf8")).complete, true);
});

test("PR checks resolve a dangling summary link before publishing JSON or a baseline", async t => {
  const repo = fixture(t);
  const base = repo.commit("base");
  const target = join(repo.root, "artifacts", "summary.md");
  const link = join(repo.root, "summary-link");
  const windows = process.platform === "win32";
  if (windows) {
    symlinkSync(dirname(target), link, "junction");
  } else {
    mkdirSync(dirname(target));
    symlinkSync("artifacts/summary.md", join(repo.root, "next-link"));
    symlinkSync("next-link", link);
  }
  const summary = windows ? join(link, "summary.md") : link;
  const run = async (flag: string, path: string) => {
    let stderr = "";
    const code = await executeCli(["pr-check", "--base", base, "--format", "github", flag, path], {
      cwd: repo.root, env: { GITHUB_STEP_SUMMARY: summary },
      stdout: { write() {} }, stderr: { write(value) { stderr += value; } },
    });
    return { code, stderr };
  };
  for (const flag of ["--json-out", "--export-baseline"]) {
    const result = await run(flag, target);
    assert.equal(result.code, 1, flag);
    assert.match(result.stderr, /INCOMPATIBLE_PR_CHECK_OPTIONS/);
    assert.equal(existsSync(target), false);
  }
  const separate = join(dirname(target), "report.json");
  assert.equal((await run("--json-out", separate)).code, 0);
  assert.equal(JSON.parse(readFileSync(separate, "utf8")).complete, true);
  assert.match(readFileSync(target, "utf8"), /### CI Diet/);
});
