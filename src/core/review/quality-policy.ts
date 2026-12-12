import { cd003, cd005 } from "../rules/index.ts";
import type { ReviewVerdict } from "./store.ts";

export const QUALITY_RULES = [cd003, cd005] as const;
export const RULE_QUALITY_GATE = { repositories: 5, decidedCandidates: 30, maxFalsePositiveRate: 0.1 } as const;

type Verdict = ReviewVerdict | "unreviewed";
const decisions: readonly Verdict[] = ["valid", "false_positive"];

export function emptyVerdicts(): Record<Verdict, number> {
  return { valid: 0, false_positive: 0, deferred: 0, unreviewed: 0 };
}

export function isDecision(verdict: Verdict): boolean {
  return decisions.includes(verdict);
}

export function decisionStats(verdicts: Record<Verdict, number>) {
  const decided = decisions.reduce((sum, verdict) => sum + verdicts[verdict], 0);
  return { decided, falsePositiveRate: decided === 0 ? null : verdicts.false_positive / decided };
}
