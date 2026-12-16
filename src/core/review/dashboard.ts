import { timingReadiness } from "../analysis/measurement-confidence.ts";
import type { PatchStore } from "../patch/store.ts";
import { auditChanges } from "../analysis/regression.ts";
import { suggestChangeSamples, isVerifiedTimingSample } from "../analysis/change-samples.ts";
import { currentFindingReports, latestEvaluations } from "./findings.ts";
import type { RepositoryBinding } from "../contracts/schema.ts";

type Audit = ReturnType<typeof auditChanges>[number];
export function followUp(row: Audit, readiness?: "ready" | "collect") {
  const measure = "ci-diet measure --change " + row.changeId;
  if (row.review || row.state !== "maintained") return { stage: "review", command: "ci-diet review history" };
  if (row.outcome === "improved") return { stage: "monitor", command: measure + " --saved" };
  if (readiness === "collect") return { stage: "collect", command: "ci-diet sync --network" };
  return { stage: readiness ?? "check-samples", command: measure + " --suggest" };
}

export function dashboard(store: PatchStore, binding: RepositoryBinding, maxBytes: number, reconciliation?: string) {
  const id = binding.bindingId;
  const reports = currentFindingReports(store, id);
  const findings = new Set(reports.flatMap(r => r.findings.map(f => f.fingerprint)));
  const decisions = latestEvaluations(store.reviews.list(id));
  const audits = auditChanges(store, id, binding.workspaceRoot, maxBytes);
  const evidence = audits.some(row => !row.review && row.outcome !== "improved") ? store.readHistoryEvidence(id) : null;
  const changes = audits.map(row => {
    if (row.review || row.outcome === "improved" || row.state !== "maintained") return { ...row, ...followUp(row) };
    const applied = store.readChange(row.changeId);
    if (!applied || applied.bindingId !== id || applied.state !== "APPLIED") throw new Error("CHANGE_UPDATED");
    const samples = suggestChangeSamples(applied, evidence?.history ?? null, { historyReportId: evidence?.report.reportId });
    const { count, reason } = timingReadiness(samples.before.filter(isVerifiedTimingSample).map(r => r.headSha),
      samples.after.filter(isVerifiedTimingSample).map(r => r.headSha), samples.verified !== null);
    return { ...row, ...followUp(row, reason === null ? "ready" : "collect"), timingsPerPhase: count, readinessReason: reason };
  });
  let billing = null;
  if (reconciliation) {
    const record = store.billing.read(reconciliation);
    if (!record || !("model" in record) || record.scope.repository !== binding.repositoryFullName.toLowerCase()
      || !reports.some(report => report.reportId === record.model?.reportId)) throw new Error("BILLING_SCOPE_MISMATCH");
    billing = { id: reconciliation, matchedNetUsd: record.source.matched.netUsd, scope: record.scope };
  }
  const counts = { candidates: findings.size, reviewed: [...findings].filter(key => decisions.has(key)).length,
    applied: changes.length, measured: changes.filter(row => row.measuredAt).length,
    ready: changes.filter(row => row.stage === "ready").length, collect: changes.filter(row => row.stage === "collect").length,
    review: changes.filter(row => row.stage === "review").length, monitor: changes.filter(row => row.stage === "monitor").length };
  return { counts, changes, billing };
}
