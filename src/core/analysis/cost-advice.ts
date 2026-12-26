import { repositoryCosts, type RepositoryCosts } from "../billing/evidence.ts";
import { freshUsage } from "../../shared/monthly-usage.ts";
import { usageScope } from "../billing/usage-cache.ts";
import type { PatchStore } from "../patch/store.ts";
import type { HistoryEvidence } from "../report/store.ts";
import type { AnalysisReport } from "../contracts/schema.ts";
import { jobScenario } from "../savings/intervals.ts";
import { cacheCandidates } from "../rules/cd009.ts";
import { retries } from "../rules/cd010.ts";
import { findingReview, latestEvaluations, workflowSourceReader } from "../review/findings.ts";
import { costDrivers } from "./cost-drivers.ts";
import { prioritize } from "./priorities.ts";

type Model = Pick<AnalysisReport, "coverage" | "findings" | "normalizedInputs" | "pricingSnapshot">;

export function combinedSavings(report: Model, excluded = new Set<string>()) {
  const ids = new Set(report.normalizedInputs.jobs.flatMap(job => job.removals.map(r => r.findingId)));
  const ranked = prioritize(report).filter(({ finding, priority }) => ids.has(finding.findingId)
    && !excluded.has(finding.findingId) && finding.evidenceLevel === "observed" && priority.risk !== "blocked");
  const eligible = new Set(ranked.map(row => row.finding.findingId));
  const rates = new Map<string, number>(report.pricingSnapshot.rows.map(row => [row.sku, row.usdPerMinuteMicro]));
  let millis = 0, minutes = 0, cost = 0, unpriced = 0, sharedJobs = 0;
  for (const job of report.normalizedInputs.jobs) {
    const intervals = job.removals.filter(r => eligible.has(r.findingId));
    if (!intervals.length) continue;
    if (new Set(intervals.map(r => r.findingId)).size > 1) sharedJobs++;
    const scenario = jobScenario(job.durationMillis, intervals);
    const saved = scenario.baselineMinutes - scenario.scenarioMinutes;
    millis += scenario.removedMillis;
    minutes += saved;
    const rate = job.sku.status === "known" ? rates.get(job.sku.value ?? "") : undefined;
    if (rate === undefined && saved > 0) unpriced++;
    else cost += saved * (rate ?? 0);
  }
  return {
    seconds: millis / 1000, roundedMinutes: minutes, sharedJobs, unpriced,
    listMicroUsd: !ranked.length || unpriced || !Number.isSafeInteger(cost) ? null : cost,
    candidates: ranked.map(({ finding, priority }) => ({
      rule: finding.ruleId, workflow: finding.workflowPath, findingId: finding.findingId,
      seconds: priority.seconds, standaloneMicroUsd: priority.modeledMicroUsd, evidence: priority.level,
      run: finding.evidenceRefs.find(ref => ref.startsWith("run:")) ?? null,
    })),
  };
}

function discounts(store: PatchStore, evidence: HistoryEvidence, now: Date, b: RepositoryCosts["monthlyUsage"]) {
  const scope = usageScope(evidence.history);
  if (!scope) return null;
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  if (b?.status !== "available" || !freshUsage(b, now) || !Number(b.grossUsd)) return null;
  const a = store.billing.usage.read(scope, previous.toISOString().slice(0, 7));
  if (a?.status !== "available" || !Number(a.grossUsd)) return null;
  const before = Number(a.discountUsd) / Number(a.grossUsd);
  const after = Number(b.discountUsd) / Number(b.grossUsd);
  return { beforeAt: a.collectedAt, afterAt: b.collectedAt, before, after, percentagePoints: (after - before) * 100 };
}

export function costAdvice(store: PatchStore, evidence: HistoryEvidence, now: Date, workflowLimit: number, billing: boolean,
  costs = repositoryCosts(store.billing, evidence, now, billing)) {
  const { history, report, binding } = evidence;
  const latest = latestEvaluations(store.reviews.list(binding.bindingId));
  const source = workflowSourceReader(binding, workflowLimit);
  const hidden = new Set(report.findings.filter(f => findingReview(f, latest, now, source).suppression === "active")
    .map(f => f.findingId));
  const drivers = costDrivers(history, report.pricingSnapshot);
  const retry = retries(history);
  const cache = cacheCandidates(store, binding.bindingId).rows
    .filter(r => r.reviewable || r.reason === "MEASURE_MORE")
    .sort((a, b) => Number(b.reviewable) - Number(a.reviewable)
      || (a.reductionSeconds ?? 0) - (b.reductionSeconds ?? 0));
  return {
    schemaVersion: 1, reportId: report.reportId, model: "List-price scenarios only. Only combined includes overlapping intervals once. Other observations are non-additive.",
    ...(billing ? costs : {}),
    drivers, discountShare: billing ? discounts(store, evidence, now, costs.monthlyUsage) : null,
    combined: combinedSavings(report, hidden),
    retry: { partial: retry.partial, unverifiedSeconds: retry.unverifiedSeconds,
      candidates: retry.rows.filter(r => r.retrySeconds > 0).map(r => ({
        workflow: r.workflowPath, job: r.job, seconds: r.retrySeconds, recoveries: r.recoveredRuns.length, repeated: r.instabilityCandidate,
      })).sort((a,b) => Number(b.repeated) - Number(a.repeated) || b.seconds - a.seconds) },
    cache: cache.map(r => ({
      workflow: r.workflowPath, job: r.job, reason: r.reason, changeId: r.changeId,
      samples: Math.min(r.before.samples, r.after.samples), medianReductionSeconds: r.reductionSeconds,
    })),
  };
}

/** Compact review payload. The CLI retains all candidates and comparison inputs. */
export function adviceRows(result: ReturnType<typeof costAdvice>) {
  const rows: { key: string; text: string; microUsd?: number }[] = [];
  const { drivers, combined, discountShare } = result;
  rows.push({ key: "period", text: [drivers.from, drivers.midpoint, drivers.to].map(d => d.slice(0,16).replace("T"," ")).join(" → ") + " UTC" });
  if (drivers.deltaMicroUsd) {
    const { total, ...factors } = drivers.deltaMicroUsd;
    rows.push({ key: "total", text: "", microUsd: total });
    for (const [key, value] of Object.entries(factors).sort((a,b) => (b[1] ?? 0) - (a[1] ?? 0))) {
      if (value) rows.push({ key, text: "", microUsd: value });
    }
    if (factors.matrixSize === null) rows.push({ key: "uncertainMatrix", text: "" });
  } else rows.push({ key: "insufficient", text: "" });
  if (discountShare) rows.push({ key: "discount", text: discountShare.beforeAt.slice(0,10) + " → " + discountShare.afterAt.slice(0,10)
    + " · " + (discountShare.before * 100).toFixed(2) + "% → " + (discountShare.after * 100).toFixed(2) + "%" });
  if (combined.candidates.length) {
    rows.push({ key: "combined", text: combined.seconds + " s · " + combined.roundedMinutes + " min", microUsd: combined.listMicroUsd ?? undefined });
    for (const c of combined.candidates.slice(0, 5)) rows.push({ key: "cancel", text: [c.rule, c.workflow, c.run, c.seconds === null ? null : c.seconds + " s"].filter(Boolean).join(" · "),
      microUsd: c.standaloneMicroUsd ?? undefined });
  }
  for (const c of result.cache.slice(0, 4)) rows.push({ key: "cache", text: ["CD009", c.workflow, c.job, c.reason, "n=" + c.samples,
    c.medianReductionSeconds === null ? null : c.medianReductionSeconds + " s"].filter(Boolean).join(" · ") });
  for (const r of result.retry.candidates.slice(0, 4)) rows.push({ key: "retry", text: ["CD010", r.workflow, r.job, r.seconds + " s", "↻ " + r.recoveries].join(" · ") });
  for (const m of drivers.matrix.slice(0, 3)) rows.push({ key: "matrix", text: [m.workflow, m.leg, "n=" + m.samples, m.medianRunnerSeconds + " s"].join(" · ") });
  if (!combined.candidates.length && !result.cache.length && !result.retry.candidates.length && !drivers.matrix.length)
    rows.push({ key: "none", text: "" });
  return rows;
}
