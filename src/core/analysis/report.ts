/** Build an observed report from GitHub run history and the local workflows. */
import { buildCoverage } from "./coverage.ts";
import { historyIdentity, reportIdFor } from "./report-id.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import type { AnalysisReport, Config, JobInput, RepositoryBinding, RuleResult } from "../contracts/schema.ts";
import { PRICING_SNAPSHOT } from "../data/index.ts";
import type { RunnerCost } from "../../shared/runner-cost.ts";
import type { HistoryBundle, HistoryJob } from "../history/model.ts";
import type { RuleId } from "../model/domain.ts";
import { evaluateRules } from "../rules/index.ts";
import type { RuleEvaluation, RuleIdentity, RuleRemoval } from "../rules/index.ts";
import { computeReportMetrics } from "../savings/report-metrics.ts";
import { knownString, unknownString } from "../savings/metrics.ts";
import { ENGINE_VERSION } from "../version.ts";
import type { WorkflowDefinition } from "../workflow/index.ts";
import { analyseHistoryTimings } from "./history-timings.ts";

export interface HistoryReportInput {
  readonly pricingSnapshot?: AnalysisReport["pricingSnapshot"];
  readonly binding: RepositoryBinding;
  readonly workflows: readonly WorkflowDefinition[];
  readonly history: HistoryBundle;
  readonly config: Config;
  readonly generatedAt: string;
  readonly enabledRules?: readonly RuleId[];
}

export interface HistoryReportResult {
  readonly report: AnalysisReport;
  readonly evaluations: readonly RuleEvaluation[];
}

export { reportMode } from "./report-id.ts";

function runnerCost(history: HistoryBundle, job: HistoryJob): RunnerCost {
  if (job.labels.some(label => /^self-hosted$/i.test(label))) return "selfHosted";
  if (job.labels.some(label => /^macos-(latest|[0-9.]+)-x?large$/i.test(label))) return "larger";
  if (job.sku === null || job.runnerGroupName !== "GitHub Actions") return "uncertain";
  if (history.repositoryVisibility === "public") return "free";
  if (history.repositoryVisibility === "private" || history.repositoryVisibility === "internal") return "standard";
  return "uncertain";
}

function jobsFrom(history: HistoryBundle, removals: readonly RuleRemoval[]) {
  const byId = new Map<string, { durationMillis: number; sku: string | null; category: RunnerCost }>();
  for (const run of history.runs) {
    for (const job of run.jobs) {
      if (job.durationMillis === null || job.durationMillis < 0) continue;
      const existing = byId.get(job.jobId);
      if (existing !== undefined && existing.durationMillis >= job.durationMillis) continue;
      byId.set(job.jobId, { durationMillis: job.durationMillis, sku: job.sku, category: runnerCost(history, job) });
    }
  }
  const removalsByJob = new Map<string, RuleRemoval[]>();
  for (const removal of removals) {
    const bucket = removalsByJob.get(removal.jobId);
    if (bucket === undefined) removalsByJob.set(removal.jobId, [removal]);
    else bucket.push(removal);
  }
  const jobs: JobInput[] = [];
  const categories = new Set<RunnerCost>();
  for (const [jobId, record] of byId) {
    categories.add(record.category);
    jobs.push({
      jobId,
      durationMillis: record.durationMillis,
      sku: record.sku === null ? unknownString("runner labels did not resolve to a SKU", "UNKNOWN_SKU") : knownString(record.sku, "runner label to SKU candidate"),
      removals: (removalsByJob.get(jobId) ?? []).map((removal) => ({
        findingId: removal.findingId,
        startMillis: removal.startMillis,
        endMillis: removal.endMillis,
      })),
    });
  }
  jobs.sort((a, b) => (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
  const category: RunnerCost = categories.size > 1 ? "mixed" : categories.values().next().value ?? "uncertain";
  return { jobs, category };
}

/** Compose the observed report shared by the CLI and the DSH tools. */
export function buildHistoryReport(input: HistoryReportInput): HistoryReportResult {
  const coverage = buildCoverage(
    {
      apiVersion: input.history.apiVersion ?? "unknown",
      ghVersion: input.history.ghVersion ?? "unknown",
      requestedFrom: input.history.requestedFrom,
      requestedTo: input.history.requestedTo,
    },
    input.history.coverage,
  );
  const identity: RuleIdentity = {
    bindingId: input.binding.bindingId,
    repositoryId: input.binding.repositoryId,
    repositoryFullName: input.binding.repositoryFullName,
    rootIdentityHash: input.binding.rootIdentityHash,
  };
  const timings = analyseHistoryTimings(input.history);
  const evaluations = evaluateRules(
    {
      identity,
      workspaceRoot: input.binding.workspaceRoot,
      coverage,
      workflows: input.workflows,
      generatedAt: input.generatedAt,
      mode: "history",
      config: input.config,
      history: input.history,
      timings,
    },
    input.enabledRules,
  );
  const findings = evaluations.flatMap((evaluation) => evaluation.findings);
  const ruleResults: RuleResult[] = evaluations.flatMap((evaluation) => evaluation.results);
  const removals = evaluations.flatMap((evaluation) => evaluation.removals);
  const { jobs, category } = jobsFrom(input.history, removals);
  const { metrics } = computeReportMetrics(jobs, { pricingSnapshot: input.pricingSnapshot, category, unavailableReason: "HISTORY_EMPTY", billing: input.config.billing ?? null });
  const { source, runHash } = historyIdentity(input.history);
  const inputHashes = input.workflows
    .map((workflow) => workflow.sha256)
    .concat(runHash)
    .sort();
  const sourceRefs = input.workflows
    .map((workflow) => "workflow:" + workflow.path + "@" + workflow.sha256)
    .concat(source)
    .sort();
  const content: Omit<AnalysisReport, "reportId"> = {
    schemaVersion: 2,
    provenance: "observed",
    bindingId: input.binding.bindingId,
    engineVersion: ENGINE_VERSION,
    generatedAt: input.generatedAt,
    coverage,
    inputHashes,
    findings,
    ruleResults,
    normalizedInputs: { jobs, sourceRefs },
    metrics: { ...metrics, ...timings.metrics },
    parentReportId: null,
    pricingSnapshot: input.pricingSnapshot ?? PRICING_SNAPSHOT,
  };
  const report: AnalysisReport = { ...content, reportId: reportIdFor(content) };
  assertValidDocument("AnalysisReport", report);
  return { report, evaluations };
}
