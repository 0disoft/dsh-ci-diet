import type { AppliedChange } from "../../core/contracts/schema.ts";
import { measureChangeEffect, sampleMetadataMatches, type ChangeEffectRun } from "../../core/analysis/change-effect.ts";
import type { MeasurementSelection } from "../../core/analysis/change-effect.ts";
import { MAX_PHASE_SAMPLES, selectionMatchesIds, type VerifiedSelection } from "../../core/analysis/change-samples.ts";
import { isMeasurementEvent, sampleFitsTransition, scopeKey, scopeOfRun, transitionMatchesChange, type SamplePhase } from "../../core/analysis/change-transition.ts";
import { parseHistoryInstant } from "../../core/history/window.ts";
import { attributeMeasurementJobs } from "../../core/analysis/measurement-jobs.ts";
import { parseWorkflow } from "../../core/workflow/parse.ts";
import type { WorkflowDefinition } from "../../core/workflow/model.ts";
import { RequestBudget } from "./budget.ts";
import { GitHubError } from "./errors.ts";
import { contentsSegments, ownerRepoPath } from "./endpoints.ts";
import { GhTransport, type GhRunner } from "./transport.ts";
import { collectAttemptJobs } from "./run-observation.ts";
import { commitParentShas, readLocalWorkflowCalls, resolveWorkflowEvidence, splitWorkflowRef } from "./workflow-evidence.ts";

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_RUN_DATA");
  return value as Record<string, unknown>;
}

/** At most 40 selected runs. All requests use the existing read-only allowlist. */
export async function collectChangeEffect(repository: string, change: AppliedChange,
  beforeIds: readonly number[], afterIds: readonly number[], options: { runner?: GhRunner; signal?: AbortSignal; selection?: MeasurementSelection;
    expectedAttempts?: ReadonlyMap<number, number>; verified?: VerifiedSelection } = {}) {
  const parts = repository.split("/");
  const ids = [...beforeIds, ...afterIds];
  if (parts.length !== 2 || beforeIds.length < 1 || afterIds.length < 1 || beforeIds.length > MAX_PHASE_SAMPLES || afterIds.length > MAX_PHASE_SAMPLES
    || new Set(ids).size !== ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error("INVALID_RUN_SELECTION");
  if (change.state !== "APPLIED") throw new Error("CHANGE_NOT_APPLIED");
  const verified = options.verified;
  if (options.selection === "recommended" && verified === undefined) throw new Error("CHANGE_TRANSITION_UNVERIFIED");
  if (verified !== undefined && (!selectionMatchesIds(verified, beforeIds, afterIds) || !transitionMatchesChange(verified.transition, change))) {
    throw new Error("MEASUREMENT_SUGGESTION_CHANGED");
  }
  const base = ownerRepoPath(parts[0]!, parts[1]!);
  const transport = new GhTransport({ budget: new RequestBudget({ discovery: 6 * MAX_PHASE_SAMPLES, definitions: 4 * MAX_PHASE_SAMPLES, jobs: 20 * MAX_PHASE_SAMPLES, policyAndFiles: 0 }),
    retries: 0, timeoutMs: 15_000, maxRetryWaitMs: 0, ...options });
  const definitions = new Map<string, Promise<WorkflowDefinition>>();
  const readDefinition = (workflowPath: string, ref: string): Promise<WorkflowDefinition> => {
    const key = JSON.stringify([workflowPath, ref]);
    const cached = definitions.get(key);
    if (cached !== undefined) return cached;
    const reading = (async () => {
      const file = record((await transport.get({ path: base + "/contents/" + contentsSegments(workflowPath), query: { ref } }, "definitions")).body);
      if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string" || file.content.length > 3 * 1024 * 1024) throw new Error("WORKFLOW_CONTENT_UNAVAILABLE");
      const bytes = Buffer.from(file.content, "base64"), text = bytes.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("WORKFLOW_NOT_UTF8");
      return parseWorkflow(workflowPath, text);
    })();
    definitions.set(key, reading);
    return reading;
  };
  let scope: string | null = null;
  const collect = async (runIds: readonly number[], phase: SamplePhase): Promise<ChangeEffectRun[]> => {
    const expectedHash = change[phase].hash;
    const result: ChangeEffectRun[] = [];
    for (const [index, id] of runIds.entries()) {
      const path = base + "/actions/runs/" + id;
      const run = record((await transport.get({ path }, "discovery")).body);
      const runRepository = record(run.repository);
      if (run.id !== id || typeof runRepository.full_name !== "string" || runRepository.full_name.toLowerCase() !== repository.toLowerCase()
        || typeof run.path !== "string" || typeof run.head_branch !== "string" || run.head_branch === ""
        || (run.path !== change.workflowPath && splitWorkflowRef(run.path, run.head_branch) !== change.workflowPath)
        || run.status !== "completed"
        || !Number.isSafeInteger(run.run_attempt) || (run.run_attempt as number) < 1
        || typeof run.conclusion !== "string" || typeof run.head_sha !== "string" || !/^[0-9a-f]{40}$/i.test(run.head_sha)) throw new Error("RUN_IDENTITY_MISMATCH");
      const expected = verified?.[phase][index];
      if ((options.expectedAttempts !== undefined && options.expectedAttempts.get(id) !== run.run_attempt)
        || (expected !== undefined && expected.attempt !== run.run_attempt)) {
        throw new Error("RUN_ATTEMPT_CHANGED_SINCE_SUGGESTION:" + id);
      }
      if (!isMeasurementEvent(run.event)) throw new Error("WORKFLOW_REF_UNVERIFIABLE");
      const evidence = await resolveWorkflowEvidence({
        event: run.event, headSha: run.head_sha, repositoryId: runRepository.id, pullRequests: run.pull_requests,
      }, async (sha) => (await readDefinition(change.workflowPath, sha)).sha256, async (sha) => commitParentShas(sha,
        (await transport.get({ path: base + "/git/commits/" + sha }, "discovery")).body));
      const definitionRefs = evidence.refs;
      const runScope = scopeOfRun(run.head_branch, run.event, evidence);
      if (runScope === null) throw new Error("WORKFLOW_REF_UNVERIFIABLE");
      const key = scopeKey(runScope);
      if (scope !== null && scope !== key) throw new Error("DIFFERENT_BRANCH_OR_EVENT");
      scope = key;
      const createdAt = typeof run.created_at === "string" ? parseHistoryInstant(run.created_at) : null;
      const facts = { id, attempt: run.run_attempt as number, conclusion: run.conclusion, createdAt, headSha: run.head_sha };
      if (verified !== undefined && (expected === undefined || !sampleMetadataMatches(expected, facts)
        || !sampleFitsTransition(phase, createdAt, runScope, verified.transition))) throw new Error("MEASUREMENT_SAMPLE_CHANGED:" + id);
      const root = await readDefinition(change.workflowPath, definitionRefs[definitionRefs.length - 1]!);
      const hash = root.sha256;
      if (hash !== expectedHash) throw new Error("WORKFLOW_HASH_MISMATCH:" + id);
      const definition = run.conclusion === "success" ? await readLocalWorkflowCalls(root, evidence, readDefinition, (_path, error) => {
        options.signal?.throwIfAborted();
        if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
      }) : root;
      // The same metadata guards cover definition and job collection. Do not
      // nest another complete observation collector with two more metadata GETs.
      const collected = run.conclusion === "success" ? attributeMeasurementJobs(definition,
        await collectAttemptJobs(base, id, run.run_attempt as number, transport,
          { includeStepConclusions: true, includeTiming: true }), definitionRefs) : null;
      const observation = collected === null ? null : {
        id, attempt: run.run_attempt as number, repository: runRepository.full_name,
        workflow: change.workflowPath, branch: run.head_branch, event: run.event, sha: run.head_sha,
        jobs: collected.jobs, timing: {
          startedAt: typeof run.run_started_at === "string" ? parseHistoryInstant(run.run_started_at) : null,
          graph: collected.timingGraph,
        },
      };
      const check = record((await transport.get({ path }, "discovery")).body);
      if (check.id !== run.id || check.path !== run.path || record(check.repository).full_name !== runRepository.full_name
        || check.run_attempt !== run.run_attempt || check.head_sha !== run.head_sha || check.status !== run.status || check.conclusion !== run.conclusion
        || check.event !== run.event || check.head_branch !== run.head_branch || check.created_at !== run.created_at
        || check.run_started_at !== run.run_started_at
        || record(check.repository).id !== runRepository.id
        || JSON.stringify(check.pull_requests) !== JSON.stringify(run.pull_requests)) throw new Error("RUN_CHANGED_DURING_COLLECTION");
      result.push({ ...facts, scope: runScope, workflowHash: hash, definitionRefs, observation });
    }
    return result;
  };
  const before = await collect(beforeIds, "before");
  const after = await collect(afterIds, "after");
  return measureChangeEffect(change, before, after, options.selection, verified ?? null);
}
