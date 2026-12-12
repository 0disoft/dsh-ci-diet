import { RULE_IDS, type RuleId } from "../model/domain.ts";
import type { PolicySnapshot } from "../contracts/schema.ts";

interface RuleMetadata {
  readonly enabled: boolean;
  readonly risk: "standard" | "elevated";
  readonly source: "history" | "static";
  readonly pr: boolean;
  readonly changedFiles?: boolean;
  readonly protection?: boolean;
  readonly patch: false | { readonly policy: PolicySnapshot["kind"] | null };
}

// CD003 and CD005 await representative quality evidence before default enablement.
export const RULE_METADATA = {
  CD001: { risk: "elevated", enabled: true, source: "history", pr: false, patch: { policy: "protection" } },
  CD002: { risk: "standard", enabled: true, source: "history", pr: false, patch: false },
  CD003: { risk: "elevated", enabled: false, source: "history", pr: false, changedFiles: true, protection: true, patch: false },
  CD004: { risk: "standard", enabled: true, source: "static", pr: true, patch: false },
  CD005: { risk: "standard", enabled: false, source: "history", pr: false, patch: { policy: null } },
  CD006: { risk: "standard", enabled: true, source: "static", pr: true, patch: { policy: null } },
  CD008: { risk: "elevated", enabled: true, source: "static", pr: true, patch: { policy: "retention" } },
} as const satisfies Record<RuleId, RuleMetadata>;

type Matching<Shape> = { [Id in RuleId]: typeof RULE_METADATA[Id] extends Shape ? Id : never }[RuleId];

export const DEFAULT_ENABLED_RULES: readonly RuleId[] = RULE_IDS.filter(id => RULE_METADATA[id].enabled);
export const HISTORY_RULES: readonly RuleId[] = RULE_IDS.filter(id => RULE_METADATA[id].source === "history");
export const PR_CHECK_RULES = Object.freeze(RULE_IDS.filter((id): id is Matching<{ pr: true }> => RULE_METADATA[id].pr));
export const PATCH_RULES = Object.freeze(RULE_IDS.filter((id): id is Matching<{ patch: object }> => RULE_METADATA[id].patch !== false));

export function collectionNeeds(enabled: readonly string[]) {
  let wantsChangedFiles = false, wantsProtection = false, wantsRetention = false;
  for (const id of RULE_IDS) {
    if (!enabled.includes(id)) continue;
    const rule: RuleMetadata = RULE_METADATA[id];
    const policy = rule.patch && rule.patch.policy;
    wantsChangedFiles ||= rule.changedFiles === true;
    wantsProtection ||= rule.protection === true || policy === "protection";
    wantsRetention ||= policy === "retention";
  }
  return { wantsChangedFiles, wantsProtection, wantsRetention };
}
