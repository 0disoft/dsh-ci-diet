import type { WorkflowDefinitionEvidence } from "../../core/history/model.ts";
import { isAnalyzable, type WorkflowDefinition } from "../../core/workflow/model.ts";
import { localWorkflowCallPath, MAX_CALLED_FILES, MAX_CALL_DEPTH } from "../../core/workflow/reusable.ts";

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function commitParentShas(sha: string, payload: unknown): readonly string[] | null {
  const commit = object(payload);
  if (commit?.sha !== sha || !Array.isArray(commit.parents)) return null;
  const parents = commit.parents.map((parent) => object(parent)?.sha);
  return parents.every(isCommitSha) ? parents : null;
}

interface RunReference {
  readonly event: unknown;
  readonly headSha: unknown;
  readonly repositoryId: unknown;
  readonly pullRequests: unknown;
}

/** Prove which immutable workflow bytes GitHub could have executed. */
export async function resolveWorkflowEvidence(
  run: RunReference,
  readHash: (sha: string) => Promise<string>,
  readParents: (sha: string) => Promise<readonly string[] | null>,
): Promise<WorkflowDefinitionEvidence> {
  if (!isCommitSha(run.headSha)) throw new Error("WORKFLOW_REF_UNVERIFIABLE");
  if (run.event === "push" || run.event === "workflow_dispatch" || run.event === "schedule") {
    return { kind: "commit", refs: [run.headSha] };
  }
  if (run.event !== "pull_request") throw new Error("WORKFLOW_REF_UNVERIFIABLE");
  if (!Array.isArray(run.pullRequests) || run.pullRequests.length !== 1) throw new Error("PR_SNAPSHOT_UNAVAILABLE");
  const row = object(run.pullRequests[0]);
  const base = object(row?.base);
  const head = object(row?.head);
  const number = row?.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1
    || typeof run.repositoryId !== "number" || !Number.isSafeInteger(run.repositoryId) || run.repositoryId < 1
    || !isCommitSha(base?.sha) || !isCommitSha(head?.sha)
    || object(base.repo)?.id !== run.repositoryId || object(head.repo)?.id !== run.repositoryId) {
    throw new Error("PR_SNAPSHOT_UNVERIFIABLE");
  }

  const pull = { number, baseSha: base.sha, headSha: head.sha,
    baseBranch: typeof base.ref === "string" && base.ref !== "" ? base.ref : null };
  if (run.headSha === pull.headSha) {
    const baseHash = await readHash(pull.baseSha);
    const headHash = await readHash(pull.headSha);
    if (baseHash !== headHash) throw new Error("PR_MERGE_DEFINITION_UNVERIFIABLE");
    return { kind: "identical-pr-parents", refs: [pull.baseSha, pull.headSha], pull };
  }
  const parents = await readParents(run.headSha);
  if (parents?.length !== 2 || parents[0] !== pull.baseSha || parents[1] !== pull.headSha) {
    throw new Error("PR_MERGE_DEFINITION_UNVERIFIABLE");
  }
  return { kind: "merge-commit", refs: [run.headSha], pull };
}

/** Read reachable local callees at every ref that proves the root definition. */
export async function readLocalWorkflowCalls(definition: WorkflowDefinition, evidence: WorkflowDefinitionEvidence,
  readDefinition: (path: string, ref: string) => Promise<WorkflowDefinition>,
  onUnavailable: (path: string, error: unknown) => void): Promise<WorkflowDefinition> {
  if (!isAnalyzable(definition)) return definition;
  // Breadth first so a shared file is always discovered via its shortest path.
  const visited = new Set([definition.path]);
  const queue: { path: string; depth: number }[] = [];
  function enqueue(parent: WorkflowDefinition, depth: number) {
    if (depth > MAX_CALL_DEPTH) return;
    for (const job of parent.jobs) {
      if (queue.length >= MAX_CALLED_FILES) return;
      const path = localWorkflowCallPath(job.reusableWorkflow);
      if (job.graphBlocker !== "REUSABLE_JOB" || path === null || visited.has(path)) continue;
      visited.add(path);
      queue.push({ path, depth });
    }
  }
  enqueue(definition, 1);
  const calledWorkflows: WorkflowDefinition[] = [];
  for (const { path, depth } of queue) {
    try {
      let child: WorkflowDefinition | undefined;
      for (const ref of evidence.refs) {
        const parsed = await readDefinition(path, ref);
        if (parsed.path !== path || !isAnalyzable(parsed) || !parsed.triggers.includes("workflow_call")) {
          throw new Error("INVALID_CALLED_WORKFLOW");
        }
        if (child !== undefined && child.sha256 !== parsed.sha256) throw new Error("CALLED_WORKFLOW_REF_MISMATCH");
        child = parsed;
      }
      if (child !== undefined) {
        calledWorkflows.push(child);
        enqueue(child, depth + 1);
      }
    } catch (error) {
      onUnavailable(path, error);
    }
  }
  return calledWorkflows.length === 0 ? definition : { ...definition, calledWorkflows };
}

export function splitWorkflowRef(path: string, headBranch: string | null): string {
  const at = path.lastIndexOf("@");
  if (at <= 0) return path;
  const suffix = path.slice(at + 1);
  const looksLikeRef = suffix.startsWith("refs/") || suffix === headBranch || isCommitSha(suffix);
  return looksLikeRef ? path.slice(0, at) : path;
}
