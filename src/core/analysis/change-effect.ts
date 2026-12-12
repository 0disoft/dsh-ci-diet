import { measurementConfidence } from "./measurement-confidence.ts";
import type { AppliedChange } from "../contracts/schema.ts";
import { createRunSummaryComparator, verifiedJobDigest, type JobObservation, type RunObservation } from "./run-comparison.ts";
import { parseHistoryInstant } from "../history/window.ts";
import { isVerifiedTimingSample, sampleProposalId, selectionMatchesIds, type SuggestedRun, type VerifiedSelection } from "./change-samples.ts";
import { sampleFitsTransition, transitionMatchesChange, type SampleScope } from "./change-transition.ts";
import { median } from "../savings/median.ts";
import { measureCriticalScenario, observedExecutionSpan } from "./measurement-timing.ts";

export type MeasurementSelection = "manual" | "recommended";

export interface ChangeEffectRun {
  readonly id: number;
  readonly attempt: number;
  readonly conclusion: string;
  readonly workflowHash: string;
  readonly definitionRefs?: readonly string[];
  readonly createdAt?: string | null;
  readonly headSha?: string;
  readonly scope?: SampleScope;
  readonly observation: RunObservation | null;
}

/** User-selected samples, not a causal experiment or account billing data. */
export function legacyChangeEffect(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[]) {
  return summarizeChangeEffect(change, before, after, () => true, []);
}

function summarizeChangeEffect(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  includeTiming: (sample: ChangeEffectRun) => boolean, additionalBlockers: readonly string[]) {
  const blockers = [...additionalBlockers];
  if (change.state !== "APPLIED") blockers.push("CHANGE_NOT_APPLIED");
  const seen = new Set<number>();
  for (const [samples, hash] of [[before, change.before.hash], [after, change.after.hash]] as const) {
    for (const run of samples) {
      if (seen.has(run.id)) blockers.push("DUPLICATE_RUN");
      seen.add(run.id);
      if (run.workflowHash !== hash) blockers.push("WORKFLOW_HASH_MISMATCH");
      if (run.observation !== null && (run.observation.workflow !== change.workflowPath
        || run.observation.id !== run.id || run.observation.attempt !== run.attempt)) blockers.push("RUN_IDENTITY_MISMATCH");
      if ((run.conclusion === "success") !== (run.observation !== null)) blockers.push("INCOMPLETE_RUN_OBSERVATION");
    }
  }
  const successes = (samples: readonly ChangeEffectRun[]) => samples.flatMap((run) => run.observation === null || !includeTiming(run) ? [] : [run.observation]);
  const left = successes(before), right = successes(after);
  if (left.length === 0 || right.length === 0) blockers.push("SUCCESSFUL_SAMPLES_REQUIRED");
  // Raw observations live once in each phase. Pairs refer to them by identity
  // and contain totals only, avoiding B*A copies of all jobs and step diffs.
  const compareSummary = createRunSummaryComparator();
  const comparisons = left.flatMap((a) => right.map((b) => ({
    beforeRunId: a.id, beforeAttempt: a.attempt, afterRunId: b.id, afterAttempt: b.attempt,
    ...compareSummary(a, b),
  })));
  for (const pair of comparisons) blockers.push(...pair.blockers);
  const comparable = blockers.length === 0;
  const summarize = (samples: readonly ChangeEffectRun[], observations: readonly RunObservation[]) => ({
    selectedRuns: samples.length,
    successes: samples.filter((run) => run.conclusion === "success").length,
    failures: samples.filter((run) => run.conclusion === "failure").length,
    otherConclusions: samples.filter((run) => !["success", "failure"].includes(run.conclusion)).length,
    successRate: samples.length ? samples.filter((run) => run.conclusion === "success").length / samples.length : null,
    rerunRate: samples.length ? samples.filter((run) => run.attempt > 1).length / samples.length : null,
    rerunAttempts: samples.reduce((sum, run) => sum + Math.max(0, run.attempt - 1), 0),
    meanSuccessfulRunnerSeconds: comparable ? observations.reduce((sum, run) => sum + run.jobs.reduce((n, job) => n + job.seconds, 0), 0) / observations.length : null,
  });
  const beforeSummary = summarize(before, left), afterSummary = summarize(after, right);
  return { schemaVersion: 2, changeId: change.changeId, planId: change.planId, planDigest: change.planDigest,
    workflowPath: change.workflowPath, comparable, blockers: [...new Set(blockers)],
    before: { ...beforeSummary, runs: before }, after: { ...afterSummary, runs: after },
    observedReductionSeconds: comparable ? beforeSummary.meanSuccessfulRunnerSeconds! - afterSummary.meanSuccessfulRunnerSeconds! : null,
    actualBilledUsd: null, verifiedCausalSavings: false,
    warnings: [...new Set(["USER_SELECTED_SAMPLES_MAY_BE_BIASED", "SUCCESSFUL_RUN_TIMES_ONLY",
      "ALL_JOB_TIME_INCLUDES_CACHE_RESTORE_AND_SAVE", "PRIOR_ATTEMPT_RUNNER_TIME_NOT_COLLECTED", "STEP_RETRIES_NOT_OBSERVABLE",
      ...comparisons.flatMap((pair) => pair.warnings)])], comparisons };
}

type CacheTiming = NonNullable<JobObservation["cacheTiming"]>;

function cacheMedians(timings: readonly CacheTiming[]) {
  return {
    samples: timings.length,
    medianSetupSeconds: median(timings.map((row) => row.setupSeconds)),
    medianInstallSeconds: median(timings.map((row) => row.installSeconds)),
    medianCacheSeconds: median(timings.map((row) => row.cacheSeconds)),
    medianTotalSeconds: median(timings.map((row) => row.setupSeconds + row.installSeconds + row.cacheSeconds)),
  };
}

function summarizeCache(timings: readonly CacheTiming[]) {
  return { ...cacheMedians(timings),
    warm: cacheMedians(timings.filter((row) => row.state === "warm")),
    cold: cacheMedians(timings.filter((row) => row.state === "cold")),
    unknown: cacheMedians(timings.filter((row) => row.state === "unknown")),
  };
}

function stateCacheMedians(timings: readonly CacheTiming[]) {
  const timingsFor = (key: "restoreSeconds" | "saveSeconds") => timings.flatMap((row) => {
    const value = row[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? [value] : [];
  });
  const restores = timingsFor("restoreSeconds"), saves = timingsFor("saveSeconds");
  return { ...cacheMedians(timings),
    medianRestoreSeconds: median(restores), restoreSamples: restores.length,
    medianSaveSeconds: median(saves), saveSamples: saves.length,
  };
}

function cacheComparison(before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[]) {
  const groups = new Map<string, { jobIdentity: string; jobName: string; manager: CacheTiming["manager"]; directory: string;
    before: CacheTiming[]; after: CacheTiming[] }>();
  for (const [phase, runs] of [["before", before], ["after", after]] as const) {
    for (const run of runs) for (const job of run.observation?.jobs ?? []) {
      const { workflowIdentity, cacheTiming: row } = job;
      if (workflowIdentity == null || row === undefined) continue;
      const key = JSON.stringify([workflowIdentity, row.manager, row.directory]);
      const group = groups.get(key) ?? { jobIdentity: workflowIdentity, jobName: job.name,
        manager: row.manager, directory: row.directory, before: [], after: [] };
      group[phase].push(row);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(({ before, after, ...scope }) => ({
    ...scope, before: summarizeCache(before), after: summarizeCache(after),
    states: (["warm", "cold", "unknown"] as const).map((state) => {
      const left = stateCacheMedians(before.filter((row) => row.state === state));
      const right = stateCacheMedians(after.filter((row) => row.state === state));
      const reductionSeconds = state === "unknown" || left.medianTotalSeconds === null || right.medianTotalSeconds === null
        ? null : left.medianTotalSeconds - right.medianTotalSeconds;
      return { state, before: left, after: right, reductionSeconds };
    }),
  }));
}

function legacyCache(cache: ReturnType<typeof cacheComparison>) {
  return cache.map(({ jobIdentity, jobName, manager, directory, before, after }) =>
    ({ jobIdentity, jobName, manager, directory, before, after }));
}

function withCacheAndMedian(base: ReturnType<typeof summarizeChangeEffect>, timed: { before: readonly ChangeEffectRun[]; after: readonly ChangeEffectRun[] },
  selection: MeasurementSelection) {
  const phase = (summary: typeof base.before, samples: readonly ChangeEffectRun[]) => ({ ...summary,
    medianSuccessfulRunnerSeconds: base.comparable ? median(samples.flatMap(({ observation }) =>
      observation === null ? [] : [observation.jobs.reduce((total, job) => total + job.seconds, 0)])) : null,
  });
  const left = phase(base.before, timed.before), right = phase(base.after, timed.after);
  const observedMedianReductionSeconds = left.medianSuccessfulRunnerSeconds === null || right.medianSuccessfulRunnerSeconds === null
    ? null : left.medianSuccessfulRunnerSeconds - right.medianSuccessfulRunnerSeconds;
  return { ...base, selection, before: left, after: right, observedMedianReductionSeconds,
    cache: base.comparable ? cacheComparison(timed.before, timed.after) : [],
    warnings: selection === "recommended" ? base.warnings.map((warning) => warning === "USER_SELECTED_SAMPLES_MAY_BE_BIASED"
      ? "HISTORY_SELECTED_SAMPLES_MAY_BE_BIASED" : warning) : base.warnings,
  };
}

export function legacyV3ChangeEffect(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  selection: MeasurementSelection) {
  const effect = withCacheAndMedian(legacyChangeEffect(change, before, after), { before, after }, selection);
  return { ...effect, cache: legacyCache(effect.cache), schemaVersion: 3 };
}

export function sampleMetadataMatches(expected: SuggestedRun, actual: Pick<ChangeEffectRun, "id" | "attempt" | "conclusion" | "createdAt" | "headSha">): boolean {
  return actual.id === expected.id && actual.attempt === expected.attempt && actual.conclusion === expected.conclusion
    && actual.createdAt === expected.createdAt && actual.headSha === expected.headSha;
}

function chronologicalBlocker(before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[]): string | null {
  const time = (run: ChangeEffectRun) => Date.parse(parseHistoryInstant(run.createdAt ?? "") ?? "");
  const lastBefore = Math.max(...before.map(time).filter(Number.isFinite));
  const firstAfter = Math.min(...after.map(time).filter(Number.isFinite));
  return lastBefore >= firstAfter ? "CHANGE_RUN_ORDER_UNVERIFIABLE" : null;
}

function changeEffectCore(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  selection: MeasurementSelection = "manual", verified: VerifiedSelection | null = null) {
  const blockers: string[] = [];
  const order = chronologicalBlocker(before, after);
  if (order !== null) blockers.push(order);
  if (verified !== null) {
    if (!transitionMatchesChange(verified.transition, change) || sampleProposalId(verified) !== verified.proposalId
      || !selectionMatchesIds(verified, before.map(({ id }) => id), after.map(({ id }) => id))) {
      blockers.push("CHANGE_TRANSITION_UNVERIFIED");
    } else {
      for (const [phase, runs] of [["before", before], ["after", after]] as const) {
        for (const [index, run] of runs.entries()) {
          if (!sampleMetadataMatches(verified[phase][index]!, run)
            || !sampleFitsTransition(phase, run.createdAt ?? null, run.scope ?? null, verified.transition)) {
            blockers.push("MEASUREMENT_SAMPLE_CHANGED");
          }
          if (run.observation !== null && verifiedJobDigest(run.observation.jobs) !== verified.jobDigest) {
            blockers.push("DIFFERENT_JOBS_OR_RUNNERS");
          }
        }
      }
    }
  }
  const includeTiming = (run: ChangeEffectRun) => verified === null || isVerifiedTimingSample(run);
  const timed = { before: before.filter((run) => includeTiming(run) && run.observation !== null),
    after: after.filter((run) => includeTiming(run) && run.observation !== null) };
  const base = withCacheAndMedian(summarizeChangeEffect(change, before, after, includeTiming, blockers), timed, selection);
  const phase = (key: keyof typeof timed) => ({ ...base[key],
    reliabilitySamples: base[key].selectedRuns,
    timingSamples: base.comparable ? timed[key].length : 0,
    timingRunIds: base.comparable ? timed[key].map(({ id }) => id) : [],
  });
  const comparisonStatus = !base.comparable ? "blocked" : verified === null ? "exploratory" : "verified-transition";
  return { ...base, schemaVersion: 4, verified, comparisonStatus,
    before: phase("before"), after: phase("after"),
    warnings: [...base.warnings, verified === null ? "EXPLORATORY_NO_VERIFIED_TRANSITION" : "RERUNS_EXCLUDED_FROM_TIMING"],
  };
}

export function legacyV4ChangeEffect(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  selection: MeasurementSelection, verified: VerifiedSelection | null) {
  const effect = changeEffectCore(change, before, after, selection, verified);
  return { ...effect, cache: legacyCache(effect.cache) };
}

export function measureChangeEffect(change: AppliedChange, before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  selection: MeasurementSelection = "manual", verified: VerifiedSelection | null = null) {
  const effect = changeEffectCore(change, before, after, selection, verified);
  const timingRuns = (phase: typeof effect.before) => {
    const timingIds = new Set(phase.timingRunIds);
    return phase.runs.filter(({ id }) => timingIds.has(id));
  };
  const criticalPathScenario = measureCriticalScenario(timingRuns(effect.before), timingRuns(effect.after),
    effect.comparable, effect.comparisonStatus === "verified-transition");
  return { ...effect, schemaVersion: 5, criticalPathScenario, confidence: measurementConfidence(effect),
    before: { ...effect.before, observedExecutionSpan: observedExecutionSpan(before, change.workflowPath, change.before.hash) },
    after: { ...effect.after, observedExecutionSpan: observedExecutionSpan(after, change.workflowPath, change.after.hash) },
  };
}

export type ChangeEffect = ReturnType<typeof measureChangeEffect>;
