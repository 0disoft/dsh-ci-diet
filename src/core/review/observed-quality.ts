import { retries } from "../rules/cd010.ts";
import { cacheCandidates } from "../rules/cd009.ts";
import { emptyVerdicts, qualitySummary } from "./quality-policy.ts";
import type { PatchStore } from "../patch/store.ts";
import { currentFindingReports, latestEvaluations } from "./findings.ts";

// Keep observed candidates distinct from supplemental re-evaluations.
export function observedQuality(store: PatchStore, bindingId: string, latest: ReturnType<typeof latestEvaluations>) {
  const history = store.readLatestHistory(bindingId);
  const rows = [...(history ? retries(history).rows : []),...currentFindingReports(store, bindingId).flatMap(report => report.findings),
    ...cacheCandidates(store, bindingId).rows.filter(r => r.reviewable)];
  const groups = new Map<string, ReturnType<typeof emptyVerdicts>>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.fingerprint)) continue;
    seen.add(row.fingerprint);
    const key = row.ruleId + "@" + row.ruleVersion;
    const counts = groups.get(key) ?? emptyVerdicts();
    const record = latest.get(row.fingerprint);
    counts[record?.workflowHash === row.workflowHash && record.ruleId === row.ruleId ? record.evaluation.verdict : "unreviewed"]++;
    groups.set(key, counts);
  }
  return Array.from(groups, ([rule, verdicts]) => ({ rule, verdicts, ...qualitySummary(verdicts) }));
}
