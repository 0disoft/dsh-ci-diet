import type { AppliedChange } from "../contracts/schema.ts";
import type { HistoryBundle, HistoryRun, WorkflowDefinitionEvidence } from "../history/model.ts";
import { parseHistoryInstant } from "../history/window.ts";

export type SamplePhase = "before" | "after";
export type SampleEvent = "push" | "workflow_dispatch" | "pull_request";
export interface SampleScope {
  readonly branch: string;
  readonly event: SampleEvent;
  readonly pullRequest: number | null;
  readonly baseBranch?: string;
}

interface Witness { readonly id: string; readonly createdAt: string }
export interface ChangeTransition {
  readonly changeId: string;
  readonly planDigest: string;
  readonly appliedAt: string;
  readonly scope: SampleScope;
  readonly historyReportId: string | null;
  readonly historyFrom: string;
  readonly historyThrough: string;
  readonly beforeFrom: string;
  readonly lastBefore: Witness;
  readonly firstAfter: Witness;
}

export function isMeasurementEvent(value: unknown): value is SampleEvent {
  return value === "push" || value === "workflow_dispatch" || value === "pull_request";
}

export function scopeOfRun(branch: unknown, event: unknown, proof?: WorkflowDefinitionEvidence): SampleScope | null {
  if (typeof branch !== "string" || branch === "" || !isMeasurementEvent(event)) return null;
  if (event !== "pull_request") return { branch, event, pullRequest: null };
  if (proof === undefined || proof.kind === "commit") return null;
  return { branch, event, pullRequest: proof.pull.number, ...(proof.pull.baseBranch === null ? {} : { baseBranch: proof.pull.baseBranch }) };
}

export function scopeKey(scope: SampleScope): string {
  return JSON.stringify([scope.branch, scope.event, scope.pullRequest, scope.baseBranch ?? null]);
}

export function phaseOf(change: AppliedChange, hash: string | null | undefined): SamplePhase | null {
  if (change.before.hash === change.after.hash) return null;
  return hash === change.before.hash ? "before" : hash === change.after.hash ? "after" : null;
}

function mayBelongToScope(run: HistoryRun, scope: SampleScope): boolean {
  if (run.headBranch !== scope.branch || run.event !== scope.event) return false;
  const known = scopeOfRun(run.headBranch, run.event, run.definitionEvidence);
  if (known !== null) return scopeKey(known) === scopeKey(scope);
  const pullNumbers = run.pullRequestNumbers ?? [];
  return scope.pullRequest !== null && (pullNumbers.length === 0 || pullNumbers.includes(scope.pullRequest));
}

export function observedTransition(change: AppliedChange, history: HistoryBundle, scope: SampleScope, runs: readonly HistoryRun[],
  historyReportId: string | null): ChangeTransition | string {
  const appliedAt = parseHistoryInstant(change.updatedAt);
  const historyFrom = parseHistoryInstant(history.requestedFrom), historyThrough = parseHistoryInstant(history.requestedTo);
  if (history.coverage.history.status !== "complete" || appliedAt === null || historyFrom === null || historyThrough === null
    || historyFrom > appliedAt || historyThrough < appliedAt) return "TRANSITION_HISTORY_INCOMPLETE";

  const timeline = [];
  for (const run of runs) {
    if (!mayBelongToScope(run, scope)) continue;
    const createdAt = parseHistoryInstant(run.createdAt);
    if (createdAt === null || createdAt < historyFrom || createdAt > historyThrough) return "TRANSITION_TIMESTAMPS_UNVERIFIED";
    const hash = run.definitionResolution === "resolved" && run.definitionEvidence !== undefined ? run.definition?.sha256 ?? null : null;
    timeline.push({ id: run.runId, createdAt, hash, phase: phaseOf(change, hash) });
  }
  timeline.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  if (timeline.some((run) => run.createdAt === appliedAt && run.phase === "after")) return "TRANSITION_TIMESTAMPS_UNVERIFIED";
  const cut = timeline.findIndex((run) => run.createdAt > appliedAt && run.phase === "after");
  if (cut < 0) return "AFTER_CHANGE_NOT_OBSERVED";
  const firstAfter = timeline[cut]!, lastBefore = timeline[cut - 1];
  const later = timeline.slice(cut + 1);
  if (later.some((run) => run.createdAt === firstAfter.createdAt && run.phase !== "after")) return "TRANSITION_TIMESTAMPS_UNVERIFIED";
  if (later.some((run) => run.phase === "before")) return "BEFORE_HASH_REAPPEARED";
  if (later.some((run) => run.phase !== "after")) return "TRANSITION_INTERRUPTED";
  if (lastBefore?.phase !== "before") return lastBefore?.hash === null ? "TRANSITION_INTERRUPTED" : "BEFORE_TRANSITION_NOT_OBSERVED";
  if (lastBefore.createdAt >= firstAfter.createdAt) return "TRANSITION_TIMESTAMPS_UNVERIFIED";
  let start = cut - 1;
  while (start > 0 && timeline[start - 1]?.phase === "before") start--;
  const beforeFrom = timeline[start]!.createdAt;
  if (timeline[start - 1]?.createdAt === beforeFrom) return "TRANSITION_TIMESTAMPS_UNVERIFIED";
  return {
    changeId: change.changeId, planDigest: change.planDigest, appliedAt, scope, historyReportId, historyFrom, historyThrough, beforeFrom,
    lastBefore: { id: lastBefore.id, createdAt: lastBefore.createdAt },
    firstAfter: { id: firstAfter.id, createdAt: firstAfter.createdAt },
  };
}

/** The same interval check applies to saved history and live run timestamps. */
export function sampleFitsTransition(phase: SamplePhase, createdAt: string | null, scope: SampleScope | null, transition: ChangeTransition): boolean {
  if (scope === null || createdAt === null || scopeKey(scope) !== scopeKey(transition.scope)) return false;
  const instant = parseHistoryInstant(createdAt);
  return instant !== null && (phase === "before"
    ? instant >= transition.beforeFrom && instant <= transition.lastBefore.createdAt
    : instant >= transition.firstAfter.createdAt && instant <= transition.historyThrough);
}

export function transitionMatchesChange(transition: ChangeTransition, change: AppliedChange): boolean {
  const times = [transition.historyFrom, transition.beforeFrom, transition.lastBefore.createdAt,
    transition.firstAfter.createdAt, transition.historyThrough];
  return transition.changeId === change.changeId && transition.planDigest === change.planDigest
    && transition.appliedAt === parseHistoryInstant(change.updatedAt) && change.before.hash !== change.after.hash
    && times.every((time) => parseHistoryInstant(time) === time)
    && times.every((time, index) => index === 0 || time >= times[index - 1]!)
    && transition.historyFrom <= transition.appliedAt && transition.appliedAt < transition.firstAfter.createdAt
    && transition.lastBefore.createdAt < transition.firstAfter.createdAt;
}
