import { digestOf, sha256Hex } from "../../shared/cdj1.ts";
import type { HistoryBundle } from "../history/model.ts";
import type { AnalysisReport } from "../contracts/schema.ts";

/** Shared by static and history reports: source hashes alone omit result changes. */
export function reportIdFor(content: Omit<AnalysisReport, "reportId">): string {
  // JSON preserves valid fractional metrics; CDJ1 accepts only integer numbers.
  return "r_" + sha256Hex(JSON.stringify(content)).slice(0, 24);
}

const HISTORY_PREFIX = "history:";

export function reportMode(report: AnalysisReport): "static" | "history" {
  return report.normalizedInputs.sourceRefs.some(ref => ref.startsWith(HISTORY_PREFIX)) ? "history" : "static";
}

export function historyIdentity(history: HistoryBundle) {
  return {
    source: HISTORY_PREFIX + history.repositoryFullName + "@" + history.requestedFrom + ".." + history.requestedTo,
    runHash: digestOf({ history: history.runs.map(run => run.runId).sort() }),
  };
}

export function matchesHistoryIdentity(report: AnalysisReport, identity: ReturnType<typeof historyIdentity>): boolean {
  return report.normalizedInputs.sourceRefs.includes(identity.source) && report.inputHashes.includes(identity.runHash);
}
