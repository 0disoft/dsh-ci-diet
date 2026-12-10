import type { AppliedChange } from "../contracts/schema.ts";
import { isDeepStrictEqual } from "node:util";
import { MAX_PHASE_SAMPLES } from "./change-samples.ts";
import { legacyChangeEffect, legacyV3ChangeEffect, legacyV4ChangeEffect, measureChangeEffect, type ChangeEffect } from "./change-effect.ts";

export interface SavedMeasurement {
  readonly measuredAt: string;
  readonly bindingId: string;
  readonly effect: ChangeEffect;
}

/** Cached metrics must still match the journal and recompute from bounded samples. */
export function savedMeasurementOf(change: AppliedChange, value: unknown): SavedMeasurement | null {
  try {
    const saved = value as SavedMeasurement, effect = saved.effect;
    if (!Number.isFinite(Date.parse(saved.measuredAt)) || saved.bindingId !== change.bindingId
      || effect.changeId !== change.changeId || effect.planDigest !== change.planDigest
      || ![effect.before.runs, effect.after.runs].every((runs) => Array.isArray(runs) && runs.length >= 1 && runs.length <= MAX_PHASE_SAMPLES)) return null;
    if (effect.schemaVersion === 5 || effect.schemaVersion === 4 || effect.schemaVersion === 3) {
      if (effect.selection !== "manual" && effect.selection !== "recommended") return null;
      const verified = effect.schemaVersion >= 4 ? effect.verified : null;
      const recomputed = measureChangeEffect(change, effect.before.runs, effect.after.runs, effect.selection, verified);
      const expected = effect.schemaVersion === 5 ? recomputed
        : effect.schemaVersion === 4 ? legacyV4ChangeEffect(change, effect.before.runs, effect.after.runs, effect.selection, verified)
          : legacyV3ChangeEffect(change, effect.before.runs, effect.after.runs, effect.selection);
      return isDeepStrictEqual(expected, effect) ? { ...saved, effect: recomputed } : null;
    }
    if (effect.schemaVersion !== 1 && effect.schemaVersion !== 2) return null;
    const legacy = legacyChangeEffect(change, effect.before.runs, effect.after.runs);
    // V1 stored full comparisons for each pair. The raw phase samples still
    // let us validate aggregates and derive display metrics without rewriting.
    const candidate = effect.schemaVersion === 1
      ? { ...effect, schemaVersion: 2, comparisons: legacy.comparisons } : effect;
    return isDeepStrictEqual(legacy, candidate)
      ? { ...saved, effect: measureChangeEffect(change, effect.before.runs, effect.after.runs) } : null;
  } catch { return null; }
}
