import type { Attestation, Config, RepositoryBinding } from "../contracts/schema.ts";
import { PROPOSED_RETENTION_DAYS } from "../policy/constants.ts";
import { createLocalBinding } from "../scan/binding.ts";
import { discoverWorkflows } from "../scan/discover.ts";
import { runStaticScan } from "../scan/scan.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import { RULE_METADATA } from "../rules/registry.ts";
import type { PatchRule } from "./eligibility.ts";
import { buildRequestedPlan, type RequestedPlanResult } from "./request-plan.ts";
import type { PatchStore } from "./store.ts";
import type { FindingOrigin } from "../review/store.ts";
import { findFindingForRequest, targetReasons } from "./target.ts";

interface WorkspacePlanInput {
  readonly root: string;
  readonly rule: PatchRule;
  readonly workflowPath: string | null;
  readonly jobKey: string | null;
  readonly stepIndex: number | null;
  readonly minutes: number | null;
  readonly config: Config;
  readonly claims: Attestation["claims"];
  readonly issuedBy: Attestation["issuedBy"];
  readonly evidenceRef: string;
  readonly now: Date;
  readonly expectedFindingId?: string;
  readonly expectedReportId?: string;
  readonly expectedBindingId?: string;
}

type WorkspacePlanFailure = Extract<RequestedPlanResult, { ok: false }>;

type WorkspacePlanBlocker = WorkspacePlanFailure["blocker"] | "REPORT_REQUIRED" | "REPORT_CHANGED" | "WORKFLOW_REQUIRED"
  | "WORKFLOW_NOT_FOUND" | "WORKFLOW_TOO_LARGE" | "WORKFLOW_UNSUPPORTED" | "TARGET_REJECTED";

type WorkspacePlanResult =
  | (Extract<RequestedPlanResult, { ok: true }> & {
      readonly binding: RepositoryBinding;
      readonly reportId: string | null;
      readonly finding: FindingOrigin;
      readonly workflowPath: string;
      readonly text: string;
    })
  | (Omit<WorkspacePlanFailure, "blocker"> & { readonly blocker: WorkspacePlanBlocker; readonly workflowPath: string });

export function prepareWorkspacePlan(store: Pick<PatchStore, "findBindingByRoot" | "readHistoryEvidence" | "latestStaticReportForBinding">, input: WorkspacePlanInput): WorkspacePlanResult {
  const path = input.workflowPath?.replace(/\\/g, "/") ?? null;
  const rejected = (blocker: WorkspacePlanBlocker, workflowPath = path ?? "", reasons: readonly string[] = [blocker]): WorkspacePlanResult =>
    ({ ok: false, blocker, workflowPath, reasons, edits: [] });
  const maxWorkflowBytes = input.config.storage.workflowMaxBytes;
  const generatedAt = input.now.toISOString();
  const cacheScan = input.rule === "CD006" ? runStaticScan({ workspaceRoot: input.root, enabledRules: ["CD006"], maxWorkflowBytes, generatedAt }) : null;
  const current = cacheScan?.binding ?? store.findBindingByRoot(input.root) ?? createLocalBinding(input.root, generatedAt).binding;
  const evidence = cacheScan === null ? store.readHistoryEvidence(current.bindingId) : null;
  const binding = evidence?.binding ?? current;
  if (input.expectedBindingId !== undefined && binding.bindingId !== input.expectedBindingId) return rejected("REPORT_CHANGED");
  const history = evidence?.history ?? null;
  const report = cacheScan?.report ?? evidence?.report ?? store.latestStaticReportForBinding(binding.bindingId);
  if (report === null) return rejected("REPORT_REQUIRED");
  if (cacheScan === null && input.expectedReportId !== undefined && report.reportId !== input.expectedReportId) return rejected("REPORT_CHANGED");

  const discovery = cacheScan ?? discoverWorkflows(binding.workspaceRoot, { maxBytes: maxWorkflowBytes });
  const files = "files" in discovery ? discovery.files : discovery.workflows;
  const candidates = report.findings.filter((finding) => finding.ruleId === input.rule);
  const candidatePaths = [...new Set(candidates.map((finding) => finding.workflowPath))];
  const workflowPath = path ?? (candidatePaths.length === 1 ? candidatePaths[0]! : files.length === 1 ? files[0]!.path : null);
  if (discovery.skipped.some((file) => file.reason === "WORKFLOW_TOO_LARGE" && (file.path === workflowPath || workflowPath === null && files.length === 0))) {
    return rejected("WORKFLOW_TOO_LARGE", workflowPath ?? "");
  }
  if (workflowPath === null) return rejected("WORKFLOW_REQUIRED");
  const file = files.find((entry) => entry.path === workflowPath);
  if (file === undefined) return rejected("WORKFLOW_NOT_FOUND", workflowPath);
  const workflow = cacheScan?.workflows.find((entry) => entry.path === workflowPath) ?? parseWorkflow(file.path, file.text);
  if (workflow.parseError !== null || workflow.unsupported.length > 0) return rejected("WORKFLOW_UNSUPPORTED", workflowPath);

  const request = { rule: input.rule, jobKey: input.jobKey, minutes: input.minutes,
    stepIndex: input.rule === "CD006" || input.rule === "CD008" ? input.stepIndex : null, retentionDays: PROPOSED_RETENTION_DAYS };
  const finding = findFindingForRequest(candidates.filter((candidate) => candidate.workflowPath === workflowPath
    && (input.expectedFindingId === undefined || candidate.findingId === input.expectedFindingId)), request);
  if (finding === null) {
    if (input.expectedFindingId !== undefined) return rejected("REPORT_CHANGED", workflowPath);
    return input.rule !== "CD006" && history === null
      ? rejected("HISTORY_REQUIRED", workflowPath)
      : rejected("TARGET_REJECTED", workflowPath, ["FINDING_NOT_FOUND"]);
  }
  const problems = targetReasons({ finding, request, history, workflowText: file.text, workflow });
  if (problems.length > 0) return rejected("TARGET_REJECTED", workflowPath, problems);

  const result = buildRequestedPlan({ ...request, binding, workflow, text: file.text, finding,
    allowedRules: input.config.apply.allowedRules, coverage: report.coverage, history, claims: input.claims,
    issuedBy: input.issuedBy, evidenceRef: input.evidenceRef, now: input.now,
    policyMaxAgeSeconds: input.config.apply.policyMaxAgeSeconds,
    attestationTtlSeconds: input.config.apply.attestationMaxAgeDays * 24 * 60 * 60 });
  if (!result.ok) return { ...result, workflowPath };
  return { ...result, binding, reportId: cacheScan === null ? report.reportId : null, workflowPath, text: file.text,
    finding: { bindingId: binding.bindingId, findingId: finding.findingId, fingerprint: finding.fingerprint } };
}

export function savePreparedPlan(store: Pick<PatchStore, "saveBinding" | "saveAttestation" | "savePlanIfAbsent">, prepared: Extract<WorkspacePlanResult, { ok: true }>) {
  if (prepared.reportId === null) store.saveBinding(prepared.binding);
  store.saveAttestation(prepared.attestation);
  const patchVersions = Object.fromEntries(prepared.plan.payload.ruleIds.map(id => [id, RULE_METADATA[id].patch.version]));
  return store.savePlanIfAbsent(prepared.plan, { patchVersions, coverageWriteAllowed: true, reportId: prepared.reportId, finding: prepared.finding });
}
