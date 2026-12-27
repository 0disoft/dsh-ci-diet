import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { previewDeployment } from "../../src/shared/deployment.ts";
import { deploymentDirectories, inspectPreflight, registerPreflight } from "../../src/dsh/host/preflight.ts";

test("preflight recognizes literal deployment commands and resolves explicit directory changes", () => {
  const cwd = resolve("repo");
  for (const command of ["git push origin main", "npm publish", "pnpm publish", "bun publish", "wrangler deploy", "npx wrangler deploy", "npm run deploy", "git add x && git commit -m 'fix' && git push"]) assert.deepEqual(deploymentDirectories(command, cwd), [cwd], command);
  assert.deepEqual(deploymentDirectories("cd 'my repo' && git push", cwd), [join(cwd, "my repo")]);
  assert.deepEqual(deploymentDirectories("git -C 'other repo' push", cwd), [join(cwd, "other repo")]);
  assert.deepEqual(deploymentDirectories("# git push\ngit status", cwd), []);
  for (const command of ["echo 'git push'", "git commit -m 'npm publish'", "git push --dry-run", "git push --help", "git --git-dir x push", "bash -c 'git push'", "node deploy.js", "cat <<EOF\ngit push\nEOF", "echo $(git push)", "cd missing; git push", "git checkout other && git push", "npm run build && git push"]) assert.deepEqual(deploymentDirectories(command, cwd), [], command);
});

test("git -C uses the subcommand for preceding checks without changing the next command's directory", () => {
  const cwd = resolve("repo");
  const command = "git -C app status && git -C app push";
  assert.deepEqual(deploymentDirectories(command, cwd), [join(cwd, "app")]);
  assert.equal(previewDeployment(command), true);
  assert.deepEqual(deploymentDirectories("git -C app diff && git push", cwd), [cwd]);
  assert.deepEqual(deploymentDirectories("git -C app checkout other && git -C app push", cwd), []);
  assert.equal(previewDeployment("git -C app status && git -C app push --dry-run"), false);
});

test("empty quoted arguments retain their positions in deployment checks and previews", () => {
  const cwd = resolve("repo");
  for (const command of ["git -C '' push", 'git -C "" push origin main', "git pu''sh"]) {
    assert.deepEqual(deploymentDirectories(command, cwd), [cwd], command);
    assert.equal(previewDeployment(command), true, command);
  }
  for (const command of ["git '' push", 'npm "" publish', "cd '' && git push", "git -C '' push --dry-run"]) {
    assert.deepEqual(deploymentDirectories(command, cwd), [], command);
    assert.equal(previewDeployment(command), false, command);
  }
});

test("a trailing shell comment preserves the command boundary after cd", () => {
  const cwd = resolve("repo");
  for (const command of ["cd missing\ngit push", "cd missing # comment\ngit push", "cd app #\r\nnpm publish"]) {
    assert.deepEqual(deploymentDirectories(command, cwd), [], command);
    assert.equal(previewDeployment(command), false, command);
  }
  assert.deepEqual(deploymentDirectories("cd 'app #1' && git push # deploy", cwd), [join(cwd, "app #1")]);
  assert.deepEqual(deploymentDirectories("git status # check\ngit push", cwd), [cwd]);
});

function harness(root: string) {
  let enabled = true;
  let blocking = true;
  let stateless = true;
  let listener!: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>;
  let post!: (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>;
  const agent = { session: {} };
  const ctx = {
    on(event: string, fn: typeof listener | typeof post) {
      if (event === "tools/pre-execute") listener = fn as typeof listener;
      else post = fn as typeof post;
    },
    get: () => ({ get: () => root }),
    tools: { get: () => ({ parameters: { properties: stateless ? { workdir: {} } : {} } }) },
  };
  registerPreflight(ctx as never, () => ({ enabled, blocking, rules: ["CD001", "CD006"], maxWorkflowBytes: 524288 }), () => "Review CI opportunities.");
  const execution = (args: Record<string, unknown>, owner: object) => ({ name: "bash", arguments: args, agent: owner,
    token: {}, signal: new AbortController().signal } as ToolExecution);
  return { agent, setEnabled: (value: boolean) => { enabled = value; }, setStateless: (value: boolean) => { stateless = value; },
    setBlocking: (value: boolean) => { blocking = value; },
    invoke: (args: Record<string, unknown>, prior: PreToolDecision = { kind: "allow" }, owner: object = agent) => listener(execution(args, owner), async () => prior),
    async runAdvisory(args: Record<string, unknown>) {
      const exec = execution(args, agent);
      const pre = await listener(exec, async () => ({ kind: "allow" }));
      assert.equal(pre.kind, "allow");
      return post(exec, { isError: false, value: "original output", content: [] }, async () => ({ kind: "accept" }));
    } };
}

test("deployment reminder is read-only, once per session/source and preserves other decisions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true, stdio: "pipe", timeout: 5000 });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  const file = join(root, ".github/workflows/pr.yml");
  const source = "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
  writeFileSync(file, source);
  const host = harness(root);
  const args = { command: "git push origin main" };
  assert.deepEqual(await host.invoke(args, { kind: "deny", reason: "existing policy" }), { kind: "deny", reason: "existing policy" });
  assert.deepEqual(await host.invoke(args, { kind: "ask", reason: "existing approval" }), { kind: "ask", reason: "existing approval" });
  host.setStateless(false);
  assert.equal((await host.invoke(args)).kind, "allow");
  host.setStateless(true);
  host.setEnabled(false);
  assert.equal((await host.invoke(args)).kind, "allow");
  host.setEnabled(true);
  const first = await host.invoke(args);
  assert.equal(first.kind, "deny");
  if (first.kind === "deny") assert.match(first.reason, /CD001/);
  assert.equal(readFileSync(file, "utf8"), source);
  assert.equal((await host.invoke(args)).kind, "allow");
  assert.equal((await host.invoke(args, { kind: "allow" }, { session: {} })).kind, "deny");
  host.setBlocking(false);
  const advisory = await host.runAdvisory(args);
  assert.equal(advisory.kind, "accept");
  assert.equal(advisory.additionalContexts?.[0]?.source.kind, "ci-diet-preflight");
  assert.match(JSON.stringify(advisory.additionalContexts?.[0]?.content), /CD001/);
  assert.equal((await host.runAdvisory(args)).additionalContexts, undefined);
  host.setBlocking(true);
  writeFileSync(file, source + "# changed\n");
  assert.equal((await host.invoke(args)).kind, "deny");
  writeFileSync(file, source + "concurrency: test\n");
  assert.equal((await host.invoke(args)).kind, "allow");
  assert.equal((await host.invoke({ command: "git push", workdir: join(root, "missing") })).kind, "allow");
});


test("preflight detects modern nested pnpm installs and tracks the selected lockfile", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-preflight-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true, stdio: "pipe", timeout: 5000 });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "package.json"), '{}');
  writeFileSync(join(root, "app/package.json"), '{}');
  writeFileSync(join(root, "app/pnpm-lock.yaml"), 'lockfileVersion: 9\n');
  execFileSync("git", ["add", "--", "package.json", "app/package.json", "app/pnpm-lock.yaml"], { cwd: root, windowsHide: true, stdio: "pipe", timeout: 5000 });
  const source = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: pnpm/action-setup@v4\n      - uses: actions/setup-node@v7\n      - run: pnpm install --frozen-lockfile\n        working-directory: app\n";
  const path = join(root, ".github/workflows/ci.yml");
  writeFileSync(path, source);
  const settings = { enabled: true, rules: ["CD006"] as const, maxWorkflowBytes: 524288 };
  const first = inspectPreflight(root, settings);
  assert.equal(first.opportunities[0]!.rule, "CD006");
  writeFileSync(join(root, "app/pnpm-lock.yaml"), 'lockfileVersion: 9\n# changed\n');
  assert.notEqual(inspectPreflight(root, settings).fingerprint, first.fingerprint);
  writeFileSync(path, source.replace("setup-node@v7", "setup-node@v7\n        with:\n          package-manager-cache: false"));
  assert.equal(inspectPreflight(root, settings).opportunities.length, 0);
});

test("browser command preview matches the deployment hook without invoking a shell", () => {
  for (const command of ["git push", "git -C sub push", "cd app && yarn npm publish", "pnpm run deploy",
    "npm publish --dry-run", "git push -n", "wrangler deploy --help", "echo git push", "bash -c 'git push'",
    "git push | cat", "git push " + "a".repeat(16384), "git -C a push && git -C b push && git -C c push && git -C d push && git -C e push"]) {
    assert.equal(previewDeployment(command), deploymentDirectories(command, resolve("repo")).length > 0, command);
  }
});

test("deployment preflight preserves trailing whitespace in the Git root instead of scanning a sibling", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "ci-diet-preflight-path-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const sibling = join(parent, "repo");
  const root = sibling + "\u00a0";
  for (const path of [sibling, root]) {
    execFileSync("git", ["init", "--quiet", path], { windowsHide: true, timeout: 5000 });
  }
  const workflows = join(root, ".github", "workflows");
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(workflows, "pr.yml"),
    "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
  const host = harness(parent);
  const decision = await host.invoke({ command: "git push", workdir: workflows });
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /CD001/);
  assert.equal((await host.invoke({ command: "git push", workdir: sibling })).kind, "allow");
});

test("Bash keeps non-breaking spaces inside unquoted command and directory names", () => {
  const cwd = resolve("repo");
  const name = "release\u00a0";
  assert.deepEqual(deploymentDirectories("git -C " + name + " push", cwd), [join(cwd, name)]);
  assert.deepEqual(deploymentDirectories("cd build\u00a0dir && git\tpush", cwd), [join(cwd, "build\u00a0dir")]);
  assert.equal(previewDeployment("git\u00a0push"), false);
  assert.equal(previewDeployment("git\tpush"), true);
});

test("Git push flags honor combined dry runs, option values and the last dry-run setting", () => {
  const cwd = resolve("repo");
  for (const flags of ["-vn", "-nv", "-un", "-nvofoo", "--no-dry-run -qn", "-n --no-dry-run --dry-run"]) {
    const command = "git -C app push " + flags + " origin main";
    assert.deepEqual(deploymentDirectories(command, cwd), [], command);
    assert.equal(previewDeployment(command), false, command);
  }
  for (const flags of ["-uv", "-n --no-dry-run", "--dry-run --no-dry-run", "-on", "-vo -n", "--push-option --dry-run"]) {
    const command = "git -C app push " + flags + " origin main";
    assert.deepEqual(deploymentDirectories(command, cwd), [join(cwd, "app")], command);
    assert.equal(previewDeployment(command), true, command);
  }
  assert.deepEqual(deploymentDirectories("git -C app push -vn && git push", cwd), [cwd]);
});
