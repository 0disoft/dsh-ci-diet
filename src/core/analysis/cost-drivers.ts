import type { HistoryBundle } from "../history/model.ts";
import type { AnalysisReport } from "../contracts/schema.ts";
import { attributeWorkflowJobs } from "../workflow/attribution.ts";
import { minutesFromMillis } from "../savings/intervals.ts";
import { simulateBatch } from "./simulate.ts";

function period() {
  return { runs: 0, jobs: 0, matrixJobs: 0, seconds: 0, minutes: 0, retrySeconds: 0, retryMinutes: 0,
    firstMicroUsd: 0, retryMicroUsd: 0, unpriced: 0, unmatched: 0 };
}
type Period = ReturnType<typeof period>;

/** Sequential substitution. Rounded intermediate totals ensure that driver deltas sum to the observed change. */
export function decompose(a: Period, b: Period) {
  if (!a.runs || !b.runs || !a.jobs || !b.jobs || !a.minutes || !b.minutes || a.unpriced || b.unpriced) return null;
  const before = a.firstMicroUsd + a.retryMicroUsd;
  const after = b.firstMicroUsd + b.retryMicroUsd;
  if (![before, after, a.minutes, b.minutes].every(Number.isSafeInteger)) return null;
  const scale = (numerator: bigint, denominator: bigint) =>
    Number((BigInt(a.firstMicroUsd) * numerator + denominator / 2n) / denominator);
  const volume = scale(BigInt(b.runs), BigInt(a.runs));
  const verified = !a.unmatched && !b.unmatched;
  const jobs = scale(BigInt(b.jobs), BigInt(a.jobs));
  // Keep the baseline matrix jobs per run as an exact fraction until rounding.
  const regular = verified ? scale(
    BigInt(b.jobs - b.matrixJobs) * BigInt(a.runs) + BigInt(a.matrixJobs) * BigInt(b.runs),
    BigInt(a.jobs) * BigInt(a.runs),
  ) : jobs;
  const duration = scale(BigInt(b.minutes), BigInt(a.minutes));
  if (![volume, jobs, regular, duration].every(Number.isSafeInteger)) return null;
  return { runCount: volume - a.firstMicroUsd, jobsPerRun: regular - volume,
    matrixSize: verified ? jobs - regular : null, roundedDuration: duration - jobs,
    runnerMix: b.firstMicroUsd - duration, retries: b.retryMicroUsd - a.retryMicroUsd, total: after - before };
}

export function costDrivers(history: HistoryBundle, pricing: AnalysisReport["pricingSnapshot"]) {
  const rates = new Map<string, number>(pricing.rows.map(row => [row.sku, row.usdPerMinuteMicro]));
  const from = Date.parse(history.requestedFrom), to = Date.parse(history.requestedTo);
  const queryStart = Math.floor(from / 1000) * 1000; // GitHub includes the entire first second.
  const split = from + Math.floor((to - from) / 2);
  const before = period(), after = period();
  const legs = new Map<string, { workflow: string; job: string; leg: string; seconds: number }>();
  const seen = new Set<string>(), runs = new Set<string>();
  let partial = history.coverage.history.status !== "complete" || !(from < to);
  for (const run of history.runs) {
    const at = Date.parse(run.createdAt);
    if (!(at >= queryStart && at <= to) || runs.has(run.runId)) { partial = true; continue; }
    runs.add(run.runId);
    const p = at < split ? before : after;
    p.runs++;
    const first = run.jobs.filter(job => job.attempt === 1);
    const matches = run.definition && run.definitionResolution === "resolved" && run.definitionEvidence
      ? attributeWorkflowJobs(run.definition, first, run.definitionEvidence.refs).attributions : [];
    let index = 0;
    for (const job of run.jobs) {
      const match = job.attempt === 1 ? matches[index++] : undefined;
      if (job.conclusion === "skipped") continue;
      if (seen.has(job.jobId) || job.durationMillis === null || job.durationMillis < 0 || !job.conclusion) {
        partial = true;
        continue;
      }
      seen.add(job.jobId);
      const minutes = minutesFromMillis(job.durationMillis);
      const rate = job.sku ? rates.get(job.sku) : undefined;
      if (rate === undefined && minutes > 0) p.unpriced++;
      const seconds = job.durationMillis / 1000;
      if (job.attempt > 1) {
        p.retryMinutes += minutes;
        p.retrySeconds += seconds;
        p.retryMicroUsd += minutes * (rate ?? 0);
        continue;
      }
      p.jobs++;
      p.seconds += seconds;
      p.minutes += minutes;
      p.firstMicroUsd += minutes * (rate ?? 0);
      if (!match?.ok) { p.unmatched++; continue; }
      const node = match.instance;
      if (!node.job.matrix) continue;
      p.matrixJobs++;
      if (node.call || run.attempt !== 1 || run.conclusion !== "success" || !job.name.trim()) continue;
      const key = JSON.stringify([run.workflowPath, node.job.key, job.name]);
      const leg = legs.get(key) ?? { workflow: run.workflowPath, job: node.job.key, leg: job.name, seconds: 0 };
      leg.seconds += seconds;
      legs.set(key, leg);
    }
  }
  // Bound expensive graph replay. The full-leg scenario is a hypothetical ceiling only.
  const top = [...legs.values()].sort((a,b) => b.seconds - a.seconds).slice(0, 3);
  const simulations = simulateBatch(history, top.map(leg => ({
    workflow: leg.workflow, input: [{ job: leg.job, leg: leg.leg, reducePercent: 100 }],
  })));
  const matrix = top.flatMap((leg, index) => {
    const { scenarios } = simulations[index]!;
    return scenarios.filter(s => s.runnerReductionSeconds > 0).map(s => ({ ...leg, samples: s.samples, scope: s.scope,
      medianRunnerSeconds: s.runnerReductionSeconds, medianCompletionSeconds: s.completionReductionSeconds }));
  });
  return { from: history.requestedFrom, midpoint: new Date(split).toISOString(), to: history.requestedTo,
    before: visiblePeriod(before), after: visiblePeriod(after), partial,
    deltaMicroUsd: partial ? null : decompose(before, after),
    matrix: matrix.sort((a,b) => b.samples - a.samples || b.medianRunnerSeconds - a.medianRunnerSeconds) };
}

function visiblePeriod(p: Period) {
  const visibleCost = (cost: number) => !p.unpriced && Number.isSafeInteger(cost) ? cost : null;
  return { ...p, firstMicroUsd: visibleCost(p.firstMicroUsd), retryMicroUsd: visibleCost(p.retryMicroUsd) };
}
