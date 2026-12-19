import { lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AnalysisReport, AppliedChange, Finding, RepositoryBinding } from "../contracts/schema.ts";
import { resolveWorkflowFile } from "../patch/apply.ts";
import type { PatchStore, StoredPlan } from "../patch/store.ts";
import { findingOrigin, type FindingOrigin, type FindingReviewRecord } from "./store.ts";

export type WorkflowSourceReader = ReturnType<typeof workflowSourceReader>;

/** Memoize checkout reads within an operation so plans and suppressions use the same bytes. */
export function workflowSourceReader(binding: RepositoryBinding, maxBytes: number) {
  const sources = new Map<string, { text: string; hash: string } | null>();
  return (path: string) => {
    if (!sources.has(path)) {
      let source = null;
      try {
        const file = resolveWorkflowFile(binding, path);
        const stat = lstatSync(file);
        if (stat.isFile() && (maxBytes === 0 || stat.size <= maxBytes)) {
          const bytes = readFileSync(file);
          source = { text: bytes.toString("utf8"), hash: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
        }
      } catch {
        // An unavailable source cannot verify a suppression or a plan preview.
      }
      sources.set(path, source);
    }
    return sources.get(path) ?? null;
  };
}

export function currentFindingReports(store: Pick<PatchStore, "latestStaticReportForBinding"> & {
  reports: Pick<PatchStore["reports"], "currentHistoryReportForBinding">;
}, bindingId: string, history = store.reports.currentHistoryReportForBinding(bindingId)): AnalysisReport[] {
  return [history, store.latestStaticReportForBinding(bindingId)]
    .filter((report): report is AnalysisReport => report !== null && report.bindingId === bindingId);
}

export function latestEvaluations(records: readonly FindingReviewRecord[]): ReadonlyMap<string, FindingReviewRecord> {
  const latest = new Map<string, FindingReviewRecord>();
  for (const record of records) latest.set(record.evaluation.fingerprint, record);
  return latest;
}

export function findingReview(finding: Finding, latest: ReadonlyMap<string, FindingReviewRecord>, now: Date, readSource: WorkflowSourceReader) {
  const record = latest.get(finding.fingerprint);
  if (record === undefined || record.evaluation.findingId !== finding.findingId || record.workflowHash !== finding.workflowHash
    || record.workflowPath !== finding.workflowPath || record.ruleId !== finding.ruleId) return { record: null, suppression: null };
  const suppression = record.suppression;
  const status = suppression === null ? null : now.getTime() >= Date.parse(suppression.expiresAt) ? "expired"
    : now.getTime() < Date.parse(suppression.createdAt) || readSource(finding.workflowPath)?.hash !== finding.workflowHash ? "source-changed"
      : "active";
  return { record, suppression: status };
}

export function findingLifecycle(store: Pick<PatchStore, "readMeasurement" | "readPlanFinding">, bindingId: string, plans: readonly StoredPlan[], changes: readonly AppliedChange[],
  measuredAt = (changeId: string) => store.readMeasurement(changeId)?.measuredAt ?? null) {
  const links = new Map<string, { planIds: string[]; changes: { changeId: string; state: string; measuredAt: string | null }[] }>();
  const origins = new Map<string, FindingOrigin | null>();
  const forOrigin = (origin: FindingOrigin) => {
    const link = links.get(origin.fingerprint) ?? { planIds: [], changes: [] };
    links.set(origin.fingerprint, link);
    return link;
  };
  for (const { plan, meta } of plans) {
    if (plan.payload.bindingId !== bindingId) continue;
    const origin = findingOrigin(meta.finding, bindingId);
    origins.set(plan.planId, origin);
    if (origin !== null) forOrigin(origin).planIds.push(plan.planId);
  }
  for (const change of changes) {
    if (change.bindingId !== bindingId) continue;
    const origin = origins.has(change.planId) ? origins.get(change.planId) : store.readPlanFinding(change.planId, bindingId);
    if (origin != null) forOrigin(origin).changes.push({
      changeId: change.changeId, state: change.state, measuredAt: measuredAt(change.changeId),
    });
  }
  return links;
}

export function recordFindingReview(store: { reviews: Pick<PatchStore["reviews"], "record"> }, binding: RepositoryBinding,
  report: Pick<AnalysisReport, "reportId" | "bindingId" | "provenance" | "findings"> | undefined,
  input: Pick<Parameters<PatchStore["reviews"]["record"]>[0], "source" | "verdict" | "reason" | "suppressDays" | "now"> & {
    readonly reportId: string; readonly findingId: string; readonly maxWorkflowBytes: number;
  }) {
  if (report?.reportId !== input.reportId || report.bindingId !== binding.bindingId) throw new Error("REPORT_CHANGED");
  const finding = report.findings.find((entry) => entry.findingId === input.findingId);
  if (finding === undefined) throw new Error("FINDING_NOT_FOUND");
  if (input.suppressDays !== undefined && workflowSourceReader(binding, input.maxWorkflowBytes)(finding.workflowPath)?.hash !== finding.workflowHash) {
    throw new Error("FINDING_SOURCE_CHANGED");
  }
  return store.reviews.record({ ...input, bindingId: binding.bindingId, finding, provenance: report.provenance });
}
