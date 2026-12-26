import { MAX_PHASE_SAMPLES } from "../../shared/measurement.ts";
import { digestOf } from "../../shared/cdj1.ts";
import type { AppliedChange } from "../contracts/schema.ts";
import type { HistoryBundle, HistoryRun } from "../history/model.ts";
import { parseHistoryInstant } from "../history/window.ts";
import { attributeWorkflowJobs } from "../workflow/attribution.ts";
import { isAnalyzable } from "../workflow/model.ts";
import { observedTransition, phaseOf, sampleFitsTransition, scopeKey, scopeOfRun,
  type ChangeTransition, type SamplePhase, type SampleScope } from "./change-transition.ts";
import { verifiedJobDigest } from "./run-comparison.ts";

export interface SuggestedRun {
  readonly id: number;
  readonly attempt: number;
  readonly conclusion: string;
  readonly createdAt: string;
  readonly headSha: string;
}

export interface SelectedRunIds {
  readonly before: readonly number[];
  readonly after: readonly number[];
}

export interface VerifiedSelection {
  readonly before: readonly SuggestedRun[];
  readonly after: readonly SuggestedRun[];
  readonly transition: ChangeTransition;
  readonly jobDigest: string;
  readonly proposalId: string;
}

export interface ChangeSampleSuggestion {
  readonly state: "ready" | "history-required" | "no-comparable-samples";
  readonly before: readonly SuggestedRun[];
  readonly after: readonly SuggestedRun[];
  readonly excluded: readonly { readonly id: string; readonly phase: SamplePhase | null; readonly reason: string }[];
  readonly excludedCount: number;
  readonly duplicateTimingPhases?: readonly SamplePhase[];
  readonly scope: SampleScope | null;
  readonly historyThrough: string | null;
  readonly verified: VerifiedSelection | null;
}

interface Cohort {
  readonly transition: ChangeTransition;
  readonly jobDigest: string;
  readonly before: SuggestedRun[];
  readonly after: SuggestedRun[];
}

export { MAX_PHASE_SAMPLES };
const MAX_EXCLUSIONS = 30;

export function isVerifiedTimingSample(run: { readonly conclusion: string; readonly attempt: number }): boolean {
  return run.conclusion === "success" && run.attempt === 1;
}

export function sampleProposalId(value: Omit<VerifiedSelection, "proposalId">): string {
  return digestOf({ before: value.before, after: value.after, transition: value.transition, jobDigest: value.jobDigest });
}

export function selectionMatchesIds(selection: VerifiedSelection, before: readonly number[], after: readonly number[]): boolean {
  return before.length === selection.before.length && before.every((id, index) => id === selection.before[index]?.id)
    && after.length === selection.after.length && after.every((id, index) => id === selection.after[index]?.id);
}

function jobDigestOf(run: HistoryRun, partialAttempts: ReadonlySet<string>): string | null {
  if (run.definition === null || partialAttempts.has("*:*") || partialAttempts.has("*:" + run.attempt)
    || partialAttempts.has(run.runId + ":*") || partialAttempts.has(run.runId + ":" + run.attempt)) return null;
  const jobs = run.jobs.filter((job) => job.attempt === run.attempt);
  if (jobs.some((job) => job.conclusion !== "skipped" && (job.conclusion === null || job.durationMillis === null
    || job.labels.length === 0 || (run.conclusion === "success" && job.conclusion !== "success")))) return null;
  const { attributions } = attributeWorkflowJobs(run.definition, jobs, run.definitionEvidence?.refs);
  return verifiedJobDigest(jobs.map((job, index) => {
    const row = attributions[index]!;
    return { name: job.name, workflowIdentity: row.ok ? row.instance.key : null,
      conclusion: job.conclusion === "skipped" ? "skipped" : "success",
      labels: job.conclusion === "skipped" ? [] : job.labels };
  }));
}

export function sampleIndex(history: HistoryBundle) {
  const partialAttempts = new Set(history.missingScopes.filter((scope) => scope.family === "jobs")
    .map((scope) => (scope.runId ?? "*") + ":" + (scope.attempt ?? "*")));
  const paths = new Map<string, HistoryRun[]>();
  const digests = new Map<HistoryRun, string | null>();
  for (const run of history.runs) {
    const bucket = paths.get(run.workflowPath) ?? [];
    bucket.push(run);
    paths.set(run.workflowPath, bucket);
  }
  const groups = new Map<string, ReturnType<typeof group>>();
  function group(path: string) {
    const runs = (paths.get(path) ?? [])
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(b.runId) - Number(a.runId));
  const branchRuns = new Map<string, HistoryRun[]>();
  const branchKey = (run: HistoryRun) => JSON.stringify([run.headBranch, run.event]);
  for (const run of runs) {
    const key = branchKey(run), bucket = branchRuns.get(key) ?? [];
    bucket.push(run);
    branchRuns.set(key, bucket);
  }
    return { runs, branchRuns, branchKey };
  }
  return { history, forPath(path: string) {
    if (!groups.has(path)) groups.set(path, group(path));
    return groups.get(path)!;
  }, digest(run: HistoryRun) {
    if (!digests.has(run)) digests.set(run, jobDigestOf(run, partialAttempts));
    return digests.get(run)!;
  } };
}

/** Derive the cutover before filtering job shapes so unrelated legs cannot hide a rollback. */
export function suggestChangeSamples(change: AppliedChange, history: HistoryBundle | null,
  options: { readonly index?: ReturnType<typeof sampleIndex>; readonly historyReportId?: string; readonly selected?: SelectedRunIds } = {}): ChangeSampleSuggestion {
  const empty = { before: [], after: [], scope: null, verified: null, excluded: [], excludedCount: 0, historyThrough: history?.requestedTo ?? null };
  if (change.state !== "APPLIED") throw new Error("CHANGE_NOT_APPLIED");
  if (history === null) return { state: "history-required", ...empty };
  const excluded: ChangeSampleSuggestion["excluded"][number][] = [];
  let excludedCount = 0;
  const exclude = (id: string, phase: SamplePhase | null, reason: string) => {
    excludedCount++;
    if (excluded.length < MAX_EXCLUSIONS) excluded.push({ id, phase, reason });
  };
  const cohorts = new Map<string, Cohort>();
  const transitions = new Map<string, ChangeTransition | string>();
  const index = options.index?.history === history ? options.index : sampleIndex(history);
  const { runs, branchRuns, branchKey } = index.forPath(change.workflowPath);
  for (const run of runs) {
    const { definition, definitionEvidence: proof } = run;
    const phase = phaseOf(change, definition?.sha256);
    if (definition === null || proof === undefined || run.definitionResolution !== "resolved" || !isAnalyzable(definition)) {
      exclude(run.runId, phase, "UNVERIFIED_WORKFLOW_DEFINITION");
      continue;
    }
    if (phase === null) { exclude(run.runId, null, "WORKFLOW_HASH_MISMATCH"); continue; }
    const id = Number(run.runId), createdAt = parseHistoryInstant(run.createdAt);
    if (run.conclusion === null || run.timing?.status !== "completed" || !Number.isSafeInteger(id) || id < 1
      || !Number.isSafeInteger(run.attempt) || run.attempt < 1) {
      exclude(run.runId, phase, "RUN_NOT_COMPLETED");
      continue;
    }
    const scope = scopeOfRun(run.headBranch, run.event, proof);
    if (scope === null) { exclude(run.runId, phase, "UNVERIFIED_RUN_SCOPE"); continue; }
    const scopeId = scopeKey(scope);
    let transition = transitions.get(scopeId);
    if (transition === undefined) {
      transition = observedTransition(change, history, scope, branchRuns.get(branchKey(run)) ?? [], options.historyReportId ?? null);
      transitions.set(scopeId, transition);
    }
    if (typeof transition === "string") { exclude(run.runId, phase, transition); continue; }
    if (createdAt === null || !sampleFitsTransition(phase, createdAt, scope, transition)) { exclude(run.runId, phase, "OUTSIDE_CHANGE_TRANSITION"); continue; }
    const jobDigest = index.digest(run);
    if (jobDigest === null) { exclude(run.runId, phase, "JOB_SCOPE_UNVERIFIED"); continue; }
    const key = scopeId + ":" + jobDigest;
    const cohort = cohorts.get(key) ?? { transition, jobDigest, before: [], after: [] };
    cohort[phase].push({ id, attempt: run.attempt, conclusion: run.conclusion, createdAt, headSha: run.headSha });
    cohorts.set(key, cohort);
  }

  const requested = options.selected;
  let selected: Cohort | undefined;
  let best = 0;
  function selectPhase(samples: readonly SuggestedRun[], ids?: readonly number[]): SuggestedRun[] {
    if (ids !== undefined) {
      const matching = ids.map((id) => samples.find((run) => run.id === id));
      return matching.every((run) => run !== undefined) ? matching : [];
    }
    return diverseSamples(samples);
  }

  let before: SuggestedRun[] = [], after: SuggestedRun[] = [];
  for (const cohort of cohorts.values()) {
    const left = selectPhase(cohort.before, requested?.before), right = selectPhase(cohort.after, requested?.after);
    const score = Math.min(new Set(left.filter(isVerifiedTimingSample).map(r => r.headSha)).size,
      new Set(right.filter(isVerifiedTimingSample).map(r => r.headSha)).size);
    if (score > best) { selected = cohort; best = score; before = left; after = right; }
  }
  // Keep the reason even when the list of individual exclusions is truncated.
  const duplicates = new Set<SamplePhase>();
  for (const cohort of cohorts.values()) {
    for (const [phase, chosen] of [["before", before], ["after", after]] as const) {
      const ids = new Set(chosen.map(({ id }) => id));
      for (const run of cohort[phase]) if (cohort !== selected || !ids.has(run.id)) {
        const duplicate = cohort === selected && chosen.some(r => r.headSha === run.headSha);
        if (duplicate && isVerifiedTimingSample(run) && chosen.some(r => isVerifiedTimingSample(r) && r.headSha === run.headSha)) {
          duplicates.add(phase);
        }
        exclude(String(run.id), phase, cohort === selected ? (duplicate ? "DUPLICATE_COMMIT" : "SAMPLE_LIMIT")
          : selected === undefined ? "NO_MATCHING_SUCCESSFUL_COHORT" : "DIFFERENT_RUN_OR_JOB_SCOPE");
      }
    }
  }
  if (selected === undefined) return { ...empty, state: "no-comparable-samples", excluded, excludedCount };
  const facts = { before, after, transition: selected.transition, jobDigest: selected.jobDigest };
  return { state: "ready", before, after, excluded, excludedCount, scope: selected.transition.scope, historyThrough: history.requestedTo,
    ...(duplicates.size ? { duplicateTimingPhases: [...duplicates] } : {}),
    verified: { ...facts, proposalId: sampleProposalId(facts) } };
}

// The caller supplies newest-first, environment-matched observations.
// Keep a spread across the window without selecting on measured duration.
export function diverseSamples(samples: readonly SuggestedRun[]): SuggestedRun[] {
  const commits = new Set<string>();
  const unique = samples.filter(run => {
    if (!isVerifiedTimingSample(run) || !run.headSha || commits.has(run.headSha)) return false;
    commits.add(run.headSha);
    return true;
  });
  const picked = new Set(unique.length <= MAX_PHASE_SAMPLES ? unique :
    Array.from({ length: MAX_PHASE_SAMPLES }, (_, i) => unique[Math.round(i * (unique.length - 1) / (MAX_PHASE_SAMPLES - 1))]!));
  for (const run of samples) {
    if (picked.size >= MAX_PHASE_SAMPLES) break;
    if (!isVerifiedTimingSample(run) || !run.headSha) picked.add(run);
  }
  return samples.filter(run => picked.has(run));
}
