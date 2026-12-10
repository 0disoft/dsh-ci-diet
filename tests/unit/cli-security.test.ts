import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
