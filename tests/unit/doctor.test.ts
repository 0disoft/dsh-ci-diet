import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCli } from "../../src/cli/index.ts";

async function doctor(root: string, ...flags: string[]) {
  let output = "";
  const code = await executeCli(["doctor", "--json", "--state-dir", "state", ...flags], {
    cwd: root, env: { ...process.env, PATH: root }, stdout: { write: text => { output += text; } },
  });
  assert.ok(!output.includes("SECRET_MARKER"));
  const result = JSON.parse(output);
  return { code, complete: result.complete, checks: Object.fromEntries(result.checks.map((c: { name: string }) => [c.name, c])) };
}

test("doctor reports an empty setup without creating state, strict mode reports incomplete", async t => {
  const root = mkdtempSync(join(tmpdir(), "doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await doctor(root);
  assert.equal(result.code, 0);
  assert.equal(result.complete, false);
  assert.equal(result.checks.reports.next, "ci-diet scan");
  assert.equal(result.checks.gh.status, "attention");
  assert.equal(result.checks.auth.status, "unchecked");
  assert.equal(result.checks.dsh.status, "unchecked");
  assert.equal((await doctor(root, "--require-complete")).code, 3);
  assert.equal(existsSync(join(root, "state")), false);
  writeFileSync(join(root, "state"), "file");
  assert.equal((await doctor(root)).checks.state.status, "attention");
});

test("doctor checks authentication only with consent and respects DSH prerelease boundaries", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = (name: string, body: string) => writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  tool("gh", 'if [ "$1" = --version ]; then echo "gh version 2.70.0"; exit 0; fi\necho SECRET_MARKER; echo SECRET_MARKER >&2; echo called > auth-called');
  tool("dsh", "echo 0.3.0-alpha.1");
  const offline = await doctor(root);
  assert.equal(offline.checks.dsh.status, "ok");
  assert.equal(offline.checks.gh.status, "ok");
  assert.equal(existsSync(join(root, "auth-called")), false);
  assert.equal((await doctor(root, "--network")).checks.auth.status, "ok");
  assert.ok(existsSync(join(root, "auth-called")));
  tool("gh", 'if [ "$1" = --version ]; then echo "gh version 2.70.0"; exit 0; fi\necho SECRET_MARKER >&2; exit 1');
  tool("dsh", "echo 0.3.0-rc.2");
  assert.equal((await doctor(root)).checks.dsh.status, "ok");
  tool("dsh", "echo 0.2.1-rc.1");
  const bad = await doctor(root, "--network");
  assert.equal(bad.checks.auth.status, "attention");
  assert.equal(bad.checks.dsh.status, "attention");
});
