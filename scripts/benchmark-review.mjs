import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PatchStore } from "../src/core/patch/store.ts";
import { createLocalBinding } from "../src/core/scan/binding.ts";
import { defaultPluginSettings, engineSettingsOf } from "../src/core/config/plugin-settings.ts";
import { ReviewService } from "../src/dsh/host/review.ts";

if (!process.argv[2]) throw new Error("Pass a v0.20.0 checkout with dependencies installed");
const { ReviewService: Baseline } = await import(pathToFileURL(resolve(process.argv[2], "src/dsh/host/review.ts")).href);
const temp = mkdtempSync(join(tmpdir(), "ci-diet-review-bench-"));
try {
  const stateDir = join(temp, "state");
  const store = PatchStore.open(stateDir);
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
  const settings = () => ({ engine, localApplyEnabled: false });
  const hash = "sha256:" + "a".repeat(64);
  const workflowPath = ".github/workflows/ci.yml";
  const roots = [];
  for (let i = 0; i < 50; i++) {
    const root = join(temp, "repo-" + i);
    mkdirSync(root);
    roots.push(root);
    const { binding } = createLocalBinding(root, "2026-10-01T00:00:00Z", { repositoryFullName: "bench/repo-" + i });
    store.saveBinding(binding);
    for (let j = 0; j < 200; j++) {
      const id = String(i * 200 + j).padStart(16, "0");
      const file = { path: join(root, workflowPath), hash, bytes: 1 };
      const change = { schemaVersion: 2, provenance: "synthetic", changeId: "c_" + id, bindingId: binding.bindingId,
        planId: "p_" + id, planDigest: hash, workflowPath, state: "APPLIED", before: file, after: file,
        approvalChannel: "human-cli", approvalReference: "nonce-" + id, updatedAt: new Date(Date.UTC(2026, 9, 1, 0, j)).toISOString() };
      // Bulk seed legacy journals. Publish the last record via the real writer to build the catalog.
      if (i === 49 && j === 199) store.saveChange(change);
      else writeFileSync(join(stateDir, "changes", change.changeId + ".json"), JSON.stringify(change));
    }
  }
  const run = async (Service, compact, index) => {
    const service = new Service(() => roots[index], settings);
    const start = performance.now();
    const view = await service.execute({ sessionId: "bench", action: "load", ...(compact ? { compact } : {}) },
      "browser", new AbortController().signal);
    const elapsed = performance.now() - start;
    assert.equal(view.changes.length, compact ? 10 : 200);
    if (compact) assert.equal(view.pages.changeCount, 200);
    return elapsed;
  };
  await run(Baseline, false, 0);
  await run(ReviewService, true, 0);
  const before = [], after = [];
  for (let i = 0; i < roots.length; i++) {
    if (i % 2 === 0) before.push(await run(Baseline, false, i));
    after.push(await run(ReviewService, true, i));
    if (i % 2 !== 0) before.push(await run(Baseline, false, i));
  }
  const p95 = times => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
  const baselineMs = p95(before), compactMs = p95(after);
  console.log({ workspaces: roots.length, changes: 10000, baselineMs, compactMs, reductionPercent: 100 * (1 - compactMs / baselineMs) });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
