import { isDeepStrictEqual } from "node:util";
import type { AppliedChange } from "../contracts/schema.ts";
import { legacyChangeEffect, legacyV3ChangeEffect, legacyV4ChangeEffect, type ChangeEffect, type MeasurementSelection } from "./change-effect.ts";
import type { VerifiedSelection } from "./change-samples.ts";

interface Inputs {
  selection: MeasurementSelection;
  verified: VerifiedSelection | null;
}

/** Historical generations validate against their original calculation, never against new metrics. */
export function validatedInputs(change: AppliedChange, effect: ChangeEffect): Inputs | null {
  const before = effect.before.runs, after = effect.after.runs;
  switch (effect.schemaVersion) {
    case 1:
    case 2: {
      const expected = legacyChangeEffect(change, before, after);
      // V1 stored detailed step diffs. Validate phase data and aggregates, discard obsolete diffs.
      const candidate = effect.schemaVersion === 1
        ? { ...effect, schemaVersion: 2, comparisons: expected.comparisons } : effect;
      return isDeepStrictEqual(candidate, expected) ? { selection: "manual", verified: null } : null;
    }
    case 3:
    case 4:
    case 5: {
      const { selection, verified } = effect;
      if (selection !== "manual" && selection !== "recommended") return null;
      if (effect.schemaVersion === 3) {
        return isDeepStrictEqual(effect, legacyV3ChangeEffect(change, before, after, selection)) ? { selection, verified: null } : null;
      }
      if (effect.schemaVersion === 4 && !isDeepStrictEqual(effect, legacyV4ChangeEffect(change, before, after, selection, verified))) return null;
      return { selection, verified };
    }
    default: return null;
  }
}

export function matchesCurrentCalculation(stored: ChangeEffect, calculated: ChangeEffect): boolean {
  if (stored.schemaVersion !== 5) return true;
  if (Object.hasOwn(stored, "confidence")) return isDeepStrictEqual(stored, calculated);
  // The original v5 payload predates the derived confidence summary.
  const { confidence: _confidence, ...original } = calculated;
  return isDeepStrictEqual(stored, original);
}
