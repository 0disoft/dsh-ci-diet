import type { ChangeEffectRun } from "./change-effect.ts";

interface Phase {
  readonly runs: readonly ChangeEffectRun[];
  readonly timingRunIds: readonly number[];
}

function distribution(phase: Phase) {
  const ids = new Set(phase.timingRunIds);
  const rows = phase.runs.flatMap(run => !ids.has(run.id) || run.observation === null ? [] : [{
    id: run.id, sha: run.headSha, seconds: run.observation.jobs.reduce((sum, job) => sum + job.seconds, 0),
  }]).sort((a, b) => a.seconds - b.seconds);
  const quantile = (p: number) => {
    const index = p * (rows.length - 1), low = Math.floor(index), high = Math.ceil(index);
    return rows[low]!.seconds + (index - low) * (rows[high]!.seconds - rows[low]!.seconds);
  };
  if (!rows.length) return { rows, summary: null };
  const q1 = quantile(0.25), q3 = quantile(0.75), fence = 1.5 * (q3 - q1);
  return { rows, summary: { samples: rows.length, q1Seconds: q1, q3Seconds: q3,
    outlierRunIds: rows.filter(row => row.seconds < q1 - fence || row.seconds > q3 + fence).map(row => row.id) } };
}

// Order-statistic interval for the population median. Each of the four
// tails gets 0.05 / 4, so subtraction gives at least 95% joint coverage
// under independent sampling within each phase. Never count pairs as samples.
function bounds(rows: readonly { seconds: number }[]) {
  const n = rows.length;
  let rank = -1, probability = 2 ** -n, tail = 0;
  while (rank + 1 < n && tail + probability <= 0.0125) {
    rank++;
    tail += probability;
    probability *= (n - rank) / (rank + 1);
  }
  return rank < 0 ? null : { low: rows[rank]!.seconds, high: rows[n - rank - 1]!.seconds };
}

export function measurementConfidence(effect: {
  comparisonStatus: string; before: Phase; after: Phase;
  comparisons: readonly { comparable: boolean }[];
}) {
  const before = distribution(effect.before), after = distribution(effect.after);
  const pairs = effect.comparisons.length;
  const matchingPairs = effect.comparisons.filter(pair => pair.comparable).length;
  const left = bounds(before.rows), right = bounds(after.rows);
  const shas = [...before.rows, ...after.rows].map(row => row.sha);
  const reason = effect.comparisonStatus === "blocked" ? "COMPARISON_BLOCKED"
    : effect.comparisonStatus !== "verified-transition" ? "TRANSITION_REQUIRED"
      : !left || !right ? "SEVEN_TIMINGS_PER_PHASE_REQUIRED"
        : shas.some(sha => !sha) || new Set(shas).size !== shas.length ? "DISTINCT_COMMITS_REQUIRED" : null;
  return { before: before.summary, after: after.summary, pairs, matchingPairs,
    environmentMatchRate: pairs ? matchingPairs / pairs : null,
    medianReductionInterval: !left || !right || reason !== null ? null : {
      confidence: 0.95, lowerSeconds: left.low - right.high, upperSeconds: left.high - right.low,
      method: "bonferroni-median-order-statistics", assumption: "INDEPENDENT_REPRESENTATIVE_RUNS_WITHIN_PHASE",
    }, reason };
}
