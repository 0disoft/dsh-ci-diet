import type { ChangeEffect } from "../core/analysis/change-effect.ts";
import type { ChangeSampleSuggestion } from "../core/analysis/change-samples.ts";
import type { PortfolioReport } from "../core/analysis/portfolio.ts";
import type { PrCheckReport } from "../core/analysis/pr-check.ts";
import { reportMode } from "../core/analysis/report.ts";
import type { AnalysisReport } from "../core/contracts/schema.ts";
import { RULE_IDS } from "../core/model/domain.ts";
import type { PortfolioCollectionReport } from "../core/portfolio/collect.ts";
import type { comparePortfolioPeriods } from "../core/portfolio/comparison.ts";

export type OutputContract = "v1" | "summary-v1";
type PortfolioOutput = PortfolioReport & {
  readonly collection?: PortfolioCollectionReport["collection"];
  readonly periodComparison?: ReturnType<typeof comparePortfolioPeriods>;
};
type Documents = {
  report: AnalysisReport;
  portfolio: PortfolioOutput;
  "pr-check": PrCheckReport;
  measurement: ChangeEffect;
  "measurement-selection": ChangeSampleSuggestion;
};

function ruleCounts(rows: readonly { readonly ruleId: string }[]) {
  const counts = Object.fromEntries(RULE_IDS.map((rule) => [rule, 0]));
  for (const { ruleId } of rows) if (Object.hasOwn(counts, ruleId)) counts[ruleId]!++;
  return counts;
}

function summarizesReport(report: AnalysisReport) {
  const { coverage, metrics } = report;
  return {
    engineVersion: report.engineVersion, generatedAt: report.generatedAt, mode: reportMode(report), provenance: report.provenance,
    window: reportMode(report) === "static" ? null : { from: coverage.requestedFrom, to: coverage.requestedTo },
    coverage: {
      history: coverage.history.status, workflowDefinitions: coverage.workflowDefinitions.status, changedFiles: coverage.changedFiles.status,
      protectionRules: coverage.protectionRules.status, retentionPolicy: coverage.retentionPolicy.status,
    },
    findings: ruleCounts(report.findings),
    metrics: Object.fromEntries(Object.entries(metrics).map(([name, metric]) => [name, { status: metric.status, value: metric.value ?? null }])),
  };
}

function summarizesPortfolio(report: PortfolioOutput) {
  return {
    engineVersion: report.engineVersion, generatedAt: report.generatedAt, window: report.window, complete: report.complete,
    repositoryCount: report.repositories.length,
    totals: Object.fromEntries(Object.entries(report.totals).map(([key, item]) => [key, {
      value: item.value, includedRepositories: item.included.length, excludedRepositories: item.excluded.length,
    }])),
    timings: Object.fromEntries(Object.entries(report.timings).map(([key, item]) => [key, {
      value: item.value, observedRuns: item.observedRuns, comparedRuns: item.comparedRuns,
      includedRepositories: item.included.length, excludedRepositories: item.excluded.length,
    }])),
    collection: report.collection === undefined ? null : {
      completed: report.collection.completed, remaining: report.collection.remaining, reusedRepositories: report.collection.reusedRepositories,
    },
    periodComparison: report.periodComparison === undefined ? null : {
      previousWindow: report.periodComparison.previousWindow, previousComplete: report.periodComparison.previousComplete,
      metrics: Object.fromEntries(Object.entries(report.periodComparison.metrics).map(([key, item]) => [key, {
        current: item.current, previous: item.previous, change: item.change, comparableRepositories: item.repositories.length,
      }])),
    },
  };
}

function summarizesPr(report: PrCheckReport) {
  return {
    engineVersion: report.engineVersion, generatedAt: report.generatedAt, complete: report.complete,
    baseAvailable: report.base.commit !== null, headAvailable: report.head.commit !== null,
    unchangedCount: report.unchangedCount, introduced: ruleCounts(report.introduced), unverified: ruleCounts(report.unverified), gapCount: report.gaps.length,
  };
}

function measurementPhase(phase: ChangeEffect["before"]) {
  return {
    selectedRuns: phase.selectedRuns, successes: phase.successes, failures: phase.failures, otherConclusions: phase.otherConclusions,
    successRate: phase.successRate, rerunRate: phase.rerunRate, rerunAttempts: phase.rerunAttempts,
    meanSuccessfulRunnerSeconds: phase.meanSuccessfulRunnerSeconds, medianSuccessfulRunnerSeconds: phase.medianSuccessfulRunnerSeconds,
    executionSpan: { samples: phase.observedExecutionSpan.samples, medianSeconds: phase.observedExecutionSpan.medianSeconds },
  };
}

function summarizesMeasurement(effect: ChangeEffect) {
  const scenario = effect.criticalPathScenario;
  return {
    selection: effect.selection, comparisonStatus: effect.comparisonStatus, comparable: effect.comparable,
    observedReductionSeconds: effect.observedReductionSeconds, observedMedianReductionSeconds: effect.observedMedianReductionSeconds,
    actualBilledUsd: effect.actualBilledUsd, verifiedCausalSavings: effect.verifiedCausalSavings,
    before: measurementPhase(effect.before), after: measurementPhase(effect.after), blockerCount: effect.blockers.length,
    criticalPathScenario: scenario.status === "unavailable" ? { status: scenario.status }
      : { status: scenario.status, baselineSeconds: scenario.baselineCriticalPathWorkSeconds,
          scenarioSeconds: scenario.scenarioCriticalPathWorkSeconds, reductionSeconds: scenario.reductionSeconds, pathChanged: scenario.pathChanged },
  };
}

const summarize: { [Kind in keyof Documents]: (value: Documents[Kind]) => object } = {
  report: summarizesReport,
  portfolio: summarizesPortfolio,
  "pr-check": summarizesPr,
  measurement: summarizesMeasurement,
  "measurement-selection": (suggestion) => ({
    state: suggestion.state, beforeSamples: suggestion.before.length, afterSamples: suggestion.after.length, excludedCount: suggestion.excludedCount,
  }),
};

export function outputContract(value: string): OutputContract {
  if (value !== "v1" && value !== "summary-v1") throw new Error("INVALID_VALUE:--contract (expected v1 or summary-v1)");
  return value;
}

/** The versioned envelope and allowlisted summary are export-only projections. */
export function outputJson<Kind extends keyof Documents>(kind: Kind, data: Documents[Kind], contract: OutputContract | null): string {
  const value = contract === null ? data : {
    contractVersion: 1, kind, view: contract === "v1" ? "full" : "summary",
    data: contract === "v1" ? data : summarize[kind](data),
  };
  return JSON.stringify(value, null, 2) + "\n";
}
