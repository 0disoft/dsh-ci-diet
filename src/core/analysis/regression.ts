import { isBunCachePath } from "../workflow/edit-path.ts";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import type { AppliedChange, ByteEdit } from "../contracts/schema.ts";
import { allowedPaths } from "../patch/semantic.ts";
import { sourceHashOf } from "../patch/plan.ts";
import type { PatchStore } from "../patch/store.ts";
import { createLocalBinding } from "../scan/binding.ts";
import { StoreCorruptionError } from "../support/store-files.ts";
import { discoverWorkflows } from "../scan/discover.ts";
import { isAnalyzable } from "../workflow/model.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import { median } from "../savings/median.ts";
import type { ChangeEffect } from "./change-effect.ts";

type State = "maintained" | "modified" | "removed" | "unknown";
function at(value: unknown, ...keys: (string | number)[]): unknown {
  for (const key of keys) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

function editState(expected: unknown, actual: unknown, edit: ByteEdit): State {
  const paths = allowedPaths([edit]);
  if (!paths.length) return "unknown";
  const states = paths.map(path => {
    let left = expected, right = actual;
    if (typeof path[3] === "number") {
      const bun = isBunCachePath(edit);
      const steps = path.slice(0, 3);
      const index = path[3];
      left = at(expected, ...steps, index);
      const current = at(actual, ...steps);
      const uses = at(left, "uses");
      if (typeof uses !== "string") return "unknown";
      if (!Array.isArray(current)) return "removed";
      const id = at(left, "id");
      const matches = current.filter(step => id !== undefined ? at(step, "id") === id :
        String(at(step, "uses")).split("@")[0] === uses.split("@")[0]);
      if (!matches.length) return "removed";
      if (matches.length !== 1) return "unknown";
      right = matches[0];
      if (at(right, "uses") !== uses) return "modified";
      if (bun) {
        const cache = at(expected, ...steps, index + 1);
        const caches = current.filter(step => at(step, "with", "path") === at(cache, "with", "path"));
        if (!caches.length) return "removed";
        if (caches.length !== 1) return "unknown";
        return current.indexOf(caches[0]) === current.indexOf(right) + 1
          && isDeepStrictEqual(at(left, "if"), at(right, "if"))
          && isDeepStrictEqual(at(cache, "if"), at(caches[0], "if"))
          && isDeepStrictEqual(at(cache, "with"), at(caches[0], "with"))
          && at(cache, "uses") === at(caches[0], "uses") ? "maintained" : "modified";
      }
      left = at(left, ...path.slice(4));
      right = at(right, ...path.slice(4));
    } else {
      left = at(left, ...path);
      right = at(right, ...path);
    }
    return isDeepStrictEqual(left, right) ? "maintained" : right === undefined ? "removed" : "modified";
  });
  return combine(states);
}

function combine(states: State[]): State {
  return states.includes("removed") ? "removed" : states.includes("modified") ? "modified"
    : !states.length || states.includes("unknown") ? "unknown" : "maintained";
}

export function targetState(expected: string, current: string, edits: ByteEdit[]): State {
  try {
    if (!isAnalyzable(parseWorkflow("ci.yml", current))) return "unknown";
    const left: unknown = parse(expected, { maxAliasCount: 0 });
    const right: unknown = parse(current, { maxAliasCount: 0 });
    if (!at(right, "jobs")) return "unknown";
    return combine(edits.map(edit => editState(left, right, edit)));
  } catch { return "unknown"; }
}

export function timingDrift(effect: ChangeEffect) {
  if (effect.comparisonStatus !== "verified-transition" || effect.confidence.reason !== null) return null;
  const runs = effect.after.runs.filter(run => effect.after.timingRunIds.includes(run.id))
    .sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!));
  if (runs.length < 6) return null;
  const size = Math.floor(runs.length / 2);
  const early = runs.slice(0, size), late = runs.slice(-size);
  if (Date.parse(early.at(-1)!.createdAt!) >= Date.parse(late[0]!.createdAt!)) return null;
  const seconds = (group: typeof runs) => median(group.map(run =>
    run.observation!.jobs.reduce((sum, job) => sum + job.seconds, 0)))!;
  const before = effect.before.medianSuccessfulRunnerSeconds!;
  const initial = seconds(early), recent = seconds(late);
  // Job durations are millisecond-based. Even-sized medians can land on half milliseconds.
  const ticksPerSecond = 2000;
  const initialTicks = Math.round(initial * ticksPerSecond);
  const increaseTicks = Math.round(recent * ticksPerSecond) - initialTicks;
  return { before, initial, recent, earlyIds: early.map(run => run.id), recentIds: late.map(run => run.id),
    degraded: initialTicks < Math.round(before * ticksPerSecond)
      && increaseTicks >= 10 * ticksPerSecond && increaseTicks * 5 >= initialTicks };
}

export function auditChanges(store: PatchStore, bindingId: string, root: string, maxBytes: number, checkBinding = false,
  impactWindow?: { from: number; through: number }) {
  return Array.from(inspectChanges(store, bindingId, root, maxBytes, checkBinding, impactWindow), item => item.audit);
}

/** Stream the source and measurement alongside each audit without retaining all job data. */
export function* inspectChanges(store: PatchStore, bindingId: string, root: string, maxBytes: number, checkBinding = false,
  impactWindow?: { from: number; through: number }) {
  const changes = store.changesForBinding(bindingId).filter(change => change.state === "APPLIED");
  if (!changes.length) return;
  if (checkBinding && createLocalBinding(root, changes[0]!.updatedAt).binding.bindingId !== bindingId) {
    throw new Error("CHECKOUT_BINDING_CHANGED");
  }
  const selected = impactWindow === undefined ? changes : changes.filter(change => {
    const applied = Date.parse(change.updatedAt);
    return applied >= impactWindow.from && applied <= impactWindow.through;
  });
  if (!selected.length) return;
  const files = discoverWorkflows(root, { maxBytes });
  const hashes = new Map<string, string>();
  function inspect(change: AppliedChange): State {
    const file = files.workflows.find(row => row.path === change.workflowPath);
    if (!file) return files.skipped.some(row => row.path === change.workflowPath || row.path === ".github/workflows")
      ? "unknown" : "removed";
    if (!hashes.has(file.path)) hashes.set(file.path, sourceHashOf(file.text));
    if (hashes.get(file.path) === change.after.hash) return "maintained";
    let backup, plan;
    try {
      backup = store.readBackup(change.changeId);
      plan = store.readPlan(change.planId)?.plan;
    } catch (error) {
      if (error instanceof StoreCorruptionError || (error instanceof Error && "syscall" in error)) return "unknown";
      throw error;
    }
    if (!backup || !plan || plan.planDigest !== change.planDigest
      || sourceHashOf(backup.afterText) !== change.after.hash) return "unknown";
    return targetState(backup.afterText, file.text, plan.payload.edits);
  }
  for (const change of selected) {
    const state = inspect(change);
    const measurement = store.readMeasurement(change.changeId, change);
    const timing = measurement ? timingDrift(measurement.effect) : null;
    const confidence = measurement?.effect.confidence;
    const interval = confidence?.medianReductionInterval;
    const outcome = interval == null ? "insufficient" : interval.lowerSeconds > 0 ? "improved"
      : interval.upperSeconds < 0 ? "slower" : "inconclusive";
    const audit = { outcome, confidenceReason: confidence?.reason ?? null, changeId: change.changeId, file: change.workflowPath, appliedAt: change.updatedAt, state,
      measuredAt: measurement?.measuredAt ?? null, timing,
      review: outcome === "slower" || state === "removed" || state === "modified" || timing?.degraded === true,
      ...(impactWindow ? { observedMedianSeconds: measurement?.effect.comparisonStatus === "verified-transition"
        ? measurement.effect.observedMedianReductionSeconds : null } : {}) };
    yield { audit, change, measurement };
  }
}
