import { criticalWork, timingTopologyKey, type TimingGraph } from "./critical-work.ts";
import type { ChangeEffectRun } from "./change-effect.ts";
import type { RunObservation } from "./run-comparison.ts";
import { durationMillisBetween } from "../history/model.ts";
import { median } from "../savings/median.ts";

export function observedExecutionSpan(runs: readonly ChangeEffectRun[], workflowPath: string, workflowHash: string) {
  const values: number[] = [];
  for (const run of runs) {
    const observation = run.observation;
    const start = observation?.timing?.startedAt;
    if (run.attempt !== 1 || run.conclusion !== "success" || run.workflowHash !== workflowHash || observation === null
      || observation.id !== run.id || observation.attempt !== run.attempt || observation.workflow !== workflowPath || start == null) continue;
    const jobs = observation.jobs.filter((job) => job.conclusion !== "skipped");
    if (jobs.length === 0) continue;
    const ends = jobs.map((job) => durationMillisBetween(start, job.startedAt ?? null) === null
      ? null : durationMillisBetween(start, job.completedAt ?? null));
    if (ends.some((end) => end === null)) continue;
    values.push(Math.max(...ends as number[]) / 1000);
  }
  return { samples: values.length, medianSeconds: median(values) };
}

interface TimedRun {
  readonly graph: TimingGraph;
  readonly topology: string;
  readonly durations: ReadonlyMap<string, number>;
  readonly names: ReadonlyMap<string, string>;
}

function timedRun(observation: RunObservation | null): TimedRun | null {
  const graph = observation?.timing?.graph;
  if (observation === null || graph == null) return null;
  const durations = new Map<string, number>();
  const names = new Map<string, string>();
  for (const job of observation.jobs) {
    const millis = Math.round(job.seconds * 1000);
    if (job.workflowIdentity == null || job.conclusion === "skipped" || !Number.isSafeInteger(millis)
      || job.seconds < 0 || durations.has(job.workflowIdentity)) return null;
    durations.set(job.workflowIdentity, millis);
    names.set(job.workflowIdentity, job.name);
  }
  if (criticalWork(graph, durations) === null) return null;
  return { graph, topology: timingTopologyKey(graph), durations, names };
}

const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });

/** Model two median job profiles on the same verified dependency graph. */
export function measureCriticalScenario(before: readonly ChangeEffectRun[], after: readonly ChangeEffectRun[],
  comparable: boolean, verifiedTransition: boolean) {
  if (!comparable) return unavailable("MEASUREMENT_NOT_COMPARABLE");
  if (!verifiedTransition) return unavailable("VERIFIED_TRANSITION_REQUIRED");
  const baselineRuns = before.map(({ observation }) => timedRun(observation));
  const scenarioRuns = after.map(({ observation }) => timedRun(observation));
  if (baselineRuns.length === 0 || scenarioRuns.length === 0
    || !baselineRuns.every((run) => run !== null) || !scenarioRuns.every((run) => run !== null)) {
    return unavailable("VERIFIED_JOB_GRAPH_UNAVAILABLE");
  }
  const reference = baselineRuns[0]!;
  if ([...baselineRuns, ...scenarioRuns].some((run) => run.topology !== reference.topology)) {
    return unavailable("WORKFLOW_GRAPH_CHANGED");
  }
  const beforeTimes = new Map<string, number>();
  const afterTimes = new Map<string, number>();
  const jobChanges: { identity: string; name: string; baselineSeconds: number; scenarioSeconds: number }[] = [];
  const scenarioNames = scenarioRuns[0]!.names;
  for (const identity of [...reference.durations.keys()].sort()) {
    const baseline = median(baselineRuns.map((run) => run.durations.get(identity)!))!;
    const scenario = median(scenarioRuns.map((run) => run.durations.get(identity)!))!;
    beforeTimes.set(identity, baseline);
    afterTimes.set(identity, scenario);
    if (baseline !== scenario) jobChanges.push({ identity, name: scenarioNames.get(identity)!,
      baselineSeconds: baseline / 1000, scenarioSeconds: scenario / 1000 });
  }
  const baseline = criticalWork(reference.graph, beforeTimes)!;
  const scenario = criticalWork(reference.graph, afterTimes)!;
  const display = (jobs: readonly string[], names: ReadonlyMap<string, string>) =>
    jobs.map((identity) => ({ identity, name: names.get(identity)! }));
  return {
    status: "known" as const,
    baselineCriticalPathWorkSeconds: baseline.duration / 1000,
    scenarioCriticalPathWorkSeconds: scenario.duration / 1000,
    reductionSeconds: (baseline.duration - scenario.duration) / 1000,
    pathChanged: baseline.pathKey !== scenario.pathKey,
    baselineCriticalJobs: display(baseline.jobs, reference.names),
    scenarioCriticalJobs: display(scenario.jobs, scenarioNames),
    beforeSamples: baselineRuns.length,
    afterSamples: scenarioRuns.length,
    jobChanges,
  };
}
