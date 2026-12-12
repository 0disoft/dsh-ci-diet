import { matchesCurrentCalculation, validatedInputs } from "./measurement-versions.ts";
import type { AppliedChange } from "../contracts/schema.ts";
import { MAX_PHASE_SAMPLES } from "./change-samples.ts";
import { measureChangeEffect, type ChangeEffect } from "./change-effect.ts";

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
    const inputs = validatedInputs(change, effect);
    if (inputs === null) return null;
    const calculated = measureChangeEffect(change, effect.before.runs, effect.after.runs, inputs.selection, inputs.verified);
    return matchesCurrentCalculation(effect, calculated) ? { ...saved, effect: calculated } : null;
  } catch { return null; }
}
