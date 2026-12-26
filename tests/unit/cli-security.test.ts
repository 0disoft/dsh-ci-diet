import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../helpers/cli.ts";

test("replacing a report leaves existing sibling files alone", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "ci-diet-cli-security-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const output = join(workspace, "report.json");
  const sibling = output + ".tmp-" + process.pid;
  writeFileSync(output, "previous report");
  writeFileSync(sibling, "unrelated data");

  const result = await runCli(["scan", "--cwd", workspace, "--state-dir", join(workspace, "state"), "--out", output]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(typeof JSON.parse(readFileSync(output, "utf8")).reportId, "string");
  assert.equal(readFileSync(sibling, "utf8"), "unrelated data");
  assert.deepEqual(readdirSync(workspace).sort(), ["report.json", "report.json.tmp-" + process.pid, "state"]);
});

test("scan replacement keeps private POSIX reports private under a permissive umask", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "ci-diet-cli-mode-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const output = join(workspace, "report.json");
  writeFileSync(output, "previous report", { mode: 0o600 });
  const original = process.umask(0o022);
  try {
    const result = await runCli(["scan", "--cwd", workspace, "--state-dir", join(workspace, "state"), "--out", output]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(typeof JSON.parse(readFileSync(output, "utf8")).reportId, "string");
    if (process.platform !== "win32") assert.equal(statSync(output).mode & 0o777, 0o600);
  } finally {
    process.umask(original);
  }
});

test("invalid JSON configuration is diagnosed without printing file contents", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "ci-diet-cli-security-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const path = join(workspace, "config.json");
  const privateText = "example-private-configuration";
  writeFileSync(path, privateText);

  const result = await runCli(["scan", "--cwd", workspace, "--config", path]);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /CONFIG_INVALID/);
  assert.ok(result.stderr.includes(path));
  assert.match(result.stderr, /invalid JSON/);
  assert.ok(!result.stderr.includes(privateText));
});
