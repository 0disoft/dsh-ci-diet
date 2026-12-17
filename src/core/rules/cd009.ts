import { supplemental } from "./catalog.ts";
import { MIN_TIMINGS, medianInterval } from "../analysis/measurement-confidence.ts";
import { jobKeyOf } from "../workflow/edit-path.ts";
import type { ChangeEffect } from "../analysis/change-effect.ts";
import type { PatchStore } from "../patch/store.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { findingIdFromFingerprint } from "../analysis/fingerprint.ts";
import { isAnalyzable, type WorkflowDefinition } from "../workflow/model.ts";

export const cd009 = supplemental.CD009;

// A cache interval is not a runner-time confidence interval. Only flag
// repeated observations; never project invoice savings or remove a cache.
export function cacheVerdict(verified: boolean, before: number | null, after: number | null,
  samples: number, warm: number, cold: number, cache: number | null, install: number | null,
  interval?: { lower: number; upper: number } | null, policy = { seconds: 1, relative: 0.05 }) {
  const delta = before === null || after === null ? null : before - after;
  if (!verified || samples < MIN_TIMINGS || delta === null) return { reason: "MEASURE_MORE", reductionSeconds: null };
  const floor = Math.max(policy.seconds, (before ?? 0) * policy.relative);
  // Both subtraction and percentage scaling can round an exact threshold crossing down.
  const roundingError = 4 * Number.EPSILON * Math.max(before ?? 0, after ?? 0, floor);
  const reason = floor - Math.abs(delta) > roundingError ? "NEGLIGIBLE"
    : interval === null || (interval && interval.lower <= 0 && interval.upper >= 0) ? "INCONCLUSIVE"
    : delta < 0 ? "OBSERVED_REGRESSION"
    : warm + cold >= MIN_TIMINGS && warm / (warm + cold) < 0.2 ? "LOW_REUSE"
    : cache !== null && install !== null && cache > install && cache >= 2 ? "CACHE_OVERHEAD" : "OBSERVED_GAIN";
  return { reason, reductionSeconds: delta };
}

export function cacheReview(effect: ChangeEffect, policy = { seconds:1, relative:0.05 }) {
  return effect.cache.map(row => {
    const { before, after } = row;
    const totals = (phase: typeof effect.before) => phase.runs.flatMap(run =>
      !phase.timingRunIds.includes(run.id) ? [] : (run.observation?.jobs ?? []).flatMap(job => {
        const c = job.cacheTiming;
        return job.workflowIdentity === row.jobIdentity && c?.manager === row.manager && c.directory === row.directory
          ? [c.setupSeconds + c.installSeconds + c.cacheSeconds] : [];
      }));
    const interval = medianInterval(totals(effect.before), totals(effect.after));
    const verdict = cacheVerdict(effect.comparisonStatus === "verified-transition" && !effect.confidence.reason
      && effect.confidence.environmentMatchRate === 1, before.medianTotalSeconds, after.medianTotalSeconds,
      Math.min(before.samples, after.samples), after.warm.samples, after.cold.samples, after.medianCacheSeconds, after.medianInstallSeconds, interval,policy);
    return { ...verdict, interval: verdict.reductionSeconds === null ? null : interval, job: row.jobName, identity: row.jobIdentity, manager: row.manager, directory: row.directory,
      before, after, states: row.states };
  });
}

export function matchesCacheTarget(identity: string, keys: readonly string[]) {
  return keys.some(key => identity === key || (identity.startsWith(key + ":") &&
    /^sha256:[a-f0-9]{64}$/.test(identity.slice(key.length + 1))));
}

export function cacheCandidates(store: PatchStore, bindingId: string, policy = { seconds:1, relative:0.05 }) {
  const rows = store.changesForBinding(bindingId).flatMap(change => {
    if (change.state !== "APPLIED") return [];
    const measurement = store.readMeasurement(change.changeId, change);
    if (!measurement) return [];
    const plan = store.readPlan(change.planId)?.plan;
    if (!plan || plan.payload.bindingId !== bindingId || plan.planDigest !== change.planDigest || !plan.payload.ruleIds.includes("CD006")) return [];
    const keys = plan.payload.edits.filter(e => e.ruleId === "CD006").map(jobKeyOf).filter((key): key is string => !!key);
    return cacheReview(measurement.effect,policy).filter(row => matchesCacheTarget(row.identity, keys)).map(row => {
      const fingerprint = digestOf([cd009,JSON.stringify(policy), change.changeId, row.identity, row.directory, row.manager, row.reason]);
      return { ...row, ruleId: cd009.id, ruleVersion: cd009.version, changeId: change.changeId, provenance: change.provenance,
        workflowPath: change.workflowPath, workflowHash: change.after.hash, fingerprint,
        findingId: findingIdFromFingerprint(fingerprint), reviewable: !["MEASURE_MORE", "OBSERVED_GAIN", "NEGLIGIBLE", "INCONCLUSIVE"].includes(row.reason) };
    });
  });
  return { reportId: "cache_" + digestOf(JSON.stringify(rows)).slice(7,31), rows };
}

export function pipHints(workflow: WorkflowDefinition) {
  if (!isAnalyzable(workflow)) return [];
  return workflow.jobs.flatMap(job => {
    const setups = job.steps.filter(step => /^actions\/setup-python@[^\s]+$/i.test(step.uses ?? ""));
    const setup = setups[0];
    if (setups.length !== 1 || !setup || setup.condition || setup.withEntries.some(e => e.key === "cache")
      || job.steps.some(step => /^actions\/cache(?:\/|@)/i.test(step.uses ?? ""))) return [];
    return job.steps.some(step => step.index > setup.index && !step.condition
      && /^(?:python -m )?pip install -r requirements\.txt$/.test(step.run?.trim() ?? ""))
      ? [{ workflowPath: workflow.path, job: job.key, manager: "pip", reason: "REVIEW_DOWNLOAD_CACHE" }] : [];
  });
}
