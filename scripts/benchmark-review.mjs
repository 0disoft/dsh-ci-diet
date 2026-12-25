import { reportIdFor } from "../src/core/analysis/report-id.ts";
import { defaultFilter, PAGE_SIZE } from "../src/shared/candidates.ts";
import { runStaticScan } from "../src/core/scan/scan.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { PatchStore } from "../src/core/patch/store.ts";
import { createLocalBinding } from "../src/core/scan/binding.ts";
import { defaultPluginSettings, engineSettingsOf } from "../src/core/config/plugin-settings.ts";
import { ReviewService } from "../src/dsh/host/review.ts";

if (process.argv.includes("--candidates")) {
  const baseline = process.argv[process.argv.indexOf("--candidates") + 1];
  const previous = baseline ? await import(pathToFileURL(resolve(baseline, "src/dsh/host/review.ts")).href) : null;
  for (const size of [100, 1000, 5000]) await benchmarkCandidates(size, previous?.ReviewService ?? ReviewService);
} else await benchmarkJournals();

async function benchmarkJournals() {
const reports = process.argv.includes("--reports");
const total = Number(process.argv[2] ?? 10000);
if (![100, 1000, 10000].includes(total)) throw new Error("Choose 100, 1000 or 10000");
const size = Math.min(200, total);
const count = total / size;

const temp = mkdtempSync(join(tmpdir(), "ci-diet-review-bench-"));
try {
  const stateDir = join(temp, "state");
  const store = PatchStore.open(stateDir);
  const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
  const settings = () => ({ engine, localApplyEnabled: false });
  const hash = "sha256:" + "a".repeat(64);
  const workflowPath = ".github/workflows/ci.yml";
  const roots = [];
  for (let i = 0; i < count; i++) {
    const root = join(temp, "repo-" + i);
    mkdirSync(root);
    roots.push(root);
    if (reports) {
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(join(root, workflowPath), "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        n: [1,2,3,4,5,6]\n");
    }
    const scan = reports ? runStaticScan({ workspaceRoot: root }) : null;
    const { binding } = scan ?? createLocalBinding(root, "2026-10-01T00:00:00Z", { repositoryFullName: "bench/repo-" + i });
    store.saveBinding(binding);
    if (scan) {
      store.saveReport(scan.report);
      const finding = scan.report.findings[0];
      store.reviews.record({ bindingId: binding.bindingId, reportId: scan.report.reportId, finding,
        provenance: scan.report.provenance, verdict: "valid", reason: "benchmark", source: "human-cli", now: new Date() });
    }
    for (let j = 0; j < size; j++) {
      const id = String(i * size + j).padStart(16, "0");
      const file = { path: join(root, workflowPath), hash, bytes: 1 };
      const change = { schemaVersion: 2, provenance: "synthetic", changeId: "c_" + id, bindingId: binding.bindingId,
        planId: "p_" + id, planDigest: hash, workflowPath, state: "APPLIED", before: file, after: file,
        approvalChannel: "human-cli", approvalReference: "nonce-" + id, updatedAt: new Date(Date.UTC(2026, 9, 1, 0, j)).toISOString() };
      // Bulk seed legacy journals. Publish the last record via the real writer to build the catalog.
      if (i === count - 1 && j === size - 1) store.saveChange(change);
      else writeFileSync(join(stateDir, "changes", change.changeId + ".json"), JSON.stringify(change));
    }
  }
  let reads = 0;
  const read = PatchStore.prototype.readChange;
  PatchStore.prototype.readChange = function (...args) { reads++; return read.apply(this, args); };
  const run = async (compact, index) => {
    reads = 0;
    const service = new ReviewService(() => roots[index % roots.length], settings);
    const start = performance.now();
    const view = await service.execute({ sessionId: "bench", action: "load", ...(compact ? { compact } : {}) },
      "browser", new AbortController().signal);
    const elapsed = performance.now() - start;
    if (reports) assert.ok(view.report?.findings.length);
    assert.equal(view.changes.length, compact ? 10 : size);
    if (compact) assert.equal(view.pages.changeCount, size);
    assert.equal(reads, compact ? 10 : size);
    return elapsed;
  };
  await run(false, 0);
  await run(true, 0);
  const before = [], after = [];
  for (let i = 0; i < Math.max(20, roots.length); i++) {
    if (i % 2 === 0) before.push(await run(false, i));
    after.push(await run(true, i));
    if (i % 2 !== 0) before.push(await run(false, i));
  }
  const p95 = times => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
  const baselineMs = p95(before), compactMs = p95(after);
  console.log({ reports, workspaces: roots.length, fullReads: size, compactReads: 10, changes: total, p50Full: before[Math.floor(before.length / 2)], p50Compact: after[Math.floor(after.length / 2)], baselineMs, compactMs, reductionPercent: 100 * (1 - compactMs / baselineMs) });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
}

async function benchmarkCandidates(size, PreviousService) {
  const temp = mkdtempSync(join(tmpdir(), "ci-diet-candidates-"));
  try {
    const root = join(temp, "repo");
    const stateDir = join(temp, "state");
    const store = PatchStore.open(stateDir);
    const engine = engineSettingsOf({ ...defaultPluginSettings(), stateDir });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/workflows/ci.yml"), "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        n: [1,2,3,4,5,6]\n");
    const { binding, report } = runStaticScan({ workspaceRoot: root });
    const { reportId: original, ...content } = report;
    assert.ok(original && report.findings[0]);
    content.findings = Array.from({ length: size }, (_, i) => {
      const id = i.toString(16).padStart(24, "0");
      return { ...report.findings[0], findingId: "f_" + id, fingerprint: "sha256:" + id.padEnd(64, "0") };
    });
    const id = reportIdFor(content);
    store.saveBinding(binding);
    store.saveReport({ ...content, reportId: id });
    const createService = (Service = ReviewService) => new Service(() => root, () => ({ engine, localApplyEnabled: false }));
    const load = (service, extra) => service.execute({ action: "load", compact: true, sessionId: "bench", ...extra },
      "browser", new AbortController().signal);
    const sample = async paged => {
      const start = performance.now();
      const view = await load(createService(paged ? ReviewService : PreviousService), paged ? { candidates: true } : {});
      const bytes = Buffer.byteLength(JSON.stringify(view));
      const ms = performance.now() - start;
      assert.equal(view.report.findings.length, paged ? PAGE_SIZE : size);
      return { ms, bytes, report: view.report };
    };
    const baseline = await sample(false);
    const initial = await sample(true);
    const before = [], after = [];
    for (let i = 0; i < 30; i++) {
      if (i % 2 === 0) before.push((await sample(false)).ms);
      after.push((await sample(true)).ms);
      if (i % 2 !== 0) before.push((await sample(false)).ms);
    }
    const service = createService();
    const ids = initial.report.findings.map(f => f.id);
    let cursor = initial.report.page.next;
    while (cursor) {
      const result = await load(service, { id, section: "candidates", candidates: defaultFilter, after: cursor });
      assert.equal(result.candidates.page.offset, ids.length);
      ids.push(...result.candidates.findings.map(f => f.id));
      cursor = result.candidates.page.next;
    }
    assert.deepEqual(ids, baseline.report.findings.map(f => f.id));
    const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
    console.log(JSON.stringify({ size, samples: before.length, verified: ids.length,
      fullBytes: baseline.bytes, pageBytes: initial.bytes, fullP95: p95(before), pageP95: p95(after) }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
