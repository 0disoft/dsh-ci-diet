import { differenceSeconds } from "./comparison.ts";
import type { PatchStore } from "../patch/store.ts";
import { digestEvidence } from "../report/digest.ts";
import { readPortfolioCollection, type PortfolioCollectionReport } from "./collect.ts";
import { collectionId, previousPortfolioWindow } from "./profile.ts";

type Row = PortfolioCollectionReport["repositories"][number];

function unavailable(row: Row) {
  if (row.collectionState === "duplicate") return "DUPLICATE_REPOSITORY";
  if (row.collectionState !== "complete" || !row.repositoryId || row.comparisonBlockers.length || row.coverageGaps.length) {
    return row.comparisonBlockers[0] ?? row.coverageGaps[0] ?? row.warnings[0] ?? "INCOMPLETE_COLLECTION";
  }
  return null;
}

/** Only expose pinned metrics. Never return checkout paths, profiles, raw findings or account totals. */
export function portfolioReview(store: PatchStore, id: string, root: string, now: Date) {
  const linked = store.portfolio.read(id);
  if (!linked?.rows.some(row => row.checkout === root)) throw new Error("PORTFOLIO_NOT_LINKED");
  const current = readPortfolioCollection(store, id, now);
  const { profile, window } = current.collection;
  const priorWindow = previousPortfolioWindow(window);
  const priorId = collectionId(profile, priorWindow);
  const previous = store.portfolio.read(priorId) ? readPortfolioCollection(store, priorId, now) : null;
  const evidence = digestEvidence(store, current, previous);
  const prior = new Map(previous?.report.repositories.filter(row => row.collectionState !== "duplicate")
    .map(row => [row.repository.toLowerCase(), row]));
  const ranked: { repository: string; deltaSeconds: number; newFindings: number; recurring: number }[] = [];
  const excluded: { repository: string; reason: string; previous: boolean }[] = [];
  const scope = JSON.stringify(current.report.comparison.collectionScope);
  for (const row of current.report.repositories) {
    const repository = row.repository === row.checkout ? "—" : row.repository;
    const old = prior.get(repository.toLowerCase());
    const gap = unavailable(row);
    const priorGap = !previous ? "PREVIOUS_COLLECTION_UNAVAILABLE" : !old ? "PREVIOUS_REPOSITORY_MISSING" : unavailable(old);
    if (gap || priorGap || !old) {
      excluded.push({ repository, reason: gap ?? priorGap ?? "PREVIOUS_REPOSITORY_MISSING", previous: !gap });
      continue;
    }
    const left = old.metrics?.observedRunnerSeconds.value, right = row.metrics?.observedRunnerSeconds.value;
    if (row.repositoryId !== old.repositoryId || row.analysisScope !== old.analysisScope ||
        scope !== JSON.stringify(previous?.report.comparison.collectionScope)) {
      excluded.push({ repository, reason: "COMPARISON_SCOPE_MISMATCH", previous: false });
    } else if (left == null || right == null) {
      excluded.push({ repository, reason: "METRIC_UNAVAILABLE", previous: left == null });
    } else {
      ranked.push({ repository, deltaSeconds: differenceSeconds(Number(right), Number(left)),
        newFindings: evidence.newFindings.filter(item => item.repository === repository).length,
        recurring: evidence.recurring.filter(item => item.repository === repository).length });
    }
  }
  ranked.sort((a, b) => b.deltaSeconds - a.deltaSeconds || b.newFindings - a.newFindings || a.repository.localeCompare(b.repository));
  return { id, window, priorWindow, asOf: now.toISOString(), ranked, excluded };
}
