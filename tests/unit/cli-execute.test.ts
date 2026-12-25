import { parseArgs } from "../../src/cli/options.ts";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { processContext, writeNewOutput } from "../../src/cli/context.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cancelAction, executeCli } from "../../src/cli/index.ts";
import { ENGINE_VERSION } from "../../src/core/version.ts";

function capture(): { write: (text: string) => void; text: () => string } {
  const chunks: string[] = [];
  return { write: (text: string) => { chunks.push(text); }, text: () => chunks.join("") };
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ci-diet-cli-context-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  return root;
}

test("a Ctrl-C forwards the abort before any deferred exit", () => {
  assert.equal(cancelAction(false, false), "stop-now");
  assert.equal(cancelAction(true, false), "abort-then-wait");
  assert.equal(cancelAction(true, true), "force-exit");
});

test("executeCli runs against injected streams instead of the process", async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await executeCli(["--version"], { stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stdout.text(), "ci-diet " + ENGINE_VERSION + "\n");
  assert.equal(stderr.text(), "");
});

test("executeCli resolves relative output paths against the injected cwd", async () => {
  const root = makeRoot();
  try {
    const stdout = capture();
    const code = await executeCli(["scan", "--json", "--out", "report.json"], {
      cwd: root,
      stdout,
      stderr: capture(),
    });
    assert.equal(code, 0);
    assert.ok(existsSync(join(root, "report.json")));
    assert.doesNotThrow(() => JSON.parse(stdout.text()) as unknown);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli resolves --out and --state-dir against --cwd", async () => {
  const root = makeRoot();
  const base = mkdtempSync(join(tmpdir(), "ci-diet-cli-base-"));
  try {
    const code = await executeCli(["scan", "--json", "--cwd", root, "--out", "report.json"], {
      cwd: base,
      stdout: capture(),
      stderr: capture(),
    });
    assert.equal(code, 0);
    assert.ok(existsSync(join(root, "report.json")));
    assert.equal(existsSync(join(base, "report.json")), false);
    const prune = await executeCli(["changes", "--cwd", root, "--state-dir", "state"], {
      cwd: base,
      stdout: capture(),
      stderr: capture(),
    });
    assert.equal(prune, 0);
    assert.ok(existsSync(join(root, "state")));
    assert.equal(existsSync(join(base, "state")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test("executeCli stamps reports with the injected clock", async () => {
  const root = makeRoot();
  try {
    const stdout = capture();
    const clock = { now: () => new Date("2026-01-02T03:04:05.000Z") };
    const code = await executeCli(["scan", "--json"], {
      cwd: root,
      clock,
      stdout,
      stderr: capture(),
    });
    assert.equal(code, 0);
    const report = JSON.parse(stdout.text()) as { generatedAt?: string };
    assert.equal(report.generatedAt, "2026-01-02T03:04:05.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli applies the storage cap from --config", async () => {
  const root = makeRoot();
  try {
    writeFileSync(join(root, ".github", "workflows", "valid.yml"), "on: push\njobs: {}\n", "utf8");
    writeFileSync(join(root, ".github", "workflows", "large.yml"), "#".repeat(300), "utf8");
    writeFileSync(join(root, "config.json"), JSON.stringify({ storage: { workflowMaxBytes: 256 } }), "utf8");
    const stdout = capture();
    const code = await executeCli(["scan", "--json", "--cwd", root, "--config", "config.json"], {
      cwd: tmpdir(),
      stdout,
      stderr: capture(),
    });
    assert.equal(code, 0);
    const report = JSON.parse(stdout.text()) as {
      coverage: { workflowDefinitions: { status: string; fetched: number; expected: number; missingScopes: { reason: string }[] } };
    };
    const coverage = report.coverage.workflowDefinitions;
    assert.equal(coverage.status, "partial");
    assert.equal(coverage.fetched, 1);
    assert.equal(coverage.expected, 2);
    assert.equal(coverage.missingScopes[0]?.reason, "WORKFLOW_TOO_LARGE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli rejects an invalid --config before running the command", async () => {
  const root = makeRoot();
  try {
    writeFileSync(join(root, "broken.json"), "{not json", "utf8");
    const stderr = capture();
    const code = await executeCli(["scan", "--config", "broken.json"], {
      cwd: root,
      stdout: capture(),
      stderr,
    });
    assert.equal(code, 2);
    assert.match(stderr.text(), /CONFIG_INVALID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli localizes through the injected environment", async () => {
  const root = makeRoot();
  try {
    const stdout = capture();
    const code = await executeCli(["scan"], {
      cwd: root,
      env: { LANG: "ko_KR.UTF-8" },
      stdout,
      stderr: capture(),
    });
    assert.equal(code, 0);
    assert.match(stdout.text(), /워크플로 파일을 찾지 못했습니다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli reports a pre-aborted mutating command as cancelled", async () => {
  const root = makeRoot();
  try {
    const stdout = capture();
    const stderr = capture();
    const controller = new AbortController();
    controller.abort();
    const code = await executeCli(["apply", "--plan", "p_missing"], {
      cwd: root,
      env: {},
      stdout,
      stderr,
      signal: controller.signal,
    });
    assert.equal(code, 130);
    assert.equal(stdout.text(), "");
    assert.match(stderr.text(), /Cancelled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeCli reports usage errors without touching the real streams", async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await executeCli(["unknown-command"], { stdout, stderr });
  assert.equal(code, 1);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /unknown-command/);
});

test("default scan storage honors the injected state environment", async () => {
  const root = makeRoot();
  try {
    const local = join(root, "local-state");
    const stderr = capture();
    const code = await executeCli(["scan", "--cwd", root, "--json"], {
      cwd: root, env: { LOCALAPPDATA: local }, stdout: capture(), stderr,
    });
    assert.equal(code, 0, stderr.text());
    assert.ok(existsSync(join(local, "CI-Diet", "profiles", "default", "reports")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a nested CLI invocation cannot redirect the outer scan's output", async () => {
  const root = makeRoot();
  const stdout = capture();
  const nested = capture();
  let version: Promise<number> | undefined;
  try {
    const code = await executeCli(["scan", "--json", "--state-dir", join(root, "state")], {
      cwd: root, stdout, stderr: capture(),
      clock: { now() {
        version = executeCli(["--version"], { stdout: nested, stderr: capture() });
        return new Date("2026-12-10T00:00:00.000Z");
      } },
    });
    assert.equal(code, 0);
    assert.equal(await version, 0);
    assert.equal(nested.text(), "ci-diet " + ENGINE_VERSION + "\n");
    assert.equal(JSON.parse(stdout.text()).generatedAt, "2026-12-10T00:00:00.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("create-only exports remove partial bytes on ENOSPC and permit a clean retry", t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "report.json");
  const save = () => writeNewOutput(processContext(), root, file, '{"complete":true}', 0o600);
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    write(args[0], "partial", args[2]);
    throw Object.assign(new Error("no space"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(save, { code: "ENOSPC" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(file), false);
  save();
  assert.throws(save, { code: "EEXIST" });
  assert.equal(fs.readFileSync(file, "utf8"), '{"complete":true}');
});

test("--format json selects raw report JSON on stdout for static and network scans", async t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const command of ["scan", "analyze"]) {
    const stdout = capture();
    const output = command + ".json";
    const code = await executeCli([command, "--format", "json", "--out", output, "--state-dir", "state"],
      { cwd: root, stdout, stderr: capture() });
    assert.equal(code, 0);
    assert.equal(stdout.text(), fs.readFileSync(join(root, output), "utf8"));
    assert.ok(JSON.parse(stdout.text()).reportId);
  }
  for (const command of ["sync", "analyze"]) {
    const options = parseArgs(processContext(), [command, "--network", "--format", "json"]);
    assert.equal(options.json, true);
    assert.equal(options.contract, null);
  }
});

test("offline analyze recommends a runnable local report and explains network opt-in", async t => {
  const cwd = makeRoot();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stdout = capture();
  const args = ["--state-dir", "state", "--lang", "en"];
  assert.equal(await executeCli(["analyze", ...args], { cwd, stdout, stderr: capture() }), 0);
  assert.match(stdout.text(), /→ ci-diet report --report static/);
  assert.doesNotMatch(stdout.text(), /→ .*--network/);
  assert.match(stdout.text(), /Pass --network/);
  assert.equal(await executeCli(["report", "--report", "static", ...args], { cwd, stdout: capture(), stderr: capture() }), 0);
});
