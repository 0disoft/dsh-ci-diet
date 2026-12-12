import { digestOf } from "../../shared/cdj1.ts";
import { jobInstanceKey, observedJobName, type JobKeyMatch } from "./jobkey.ts";
import { expandMatrix, normalizeName } from "./matrix.ts";
import { isAnalyzable, type WorkflowDefinition, type WorkflowJob } from "./model.ts";
import { localWorkflowCallPath, MAX_CALL_DEPTH, MAX_EXPANDED_JOBS } from "./reusable.ts";

type MatrixValues = JobKeyMatch["matrix"];
type Location = { readonly workflowPath: string; readonly jobKey?: string; readonly callerKey?: string };
export type AttributionIssue = Location & { readonly reason: string };

interface CallSite {
  readonly parent?: CallSite;
  readonly workflowPath: string;
  readonly jobKey: string;
  readonly matrix: MatrixValues;
}

interface JobInstance {
  readonly key: string;
  readonly job: WorkflowJob;
  readonly definition: WorkflowDefinition;
  readonly matrix: MatrixValues;
  readonly call: CallSite | null;
}

export type JobAttribution = { readonly ok: true; readonly instance: JobInstance; readonly definitionRefs: readonly string[] }
  | { readonly ok: false; readonly issue: AttributionIssue };

type Work = { readonly instance: JobInstance } | { readonly called: WorkflowGraph };
interface JobGroup {
  readonly key: string;
  readonly needs: readonly string[];
  readonly work: readonly Work[];
}

export interface WorkflowGraph {
  readonly ordered: readonly JobGroup[];
}

interface WorkflowStructure {
  readonly graph: WorkflowGraph;
  readonly names: ReadonlyMap<string, JobInstance | AttributionIssue>;
  readonly unresolvedNames: readonly { readonly matches: (name: string) => boolean; readonly issue: AttributionIssue }[];
  readonly issues: readonly AttributionIssue[];
  readonly ambiguousKeys: ReadonlySet<string>;
  readonly instanceCount: number;
}

interface Scope {
  readonly ancestry: readonly string[];
  readonly definition: WorkflowDefinition;
  readonly prefix: string;
  readonly call: CallSite | null;
}

const STRUCTURES = new WeakMap<WorkflowDefinition, WorkflowStructure>();


function schedule(groups: ReadonlyMap<string, JobGroup>, report: (key: string | undefined, reason: string) => void): WorkflowGraph {
  const ordered: JobGroup[] = [];
  const remaining = new Map<string, number>();
  const children = new Map<string, JobGroup[]>();
  for (const group of groups.values()) {
    remaining.set(group.key, group.needs.length);
    if (group.needs.length === 0) ordered.push(group);
    for (const parent of group.needs) {
      if (!groups.has(parent)) report(group.key, "UNKNOWN_JOB_DEPENDENCY");
      const dependants = children.get(parent) ?? [];
      dependants.push(group);
      children.set(parent, dependants);
    }
  }
  for (const group of ordered) {
    for (const child of children.get(group.key) ?? []) {
      const count = remaining.get(child.key)! - 1;
      remaining.set(child.key, count);
      if (count === 0) ordered.push(child);
    }
  }
  if (ordered.length !== groups.size) report(undefined, "CYCLIC_JOB_DEPENDENCIES");
  return { ordered };
}

function buildStructure(root: WorkflowDefinition): WorkflowStructure {
  const names = new Map<string, JobInstance | AttributionIssue>();
  const unresolvedNames: WorkflowStructure["unresolvedNames"][number][] = [];
  const issues: AttributionIssue[] = [];
  const keys = new Set<string>();
  const ambiguousKeys = new Set<string>();
  const matrices = new Map<WorkflowJob, readonly MatrixValues[] | null>();
  const definitions = new Map(root.calledWorkflows?.map((workflow) => [workflow.path, workflow]));
  let expanded = 0;
  let limited = false;

  function graphOf({ definition, prefix, call, ancestry }: Scope): WorkflowGraph {
    const location = { workflowPath: definition.path, ...(call === null ? {} : { callerKey: call.jobKey }) };
    const report = (jobKey: string | undefined, reason: string): AttributionIssue => {
      const issue = { ...location, ...(jobKey === undefined ? {} : { jobKey }), reason };
      issues.push(issue);
      return issue;
    };
    // Unknown names shadow only their possible scope. Keep a resolved sibling
    // usable when an unsupported call can emit names only beneath its prefix.
    const unresolved = (job: WorkflowJob, reason: string, declared: string | null, matrixDefault = false) => {
      const issue = report(job.key, reason);
      if (declared === null) unresolvedNames.push({ issue, matches: (name) => name.startsWith(prefix) });
      else {
        const full = prefix + declared;
        unresolvedNames.push({ issue, matches: (name) => name === full
          || ((job.graphBlocker === "REUSABLE_JOB" || job.reusableWorkflow !== null) && name.startsWith(full + " / "))
          || (matrixDefault && name.startsWith(full + " (")) });
      }
    };
    if (!isAnalyzable(definition) || definition.jobs.length === 0) {
      const issue = report(undefined, "INVALID_JOB_GRAPH");
      unresolvedNames.push({ issue, matches: (name) => name.startsWith(prefix) });
      return { ordered: [] };
    }
    const reserve = (jobKey: string): boolean => {
      if (limited) return false;
      if (++expanded <= MAX_EXPANDED_JOBS) return true;
      limited = true;
      report(jobKey, "WORKFLOW_GRAPH_LIMIT");
      return false;
    };
    const groups = new Map<string, JobGroup>();
    for (const job of definition.jobs) {
      if (!reserve(job.key)) break;
      const isCall = job.graphBlocker === "REUSABLE_JOB" || job.reusableWorkflow !== null;
      let rows = matrices.get(job);
      if (rows === undefined) {
        rows = job.matrix === null ? [null] : expandMatrix(job.matrix);
        matrices.set(job, rows);
      }
      const work: Work[] = [];
      if (groups.has(job.key)) unresolved(job, "INVALID_JOB_GRAPH", null);
      groups.set(job.key, { key: job.key, needs: [...new Set(job.needs)], work });
      if (rows === null || rows.length === 0) {
        const literalName = job.displayName ?? job.key;
        unresolved(job, "UNRESOLVED_MATRIX", literalName.includes("${{") ? null : normalizeName(literalName), job.displayName === null);
        continue;
      }
      if (job.graphBlocker === undefined) report(job.key, "LEGACY_WORKFLOW_GRAPH");
      for (const matrix of rows) {
        if (!reserve(job.key)) break;
        const name = observedJobName(job, matrix);
        if (name === null) {
          unresolved(job, "UNRESOLVED_JOB_NAME", null);
          continue;
        }
        const blocker = job.graphBlocker;
        if (blocker === "CONDITIONAL_JOB" || blocker === "UNVERIFIED_NEEDS") {
          unresolved(job, blocker, name);
          continue;
        }
        if (isCall) {
          const path = localWorkflowCallPath(job.reusableWorkflow);
          const child = path === null ? undefined : definitions.get(path);
          if (path === null || ancestry.includes(path) || ancestry.length > MAX_CALL_DEPTH
            || child === undefined || !child.triggers.includes("workflow_call")) {
            unresolved(job, path === null ? "REUSABLE_JOB" : ancestry.includes(path) ? "REUSABLE_WORKFLOW_CYCLE"
              : ancestry.length > MAX_CALL_DEPTH ? "REUSABLE_WORKFLOW_DEPTH_LIMIT" : "UNVERIFIED_CALLED_WORKFLOW", name);
            continue;
          }
          work.push({ called: graphOf({ ancestry: [...ancestry, path], definition: child, prefix: prefix + name + " / ",
            call: { workflowPath: definition.path, jobKey: job.key, matrix, ...(call === null ? {} : { parent: call }) } }) });
          continue;
        }
        const key = call === null ? jobInstanceKey(job.key, matrix)
          : "call:" + digestOf({ call, path: definition.path, hash: definition.sha256, job: job.key, matrix });
        const instance = { key, job, definition, matrix, call };
        const fullName = prefix + name;
        if (keys.has(key)) ambiguousKeys.add(key);
        if (ambiguousKeys.has(key) || names.has(fullName)) names.set(fullName, report(job.key, "AMBIGUOUS_JOB_ATTRIBUTION"));
        else names.set(fullName, instance);
        keys.add(key);
        work.push({ instance });
      }
    }
    return schedule(groups, (key, reason) => {
      const issue = report(key, reason);
      unresolvedNames.push({ issue, matches: (name) => name.startsWith(prefix) });
    });
  }

  const graph = graphOf({ ancestry: [root.path], definition: root, prefix: "", call: null });
  if (limited) names.clear();
  return { graph, names, issues, unresolvedNames, ambiguousKeys, instanceCount: keys.size };
}

/** Attribute each row once per attempt, with its source definition and call context. */
export function attributeWorkflowJobs(definition: WorkflowDefinition, rows: readonly { readonly name: string; readonly jobId?: string }[],
  definitionRefs: readonly string[] = []) {
  let structure = STRUCTURES.get(definition);
  if (structure === undefined) {
    structure = buildStructure(definition);
    STRUCTURES.set(definition, structure);
  }
  const { names, unresolvedNames, graph, issues, ambiguousKeys, instanceCount } = structure;
  const matches = rows.map(({ name }) => {
    const normalized = normalizeName(name);
    const candidate = names.get(normalized);
    const unresolved = unresolvedNames.find((row) => row.matches(normalized));
    return unresolved?.issue ?? candidate ?? { workflowPath: definition.path, reason: "UNMATCHED_JOB_NAME" };
  });
  const count = new Map<string, number>();
  const ids = new Map<string, number>();
  for (const [index, match] of matches.entries()) {
    if ("key" in match) count.set(match.key, (count.get(match.key) ?? 0) + 1);
    const jobId = rows[index]?.jobId;
    if (jobId !== undefined) ids.set(jobId, (ids.get(jobId) ?? 0) + 1);
  }
  const attributions = matches.map((match, index): JobAttribution => {
    if ("reason" in match) return { ok: false, issue: match };
    const jobId = rows[index]?.jobId;
    if (ambiguousKeys.has(match.key) || count.get(match.key) !== 1 || (jobId !== undefined && ids.get(jobId) !== 1)) {
      return { ok: false, issue: { reason: "DUPLICATE_JOB_INSTANCE", workflowPath: match.definition.path, jobKey: match.job.key,
        ...(match.call === null ? {} : { callerKey: match.call.jobKey }) } };
    }
    return { ok: true, instance: match, definitionRefs };
  });
  return { graph, issues, attributions, instanceCount };
}
