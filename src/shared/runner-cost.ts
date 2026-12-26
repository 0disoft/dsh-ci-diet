import { freshUsage, type MonthlyUsage, type CsvUsage } from "./monthly-usage.ts";

/** Human-readable metric bases shared with saved reports and CLI output. */
export const RUNNER_COST = {
  free: "public repository at sync, standard GitHub-hosted runners",
  standard: "non-public repository, standard runners at list price, allowance unknown",
  selfHosted: "self-hosted runner infrastructure cost unknown",
  larger: "larger runner rate unavailable",
  uncertain: "repository visibility or runner type unconfirmed",
  mixed: "mixed runner categories, total charge unknown",
} as const;
export type RunnerCost = keyof typeof RUNNER_COST;

type Metric = { status: string; basis: string; reason: string | null; value: string | number | null };
type CostMetrics = Readonly<Record<string, Metric | null>>;

/** A repository usage total never changes the modeled metrics or becomes an invoice. */
export function costPresentation(metrics: CostMetrics, usage: MonthlyUsage | undefined, csv: CsvUsage | undefined, now: Date) {
  const marginal = metrics.estimatedMarginalUsd;
  const category = Object.entries(RUNNER_COST).find(([, basis]) => basis === marginal?.basis)?.[0];
  const noJobs = metrics.observedRunnerSeconds?.basis === "no_observed_jobs";
  const notes: Record<string, string> = {};
  // Older saved reports carry the allowance inputs only in this human-readable basis.
  const allowance = marginal?.status === "known"
    ? /^saved (\d+) min at confirmed SKUs; (\d+) min of the account were already over (\d+) included minutes$/.exec(marginal.basis)
    : null;
  if (noJobs) {
    for (const key of ["observedRunnerSeconds", "candidateRemovableSeconds", "modeledRoundedMinutes", "listPriceUsd", "estimatedMarginalUsd"]) {
      notes[key] = "cost.needHistory";
    }
  } else {
    if (metrics.observedRunnerSeconds?.status === "known") notes.observedRunnerSeconds = "cost.observed";
    if (metrics.listPriceUsd?.status === "known") notes.listPriceUsd = "cost.list";
    if (metrics.listPriceUsd?.reason === "UNKNOWN_SKU") notes.listPriceUsd = "cost.missingRate";
    if (marginal?.reason === "UNKNOWN_SKU" && (category === "free" || category === "standard")) {
      notes.estimatedMarginalUsd = "cost.missingRate";
    } else if (category) notes.estimatedMarginalUsd = "cost." + category;
    else if (allowance) notes.estimatedMarginalUsd = "cost.allowance";
    else if (marginal?.reason === "BILLING_ESTIMATE_UNCONFIGURED") notes.estimatedMarginalUsd = "metric.allowanceUnknown";
    else if (marginal?.basis === "no removable minutes at confirmed SKUs") notes.estimatedMarginalUsd = "cost.noMinutes";
    else if (marginal?.reason === "UNKNOWN_SKU") notes.estimatedMarginalUsd = "cost.missingRate";
  }
  if (metrics.actualBilledUsd?.status !== "known") notes.actualBilledUsd = "cost.noInvoice";
  const stale = usage !== undefined && !freshUsage(usage, now);
  return { notes, allowance: allowance ? { saved: allowance[1]!, over: allowance[2]!, included: allowance[3]! } : undefined,
    stale, usage: csv && usage?.status === "available" && stale ? undefined : usage, csv };
}
