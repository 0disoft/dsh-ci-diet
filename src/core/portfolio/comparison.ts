import type { PortfolioReport } from "../analysis/portfolio.ts";
import type { HistoryWindow } from "../history/window.ts";

type Metric<T> = { readonly value: T | null; readonly included: readonly string[] };

function repositoryIds(report: PortfolioReport | null): ReadonlyMap<string, string | null> {
  return new Map(report?.repositories
    .filter((row) => !row.comparisonBlockers.includes("DUPLICATE_REPOSITORY"))
    .map(({ repository, repositoryId }) => [repository, repositoryId]));
}

function delta<T extends number | string>(now: Metric<T>, before: Metric<T> | undefined, scopesMatch: boolean,
  sameRepositories: (left: readonly string[], right: readonly string[]) => boolean, difference: (a: T, b: T) => T) {
  const reason = before === undefined ? "PREVIOUS_COLLECTION_UNAVAILABLE"
    : now.value === null || before.value === null ? "METRIC_UNAVAILABLE"
    : !scopesMatch ? "COMPARISON_SCOPE_MISMATCH"
    : !sameRepositories(now.included, before.included) ? "REPOSITORY_COVERAGE_CHANGED"
    : null;
  return { current: now.value, previous: before?.value ?? null,
    change: reason === null ? difference(now.value!, before!.value!) : null, repositories: reason === null ? now.included : [], reason };
}

export function differenceSeconds(a: number, b: number): number { return Number((a - b).toFixed(6)); }

function differenceUsd(a: string, b: string): string {
  const result = BigInt(a.replace(".", "")) - BigInt(b.replace(".", ""));
  const absolute = (result < 0n ? -result : result).toString().padStart(7, "0");
  return (result < 0n ? "-" : "") + absolute.slice(0, -6) + "." + absolute.slice(-6);
}

/** Equal windows compare like-for-like observations. Mixed coverage carries an explicit unavailable reason. */
export function comparePortfolioPeriods(current: PortfolioReport, previous: PortfolioReport | null, previousWindow: HistoryWindow, id: string) {
  const sameScope = JSON.stringify(current.comparison.collectionScope) === JSON.stringify(previous?.comparison.collectionScope);
  const sameRules = sameScope && JSON.stringify(current.comparison.ruleVersions) === JSON.stringify(previous?.comparison.ruleVersions);
  const samePricing = sameRules && current.pricingSnapshotHash === previous?.pricingSnapshotHash;
  const currentIds = repositoryIds(current), previousIds = repositoryIds(previous);
  const sameRepositories = (left: readonly string[], right: readonly string[]) => {
    const names = new Set(right);
    return left.length === right.length && left.every((name) =>
      names.has(name) && currentIds.get(name) != null && currentIds.get(name) === previousIds.get(name));
  };
  return { previousWindow, previousCollectionId: id, previousAvailable: previous !== null, previousComplete: previous?.complete ?? false, metrics: {
    observedRunnerSeconds: delta(current.totals.observedRunnerSeconds, previous?.totals.observedRunnerSeconds, sameScope, sameRepositories, differenceSeconds),
    candidateRemovableSeconds: delta(current.totals.candidateRemovableSeconds, previous?.totals.candidateRemovableSeconds, sameRules, sameRepositories, differenceSeconds),
    modeledRoundedMinutes: delta(current.totals.modeledRoundedMinutes, previous?.totals.modeledRoundedMinutes, sameRules, sameRepositories, differenceSeconds),
    listPriceUsd: delta(current.totals.listPriceUsd, previous?.totals.listPriceUsd, samePricing, sameRepositories, differenceUsd),
    queueSeconds: delta(current.timings.queueSeconds, previous?.timings.queueSeconds, sameScope, sameRepositories, differenceSeconds),
    executionSpanSeconds: delta(current.timings.executionSpanSeconds, previous?.timings.executionSpanSeconds, sameScope, sameRepositories, differenceSeconds),
    criticalPathWorkSeconds: delta(current.timings.criticalPathWorkSeconds, previous?.timings.criticalPathWorkSeconds, sameScope, sameRepositories, differenceSeconds),
  } };
}
