import { freshUsage, isMonthlyUsage, type MonthlyUsage, type CsvUsage } from "../../shared/monthly-usage.ts";
import type { HistoryEvidence } from "../report/store.ts";
import type { BillingStore } from "./store.ts";
import { usageScope } from "./usage-cache.ts";

export interface RepositoryCosts {
  monthlyUsage?: MonthlyUsage;
  csvUsage?: CsvUsage;
}

/** Read-only selection. No account totals, configuration writes or new GitHub requests. */
export function repositoryCosts(store: BillingStore, evidence: HistoryEvidence, now: Date, enabled: boolean): RepositoryCosts {
  if (!enabled) return {};
  const { history, report, binding } = evidence;
  if (binding.bindingId !== report.bindingId || binding.repositoryFullName.toLowerCase() !== history.repositoryFullName.toLowerCase()) return {};
  const scope = usageScope(history);
  const month = now.toISOString().slice(0, 7);
  const current = scope && store.usage.read(scope, month);
  const monthlyUsage = [current, history.monthlyUsage].filter(isMonthlyUsage)
    .filter(u => u.month === month && Date.parse(u.collectedAt) <= now.getTime())
    .sort((a, b) => Date.parse(b.collectedAt) - Date.parse(a.collectedAt))[0];
  const result: RepositoryCosts = monthlyUsage ? { monthlyUsage } : {};
  if (!scope || (monthlyUsage && (monthlyUsage.status === "available" || monthlyUsage.status === "empty")
    && freshUsage(monthlyUsage, now))) return result;
  const csv = store.latestCsv(scope, report.reportId, now);
  if (csv && (monthlyUsage?.status !== "available" || (csv.to >= monthlyUsage.collectedAt.slice(0, 10)
    && Date.parse(csv.savedAt) >= Date.parse(monthlyUsage.collectedAt)))) result.csvUsage = csv;
  return result;
}
