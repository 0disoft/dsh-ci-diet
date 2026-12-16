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

// Wilson score interval for the share of false positives among decided
// candidates. Review selection bias remains possible even at large n.
export function qualitySummary(verdicts: Record<Verdict, number>) {
  const { decided, falsePositiveRate } = decisionStats(verdicts);
  const total = decided + verdicts.unreviewed + verdicts.deferred;
  const common = { decided, falsePositiveRate, undecidedShare: total ? 1 - decided / total : null };
  if (falsePositiveRate === null) return { ...common, interval95: null };
  const z = 1.959963984540054;
  const denominator = 1 + z * z / decided;
  const center = (falsePositiveRate + z * z / (2 * decided)) / denominator;
  const radius = z * Math.sqrt(falsePositiveRate * (1 - falsePositiveRate) / decided + z * z / (4 * decided ** 2)) / denominator;
  return { ...common, interval95: { lower: Math.max(0, center - radius), upper: Math.min(1, center + radius) } };
}
