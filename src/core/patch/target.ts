import type { Finding } from "../contracts/schema.ts";
import type { HistoryBundle } from "../history/model.ts";
import { cd005Recommendations } from "../rules/cd005.ts";
import { PROPOSED_RETENTION_DAYS } from "../rules/cd008.ts";
import { ruleFindingTarget } from "../rules/types.ts";
import { sourceHashOf } from "./plan.ts";
import type { PatchRule } from "./eligibility.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";

const UPLOAD_ARTIFACT = /^actions\/upload-artifact@/i;
const TIMEOUT_REF = /^([^.]+)\.timeout-minutes$/;
const STEP_REF = /^([^.]+)\.steps\[(\d+)\]$/;

/** The job and step a finding actually measured. CD001 targets runs, not a job. */
export interface FindingTarget {
  readonly jobKey: string | null;
  readonly stepIndex: number | null;
}

/** What the operator asked the planner to write. */
export interface PlanRequest {
  readonly rule: PatchRule;
  readonly jobKey: string | null;
  readonly stepIndex: number | null;
  readonly minutes: number | null;
  readonly retentionDays: number;
}

/** Saved reports predate live source anchors and use their evidence references. */
export function findingTarget(finding: Finding): FindingTarget | null {
  if (finding.ruleId === "CD001") return { jobKey: null, stepIndex: null };
  const live = ruleFindingTarget(finding);
  if (live?.ruleId === "CD005") return { jobKey: live.jobKey, stepIndex: null };
  if (live?.ruleId === "CD006" || live?.ruleId === "CD008") return { jobKey: live.jobKey, stepIndex: live.stepIndex };
  const pattern = finding.ruleId === "CD005" ? TIMEOUT_REF
    : finding.ruleId === "CD006" || finding.ruleId === "CD008" ? STEP_REF : null;
  if (pattern === null) return null;
  const prefix = "workflow:" + finding.workflowPath + "#jobs.";
  for (const ref of finding.evidenceRefs) {
    if (!ref.startsWith(prefix)) continue;
    const match = pattern.exec(ref.slice(prefix.length));
    if (match === null) continue;
    const stepIndex = match[2] === undefined ? null : Number(match[2]);
    if (stepIndex === null || Number.isSafeInteger(stepIndex)) return { jobKey: match[1]!, stepIndex };
  }
  return null;
}

/** A candidate finding whose measured target equals the requested job and step. */
export function findFindingForRequest(
  findings: readonly Finding[],
  request: PlanRequest,
): Finding | null {
  for (const finding of findings) {
    if (finding.ruleId !== request.rule) continue;
    const target = findingTarget(finding);
    if (target === null) continue;
    if (target.jobKey !== request.jobKey) continue;
    if ((target.stepIndex ?? null) !== (request.stepIndex ?? null)) continue;
    return finding;
  }
  return null;
}

export interface TargetInput {
  readonly finding: Finding;
  readonly request: PlanRequest;
  readonly history: HistoryBundle | null;
  readonly workflowText: string;
  readonly workflow: WorkflowDefinition;
}

/**
 * Reasons the requested edit cannot be justified by this finding. An empty
 * list means the value came from the evidence the finding was built from.
 */
export function targetReasons(input: TargetInput): string[] {
  const reasons: string[] = [];
  const { finding, request } = input;
  if (finding.workflowHash !== sourceHashOf(input.workflowText)) reasons.push("WORKFLOW_HASH_MISMATCH");
  const target = findingTarget(finding);
  if (target === null) return ["TARGET_NOT_RECORDED", ...reasons];

  if (request.rule === "CD001") {
    if (request.jobKey !== null || request.stepIndex !== null) reasons.push("TARGET_NOT_APPLICABLE");
    const history = input.history;
    if (history !== null) {
      const refs = finding.evidenceRefs.filter((ref) => /^run:[0-9]+$/.test(ref));
      const runs = refs.map((ref) => history.runs.find((run) => run.runId === ref.slice(4)));
      const [before, after] = runs.map((run) => run?.definitionEvidence);
      if (refs.length !== 2 || runs.some((run) => run?.workflowPath !== finding.workflowPath || run.definitionResolution !== "resolved")
        || runs[0]?.definition?.sha256 !== finding.workflowHash || before === undefined || after === undefined
        || before.kind === "commit" || after.kind === "commit" || before.pull.number !== after.pull.number
        || before.pull.headSha === after.pull.headSha || before.pull.baseBranch === null || before.pull.baseBranch !== after.pull.baseBranch
        || before.pull.baseBranch !== history.protection?.defaultBranch) reasons.push("PR_WORKFLOW_EVIDENCE_UNVERIFIED");
    }
    return reasons;
  }

  if (target.jobKey !== request.jobKey) reasons.push("TARGET_NOT_ON_FINDING");

  if (request.rule === "CD005") {
    if (request.jobKey === null) return [...reasons, "TARGET_REQUIRED"];
    if (request.minutes === null) return [...reasons, "MINUTES_REQUIRED"];
    if (input.history === null) return [...reasons, "HISTORY_NOT_SYNCED"];
    const evidence = cd005Recommendations(input.history, finding.workflowPath, finding.workflowHash, request.jobKey);
    if (evidence.length === 0) return [...reasons, "EVIDENCE_NOT_FOUND"];
    if (!evidence.some((entry) => entry.recommendedMinutes === request.minutes)) reasons.push("MINUTES_NOT_FROM_EVIDENCE");
    return reasons;
  }

  if (request.stepIndex === null) return [...reasons, "TARGET_REQUIRED"];
  if (target.stepIndex !== request.stepIndex) reasons.push("TARGET_NOT_ON_FINDING");
  if (request.rule === "CD006") {
    if (request.jobKey === null || input.workflow.jobs.find((job) => job.key === request.jobKey)?.steps[request.stepIndex] === undefined) reasons.push("NPM_CACHE_PREREQUISITES_MISSING");
    return reasons;
  }
  if (request.retentionDays !== PROPOSED_RETENTION_DAYS) return [...reasons, "RETENTION_NOT_FROM_EVIDENCE"];
  const job = input.workflow.jobs.find((candidate) => candidate.key === request.jobKey);
  const step = job?.steps[request.stepIndex];
  if (job === undefined || step === undefined) return [...reasons, "STEP_NOT_FOUND"];
  if (step.uses === null || !UPLOAD_ARTIFACT.test(step.uses)) reasons.push("STEP_NOT_UPLOAD_ARTIFACT");
  return reasons;
}
