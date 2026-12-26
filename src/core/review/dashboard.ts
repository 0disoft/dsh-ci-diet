import type { ChangeEffect } from "../analysis/change-effect.ts";
import { scopeKey } from "../analysis/change-transition.ts";
import { prioritize } from "../analysis/priorities.ts";
import { findingReview, workflowSourceReader } from "./findings.ts";
import type { Goal } from "../../shared/goals.ts";
import { MIN_TIMINGS, timingReadiness } from "../analysis/measurement-confidence.ts";
import { DEFAULT_CONFIG } from "../data/default-config.ts";
import { approvalExpiryMs } from "../patch/approval.ts";
import { storedPlanRulesAllowed } from "../patch/eligibility.ts";
import type { PatchStore } from "../patch/store.ts";
import { inspectChanges, type auditChanges } from "../analysis/regression.ts";
import { sampleIndex, suggestChangeSamples, isVerifiedTimingSample, type VerifiedSelection } from "../analysis/change-samples.ts";
import { currentFindingReports, latestEvaluations } from "./findings.ts";
import type { RepositoryBinding } from "../contracts/schema.ts";

type Audit = ReturnType<typeof auditChanges>[number];
export function followUp(row: Audit) {
  const measure = "ci-diet measure --change " + row.changeId;
  if (row.review || row.state !== "maintained") return { stage: "review", command: "ci-diet review history" };
  if (row.outcome === "improved") return { stage: "monitor", command: measure + " --saved" };
  return { stage: "check-samples", command: measure + " --suggest" };
}

/** Compare actual timing samples, not proposal IDs which also change on a history refresh. */
export function measurementTask(previous: ChangeEffect | undefined, proposal: VerifiedSelection | null, degraded: boolean) {
  const before = proposal?.before.filter(isVerifiedTimingSample) ?? [];
  const after = proposal?.after.filter(isVerifiedTimingSample) ?? [];
  const { count, reason } = timingReadiness(before.map(r => r.headSha), after.map(r => r.headSha), !!proposal);
  const result = (stage: "ready" | "collect" | "review" | "monitor" | "remeasure", readinessReason: string | null) =>
    ({ stage, readinessReason, timingsPerPhase: count, degraded });
  if (previous?.selection === "manual") return result("review", "MANUAL");
  if (previous?.comparisonStatus === "blocked") return result("review", "COMPARISON_BLOCKED");
  if (!proposal || reason) return result(degraded ? "review" : "collect", reason);
  if (!previous) return result("ready", null);
  const prior = previous.verified;
  if (!prior) return result("review", "TRANSITION_REQUIRED");
  if (prior.jobDigest !== proposal.jobDigest || scopeKey(prior.transition.scope) !== scopeKey(proposal.transition.scope)) {
    return result("review", "SCOPE_CHANGED");
  }
  const added = (["before", "after"] as const).some(phase =>
    proposal[phase].some(run => isVerifiedTimingSample(run) && !previous[phase].timingRunIds.includes(run.id)));
  if (Date.parse(proposal.transition.historyThrough) < Date.parse(prior.transition.historyThrough)) {
    return result(degraded ? "review" : "monitor", "OLDER_HISTORY");
  }
  if (added) return result("remeasure", "NEW_SAMPLES");
  if (before.length !== previous.before.timingRunIds.length || after.length !== previous.after.timingRunIds.length) {
    return result(degraded ? "review" : "monitor", "NO_NEW_TIMINGS");
  }
  return result(degraded ? "review" : "monitor", "UNCHANGED");
}

export function dashboard(store: PatchStore, binding: RepositoryBinding, maxBytes: number, reconciliation?: string, goal: Goal = "cost", now = new Date(), apply = DEFAULT_CONFIG.apply) {
  const id = binding.bindingId;
  const reports = currentFindingReports(store, id);
  const findings = new Set(reports.flatMap(r => r.findings.map(f => f.fingerprint)));
  const decisions = latestEvaluations(store.reviews.list(id));
  const audits = inspectChanges(store, id, binding.workspaceRoot, maxBytes);
  const sampleSource = () => {
    const evidence = store.readHistoryEvidence(id);
    return { history: evidence?.history ?? null, index: evidence ? sampleIndex(evidence.history) : undefined,
      historyReportId: evidence?.report.reportId };
  };
  let source: ReturnType<typeof sampleSource> | undefined;
  const changes = Array.from(audits, ({ audit: row, change, measurement }) => {
    const degraded = row.timing?.degraded === true;
    if (row.state !== "maintained") return { ...row, ...followUp(row), degraded,
      readinessReason: "WORKFLOW_CHANGED", timingsPerPhase: null };
    const current = store.readChange(change.changeId);
    if (!current || current.bindingId !== id || current.state !== "APPLIED" || current.updatedAt !== change.updatedAt
      || current.planDigest !== change.planDigest) throw new Error("CHANGE_UPDATED");
    source ??= sampleSource();
    const samples = suggestChangeSamples(change, source.history, source);
    const task = measurementTask(measurement?.effect, samples.verified, degraded);
    if (task.readinessReason === "SEVEN_TIMINGS_PER_PHASE_REQUIRED" &&
      samples.duplicateTimingPhases?.some(phase => samples[phase].filter(isVerifiedTimingSample).length < MIN_TIMINGS)) {
      task.readinessReason = "DISTINCT_COMMITS_REQUIRED";
    }
    if (row.outcome === "improved" && task.stage === "collect") task.stage = "monitor";
    if (row.outcome === "slower" && task.stage !== "remeasure") task.stage = "review";
    const measure = "ci-diet measure --change " + row.changeId;
    const command = task.stage === "collect" ? "ci-diet sync --network"
      : measure + (task.stage === "monitor" || task.stage === "review" ? " --saved" : " --suggest");
    return { ...row, ...task, command };
  });
  let billing = null;
  if (reconciliation) {
    const record = store.billing.read(reconciliation);
    if (!record || !("model" in record) || record.scope.repository !== binding.repositoryFullName.toLowerCase()
      || !reports.some(report => report.reportId === record.model?.reportId)) throw new Error("BILLING_SCOPE_MISMATCH");
    billing = { id: reconciliation, matchedNetUsd: record.source.matched.netUsd, scope: record.scope };
  }
  const read = workflowSourceReader(binding, maxBytes);
  const seen = new Set<string>();
  let reviewed = 0, deferred = 0;
  const pending = reports.flatMap(report => prioritize(report, goal).flatMap(({ finding }) => {
    if (seen.has(finding.fingerprint)) return [];
    seen.add(finding.fingerprint);
    const { record, suppression } = findingReview(finding, decisions, now, read);
    if (record && record.evaluation.verdict !== "deferred") { reviewed++; return []; }
    if (record) deferred++;
    if (suppression === "active") return [];
    return [{ stage: "candidates", id: finding.findingId, reportId: report.reportId, file: finding.workflowPath,
      command: "ci-diet review list --goal " + goal, rule: finding.ruleId }];
  }));
  const used = new Set(store.changesForBinding(id).filter(row => row.state !== "NOT_APPLIED").map(row => row.planId));
  const approvals = store.plansForBinding(id).flatMap(stored => {
    const { plan, meta } = stored;
    const { payload } = plan;
    if (used.has(plan.planId) || payload.blockers.length
      || !(Date.parse(payload.expiresAt) > now.getTime()) || plan.provenance !== "observed"
      || !meta.coverageWriteAllowed || !storedPlanRulesAllowed(stored, apply.allowedRules)) return [];
    if (plan.status.state === "approved") {
      const nonce = store.readNonce(plan.planId);
      if (!nonce || nonce.planDigest !== plan.planDigest || nonce.nonceId !== plan.status.approvalNonceId
        || now.getTime() < approvalExpiryMs(Date.parse(nonce.createdAt), apply.approvalTtlSeconds)) return [];
    }
    if (read(payload.workflowPath)?.hash !== payload.sourceHash) return [];
    return [{ stage: "approvals", id: plan.planId, file: payload.workflowPath, command: "ci-diet plans" }];
  });
  const tasks = ["review","remeasure","ready","collect"].flatMap(stage => changes.filter(row => row.stage === stage)
    .map(row => ({ stage, id: row.changeId, file: row.file, command: row.command,
      reason: row.readinessReason, timingsPerPhase: row.timingsPerPhase, degraded: row.degraded,
      outcome: row.outcome, measuredAt: row.measuredAt })));
  const counts = { candidates: findings.size, reviewed, deferred, approvals: approvals.length,
    applied: changes.length, measured: changes.filter(row => row.measuredAt).length,
    remeasure: changes.filter(row => row.stage === "remeasure").length,
    ready: changes.filter(row => row.stage === "ready").length, collect: changes.filter(row => row.stage === "collect").length,
    review: changes.filter(row => row.stage === "review").length, monitor: changes.filter(row => row.stage === "monitor").length };
  return { counts, changes, billing, tasks: [...tasks, ...approvals, ...pending] };
}
