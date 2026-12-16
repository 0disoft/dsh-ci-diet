import type { SecondsMetric } from "../contracts/schema.ts";
import { durationMillisBetween, type HistoryBundle, type HistoryJob, type HistoryRun } from "../history/model.ts";
import { knownSeconds, secondsFromMillis, unknownSeconds } from "../savings/metrics.ts";
import { median } from "../savings/median.ts";
import { attributeWorkflowJobs, type AttributionIssue } from "../workflow/attribution.ts";
import { criticalWork, timingGraphOf } from "./critical-work.ts";
import { isAnalyzable, type WorkflowDefinition } from "../workflow/model.ts";
type Unavailable = { readonly reason: string };
type Timing = number | Unavailable;

export type TimingMetric = "queueSeconds" | "executionSpanSeconds" | "criticalPathWorkSeconds";

interface WorkflowPaths {
  runs: number;
  readonly matrix: Map<string, { spreads: number[]; work: number[] }>;
  readonly occurrences: Map<string, number>;
}

export interface HistoryTimings {
  readonly metrics: Readonly<Record<TimingMetric, SecondsMetric>>;
  readonly samplesMillis: Readonly<Record<TimingMetric, readonly number[]>>;
  readonly byDefinition: ReadonlyMap<string, WorkflowPaths>;
}

export function workflowTimingKey(workflow: WorkflowDefinition): string {
  return workflow.path + "@" + workflow.sha256;
}

function issueReason({ reason, workflowPath, jobKey, callerKey }: AttributionIssue): string {
  return reason + " (" + (callerKey === undefined ? "" : "jobs." + callerKey + " / ")
    + workflowPath + (jobKey === undefined ? "" : "#jobs." + jobKey) + ")";
}

export function criticalPath(run: HistoryRun, jobs: readonly HistoryJob[]) {
  const definition = run.definition;
  if (definition === null || run.definitionResolution !== "resolved" || run.definitionEvidence === undefined || !isAnalyzable(definition)) {
    return { reason: "UNVERIFIED_WORKFLOW_DEFINITION" };
  }
  const { graph, attributions, issues, instanceCount } = attributeWorkflowJobs(definition, jobs, run.definitionEvidence.refs);
  if (issues[0] !== undefined) return { reason: issueReason(issues[0]) };
  const durations = new Map<string, number>();
  for (const [index, job] of jobs.entries()) {
    if (job.conclusion !== "success" || job.durationMillis === null) return { reason: "INCOMPLETE_JOB_EXECUTION" };
    const match = attributions[index]!;
    if (!match.ok) return { reason: issueReason(match.issue) };
    durations.set(match.instance.key, job.durationMillis);
  }
  if (durations.size !== instanceCount) return { reason: "MISSING_JOB_INSTANCES" };
  const timingGraph = timingGraphOf(graph);
  const path = criticalWork(timingGraph, durations);
  return path === null ? { reason: "INVALID_JOB_GRAPH" } : { millis: path.duration, jobs: path.groups, criticalLeaves: path.jobs, timingGraph, durations, attributions };
}

function summarise(values: readonly Timing[], total: number, measurement: string, includeExclusions = false) {
  const samples = values.filter((item): item is number => typeof item === "number");
  const value = median(samples);
  const basis = "median " + measurement + " across " + samples.length + "/" + total + " observed runs";
  if (value !== null && !includeExclusions) return { metric: knownSeconds(secondsFromMillis(value), basis), samples };
  const reasons = [...new Set(values.flatMap((item) => typeof item === "number" ? [] : [item.reason]))].sort();
  if (value === null) return { metric: unknownSeconds(basis, reasons.join(", ") || "HISTORY_EMPTY"), samples };
  const details = reasons.slice(0, 3);
  if (reasons.length > details.length) details.push(String(reasons.length - details.length) + " more");
  const explainedBasis = details.length === 0 ? basis : basis + ". Exclusions (" + details.join(", ") + ")";
  return { metric: knownSeconds(secondsFromMillis(value), explainedBasis), samples };
}

export function analyseHistoryTimings(history: HistoryBundle): HistoryTimings {
  const queues: Timing[] = [], spans: Timing[] = [], paths: Timing[] = [];
  const byDefinition = new Map<string, WorkflowPaths>();
  const missing = new Set(history.missingScopes.filter((scope) => scope.family === "jobs"
    && (scope.attempt === 1 || scope.attempt === null)).map((scope) => scope.runId));
  for (const run of history.runs) {
    const startedAt = run.attempt === 1 && (run.timing?.status === "completed" || run.timing?.status === "in_progress")
      ? run.timing.startedAt : null;
    queues.push(durationMillisBetween(run.createdAt, startedAt) ?? {
      reason: run.attempt === 1 ? "QUEUE_TIMESTAMPS_UNAVAILABLE" : "FIRST_ATTEMPT_START_UNAVAILABLE",
    });
    const jobs = run.jobs.filter((job) => job.attempt === 1);
    if (run.attempt !== 1 || run.timing?.status !== "completed" || jobs.length === 0 || missing.has(null) || missing.has(run.runId)) {
      spans.push({ reason: "COMPLETE_FIRST_ATTEMPT_REQUIRED" });
      paths.push({ reason: "COMPLETE_FIRST_ATTEMPT_REQUIRED" });
      continue;
    }
    const executed = jobs.filter((job) => job.conclusion !== "skipped");
    const ends = executed.map((job) => startedAt === null || job.durationMillis === null
      || durationMillisBetween(startedAt, job.startedAt) === null ? null : durationMillisBetween(startedAt, job.completedAt));
    spans.push(ends.length === 0 || ends.some((end) => end === null) ? { reason: "EXECUTION_TIMESTAMPS_UNAVAILABLE" }
      : ends.reduce<number>((last, end) => Math.max(last, end ?? 0), 0));

    const path = criticalPath(run, jobs);
    if (path.reason !== undefined) {
      paths.push({ reason: path.reason });
      continue;
    }
    paths.push(path.millis);
    const key = workflowTimingKey(run.definition!);
    const counts = byDefinition.get(key) ?? { runs: 0, matrix: new Map<string, { spreads: number[]; work: number[] }>(), occurrences: new Map<string, number>() };
    counts.runs++;
    for (const group of path.timingGraph.ordered) {
      if (group.legs.length < 2 || !group.legs.every(leg => typeof leg === "string")) continue;
      const values = group.legs.map(leg => path.durations.get(leg as string)!);
      const entry = counts.matrix.get(group.key) ?? { spreads: [], work: [] };
      entry.spreads.push((Math.max(...values) - Math.min(...values)) / 1000);
      entry.work.push(values.reduce((sum,n) => sum + n, 0) / 1000);
      counts.matrix.set(group.key, entry);
    }
    for (const job of path.jobs) counts.occurrences.set(job, (counts.occurrences.get(job) ?? 0) + 1);
    byDefinition.set(key, counts);
  }
  const total = history.runs.length;
  const queue = summarise(queues, total, "first-attempt queue time");
  const span = summarise(spans, total, "first-attempt execution span");
  const path = summarise(paths, total, "first-attempt critical-path work", true);
  return { byDefinition, metrics: {
    queueSeconds: queue.metric, executionSpanSeconds: span.metric, criticalPathWorkSeconds: path.metric,
  }, samplesMillis: {
    queueSeconds: queue.samples, executionSpanSeconds: span.samples, criticalPathWorkSeconds: path.samples,
  } };
}
