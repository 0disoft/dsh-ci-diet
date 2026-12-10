import type { AnalysisReport, BudgetLedger } from "../contracts/schema.ts";
import type { HistoryBundle } from "../history/model.ts";
import { median } from "../savings/median.ts";
import { formatUsd, secondsFromMillis } from "../savings/metrics.ts";
import { ENGINE_VERSION } from "../version.ts";
import { analyseHistoryTimings, type TimingMetric } from "./history-timings.ts";

import { historyWindowOf, sameHistoryWindow, type HistoryWindow } from "../history/window.ts";
import type { HistoryEvidence } from "../patch/store.ts";
import { DEFAULT_PORTFOLIO_MAX_AGE_HOURS, selectPortfolioWindow, type PortfolioWindowSelection } from "./portfolio-window.ts";

export interface PortfolioInput {
  readonly checkout: string;
  readonly repository?: string;
  readonly snapshot?: HistoryEvidence;
  readonly requestBudget?: BudgetLedger;
  readonly error?: string;
  readonly warnings?: readonly string[];
  readonly collectionState?: "pending" | "failed" | "partial" | "complete" | "duplicate";
  readonly reviews?: Readonly<Record<"valid" | "false_positive" | "deferred" | "unreviewed", number>>;
}

const TIMING_FIELDS = ["queueSeconds", "executionSpanSeconds", "criticalPathWorkSeconds"] as const;
const SCOPE_AXES = ["history", "workflowDefinitions", "changedFiles", "protectionRules", "retentionPolicy"] as const;

export function portfolioCoverageGaps(report: AnalysisReport): string[] {
  return SCOPE_AXES.filter((axis) => {
    const { status, reasons, expected } = report.coverage[axis];
    if (axis === "workflowDefinitions" && expected === 0 && report.coverage.history.status === "complete") return false;
    return status !== "complete" && (reasons.length === 0
      || reasons.some((reason) => reason !== "NOT_REQUESTED" && reason !== "NO_PULL_REQUESTS"));
  }).map((axis) => "INCOMPLETE_" + axis.toUpperCase());
}

function deduplicatedOrder(inputs: readonly PortfolioInput[], window: HistoryWindow | null): PortfolioInput[] {
  const priority = ({ snapshot }: PortfolioInput): number => {
    if (snapshot === undefined) return 0;
    const { history } = snapshot;
    return !sameHistoryWindow(historyWindowOf(history), window) ? 1
      : history.coverage.history.status === "complete" ? 3 : 2;
  };
  // Prefer aligned, complete observations when the same repository has multiple checkouts.
  const name = ({ snapshot, repository, checkout }: PortfolioInput) => snapshot?.history.repositoryFullName ?? repository ?? checkout;
  return [...inputs].sort((a, b) => priority(b) - priority(a) || name(a).localeCompare(name(b))
    || (b.snapshot?.report.generatedAt ?? "").localeCompare(a.snapshot?.report.generatedAt ?? "") || a.checkout.localeCompare(b.checkout));
}

function ruleVersions(report: AnalysisReport) {
  return report.ruleResults.map(({ ruleId, ruleVersion }) => ({ ruleId, ruleVersion }))
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.ruleVersion.localeCompare(b.ruleVersion));
}

function collectionScope(history: HistoryBundle) {
  const reported = history.collectionScope;
  return {
    source: reported?.source ?? "github-actions",
    apiVersion: history.apiVersion ?? "unknown",
    runTimeField: reported?.runTimeField ?? "created_at",
    workflows: reported?.workflows ?? "all",
    events: reported?.events ?? "all",
    attempts: reported?.attempts ?? "all",
    limits: reported?.limits ?? null,
    scopeEvidence: reported === undefined ? "legacy" : "recorded",
  };
}

function collectionPopulation({ source, apiVersion, runTimeField, workflows, events, attempts }: ReturnType<typeof collectionScope>) {
  return { source, apiVersion, runTimeField, workflows, events, attempts };
}

function numeric(value: string | number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function metricMillis(value: string | number | null | undefined): number | null {
  const seconds = typeof value === "string" && /^\d+\.\d{3}$/.test(value) ? Number(value) : numeric(value);
  return seconds === null || !Number.isSafeInteger(Math.round(seconds * 1000)) ? null : Math.round(seconds * 1000);
}

function usdMicro(value: string | number | null): number | null {
  if (typeof value !== "string" || !/^\d+\.\d{6}$/.test(value)) return null;
  const micro = Number(value.replace(".", ""));
  return Number.isSafeInteger(micro) ? micro : null;
}

interface Aggregate<T> {
  readonly value: T | null;
  readonly included: readonly string[];
  readonly excluded: readonly { repository: string; reasons: readonly string[] }[];
}

/** Aggregate the common window. Keep partial and out-of-window observations visible as rows. */
export function buildPortfolio(inputs: readonly PortfolioInput[], generatedAt: string, requestedWindow?: HistoryWindow,
  selection?: PortfolioWindowSelection) {
  const windowSelection = selection ?? selectPortfolioWindow(inputs.flatMap(({ snapshot }) => snapshot === undefined ? [] : [{
    repositoryKey: snapshot.history.repositoryId === "0" ? snapshot.history.repositoryFullName.toLowerCase() : snapshot.history.repositoryId,
    window: historyWindowOf(snapshot.history), historyComplete: snapshot.history.coverage.history.status === "complete",
  }]), new Date(generatedAt), DEFAULT_PORTFOLIO_MAX_AGE_HOURS, requestedWindow);
  const { window } = windowSelection;
  const seen = new Set<string>();
  const repositories = deduplicatedOrder(inputs, window).map(({ checkout, repository, snapshot, requestBudget, error, warnings, reviews, collectionState }) => {
    const history = snapshot?.history;
    const report = snapshot?.report;
    const name = history?.repositoryFullName ?? repository ?? checkout;
    const id = history === undefined ? null : history.repositoryId === "0" ? name.toLowerCase() : history.repositoryId;
    const reasons: string[] = [];
    if (error !== undefined) reasons.push(error);
    if (history === undefined && error === undefined) reasons.push("HISTORY_NOT_FOUND");
    if (history !== undefined && !sameHistoryWindow(historyWindowOf(history), window)) reasons.push("WINDOW_MISMATCH");
    if (id !== null) {
      if (seen.has(id)) reasons.push("DUPLICATE_REPOSITORY");
      seen.add(id);
    }
    if (history !== undefined && history.coverage.history.status !== "complete") reasons.push("INCOMPLETE_HISTORY");
    const rules = report === undefined ? null : ruleVersions(report);
    const collection = history === undefined ? null : collectionScope(history);
    return {
      checkout, repository: name, repositoryId: id, reportId: report?.reportId ?? null, bindingId: snapshot?.binding.bindingId ?? null,
      window: history === undefined ? null : historyWindowOf(history),
      runCount: history?.runs.length ?? null,
      coverage: report?.coverage ?? null, requestBudget: requestBudget ?? history?.requestBudget ?? null,
      metrics: report?.metrics ?? null, ruleVersions: rules,
      analysisScope: rules?.map(({ ruleId, ruleVersion }) => ruleId + "@" + ruleVersion).join(",") ?? null,
      collectionScope: collection, populationKey: collection === null ? null : JSON.stringify(collectionPopulation(collection)),
      pricingSnapshotHash: report?.pricingSnapshot.contentHash ?? null,
      pricingSnapshotId: report?.pricingSnapshot.pricingSnapshotId ?? null,
      findings: report === undefined ? null : Object.fromEntries(report.ruleResults.map(({ ruleId, findingIds }) => [ruleId, findingIds.length])),
      ...(reviews === undefined ? {} : { reviews }),
      ...(collectionState === undefined ? {} : { collectionState }),
      comparisonBlockers: reasons, coverageGaps: report === undefined ? [] : portfolioCoverageGaps(report), warnings: warnings ?? [],
      timing: reasons.length === 0 && history !== undefined ? analyseHistoryTimings(history).samplesMillis : null,
    };
  });
  type Repository = typeof repositories[number];

  function mostCommon(values: readonly (string | null)[]): string | null {
    const counts = new Map<string, number>();
    for (const value of values) if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].sort(([left, a], [right, b]) => b - a || left.localeCompare(right))[0]?.[0] ?? null;
  }
  const populationKey = mostCommon(repositories.filter((row) => row.comparisonBlockers.length === 0).map((row) => row.populationKey));
  const collectionBlockers = (row: Repository): string[] => row.comparisonBlockers.length > 0 || row.populationKey === populationKey
    ? [...row.comparisonBlockers] : ["COLLECTION_SCOPE_MISMATCH"];
  const eligible = repositories.filter((row) => collectionBlockers(row).length === 0 && row.coverageGaps.length === 0);
  const ruleScope = mostCommon(eligible.map((row) => row.analysisScope));
  const priceScope = mostCommon(eligible.filter((row) => row.analysisScope === ruleScope).map((row) => row.pricingSnapshotHash));
  const inRuleScope = (row: Repository) => row.analysisScope === ruleScope;
  function aggregate(rowValue: (row: Repository) => number | null, ruleScoped = false, pricingScoped = false): Aggregate<number> {
    let total = 0;
    const included: string[] = [], excluded: { repository: string; reasons: string[] }[] = [];
    for (const row of repositories) {
      const reasons = collectionBlockers(row);
      if (ruleScoped && reasons.length === 0) {
        reasons.push(...row.coverageGaps);
        if (!inRuleScope(row)) reasons.push("RULE_SCOPE_MISMATCH");
        if (pricingScoped && row.pricingSnapshotHash !== priceScope) reasons.push("PRICING_SNAPSHOT_MISMATCH");
      }
      const value = rowValue(row);
      if (reasons.length === 0 && value === null) reasons.push("METRIC_UNKNOWN");
      if (reasons.length > 0) excluded.push({ repository: row.repository, reasons });
      else { included.push(row.repository); total += value!; }
    }
    return { value: included.length === 0 ? null : total, included, excluded };
  }

  function timingMetric(key: TimingMetric) {
    const included: string[] = [], excluded: { repository: string; reasons: string[] }[] = [];
    const pool: number[] = [];
    let comparedRuns = 0, observed = 0;
    for (const row of repositories) {
      const reasons = collectionBlockers(row);
      if (reasons.length > 0) { excluded.push({ repository: row.repository, reasons }); continue; }
      comparedRuns += row.runCount ?? 0;
      const samples = row.timing?.[key] ?? [];
      if (samples.length === 0) { excluded.push({ repository: row.repository, reasons: ["NO_TIMING_SAMPLES"] }); continue; }
      included.push(row.repository);
      observed += samples.length;
      for (const sample of samples) pool.push(sample);
    }
    const value = median(pool);
    return { value: value === null ? null : secondsFromMillis(value), observedRuns: observed, comparedRuns, included, excluded };
  }

  const runner = aggregate((row) => metricMillis(row.metrics?.observedRunnerSeconds.value));
  const removable = aggregate((row) => metricMillis(row.metrics?.candidateRemovableSeconds.value), true);
  const asSeconds = (metric: Aggregate<number>) => ({ ...metric, value: metric.value === null ? null : secondsFromMillis(metric.value) });
  const cost = aggregate((row) => usdMicro(row.metrics?.listPriceUsd.value ?? null), true, true);
  const population = repositories.find((row) => row.populationKey === populationKey)?.collectionScope ?? null;
  const pricing = eligible.find((row) => inRuleScope(row) && row.pricingSnapshotHash === priceScope);
  const rate = (row: Repository) => collectionBlockers(row).length === 0 && row.coverageGaps.length === 0 && inRuleScope(row)
    ? metricMillis(row.metrics?.candidateRemovableSeconds.value) ?? -1 : -1;
  const ordered = [...repositories].sort((a, b) => rate(b) - rate(a) || a.repository.localeCompare(b.repository) || a.checkout.localeCompare(b.checkout));
  return {
    schemaVersion: 1, engineVersion: ENGINE_VERSION, generatedAt, window, windowSelection,
    comparison: {
      collectionScope: population === null ? null : collectionPopulation(population),
      ruleVersions: eligible.find(inRuleScope)?.ruleVersions ?? null,
      pricingSnapshot: pricing === undefined ? null : { id: pricing.pricingSnapshotId, contentHash: pricing.pricingSnapshotHash },
      metricPolicies: {
        observedRunnerSeconds: ["same-window", "complete-run-history", "same-collection-population"],
        timings: ["same-window", "complete-run-history", "same-collection-population", "observed-first-attempt-samples"],
        candidateRemovableSeconds: ["same-window", "complete-coverage", "same-collection-population", "same-rule-versions"],
        modeledRoundedMinutes: ["same-window", "complete-coverage", "same-collection-population", "same-rule-versions"],
        listPriceUsd: ["same-window", "complete-coverage", "same-collection-population", "same-rule-versions", "same-pricing-snapshot"],
      },
    },
    analysisScope: ruleScope,
    pricingSnapshotHash: priceScope,
    complete: window !== null && (windowSelection.mode !== "automatic" || windowSelection.fresh === true)
      && ordered.every((row) => row.comparisonBlockers.includes("DUPLICATE_REPOSITORY")
        || (collectionBlockers(row).length === 0 && row.coverageGaps.length === 0 && inRuleScope(row))),
    totals: {
      observedRunnerSeconds: asSeconds(runner),
      candidateRemovableSeconds: asSeconds(removable),
      modeledRoundedMinutes: aggregate((row) => numeric(row.metrics?.modeledRoundedMinutes.value), true),
      listPriceUsd: { ...cost, value: cost.value === null ? null : formatUsd(cost.value) },
    },
    timings: {
      queueSeconds: timingMetric(TIMING_FIELDS[0]),
      executionSpanSeconds: timingMetric(TIMING_FIELDS[1]),
      criticalPathWorkSeconds: timingMetric(TIMING_FIELDS[2]),
    },
    repositories: ordered.map((repository) => {
      const { timing, populationKey: _key, ...row } = repository;
      return { ...row, comparisonBlockers: collectionBlockers(repository),
        timingSamples: timing === null ? null : {
          queueSeconds: timing.queueSeconds.length, executionSpanSeconds: timing.executionSpanSeconds.length,
          criticalPathWorkSeconds: timing.criticalPathWorkSeconds.length,
        },
      };
    }),
  };
}

export type PortfolioReport = ReturnType<typeof buildPortfolio>;
