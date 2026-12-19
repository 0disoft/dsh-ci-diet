import { digestOf } from "../../shared/cdj1.ts";
import { type TimingGraph, timingTopologyKey } from "./critical-work.ts";
import { criticalPath } from "./history-timings.ts";
import type { HistoryBundle, HistoryRun } from "../history/model.ts";
import { median } from "../savings/median.ts";
import { verifiedJobDigest } from "./run-comparison.ts";

export interface Reduction {
  job: string;
  reducePercent: number;
  caller?: string;
  leg?: string;
}
export function scenarioJobs(value: unknown): Reduction[] {
  const jobs = (value as { jobs?: Reduction[] })?.jobs;
  if (
    !Array.isArray(jobs) ||
    !jobs.length ||
    jobs.length > 8 ||
    Object.keys(value as object).some((k) => k !== "jobs") ||
    jobs.some(
      (j) =>
        !j ||
        typeof j.job !== "string" ||
        !j.job.trim() ||
        !Number.isFinite(j.reducePercent) ||
        j.reducePercent <= 0 ||
        j.reducePercent > 100 ||
        Object.keys(j).some((k) => !["job", "reducePercent", "caller", "leg"].includes(k)) ||
        [j.caller, j.leg].some((s) => s !== undefined && (typeof s !== "string" || !s.trim())),
    )
  )
    throw new Error("INVALID_SCENARIO");
  return jobs;
}

export function simulate(history: HistoryBundle, workflow: string, job: string, percent: number) {
  return { ...simulateJobs(history, workflow, [{ job, reducePercent: percent }]), job, percent };
}

// criticalPath already verified the graph and every leaf. Variants change only
// durations, so a forward pass suffices without reconstructing the critical path.
function projectedMillis(graph: TimingGraph, times: ReadonlyMap<string, number>): number {
  const finishes = new Map<string, number>();
  let longest = 0;
  for (const { key, needs, legs } of graph.ordered) {
    let start = 0, duration = 0;
    for (const parent of needs) start = Math.max(start, finishes.get(parent)!);
    for (const leg of legs) {
      duration = Math.max(duration, typeof leg === "string" ? times.get(leg)! : projectedMillis(leg, times));
    }
    const finish = start + duration;
    finishes.set(key, finish);
    longest = Math.max(longest, finish);
  }
  return longest;
}

export function simulateJobs(history: HistoryBundle, workflow: string, input: Reduction[]) {
  return simulateBatch(history, [{ workflow, input }])[0]!;
}

/** Independent scenarios share one run's verified graph, never budgets or trial results. */
export function simulateBatch(history: HistoryBundle, requests: { workflow: string; input: Reduction[] }[]) {
  if (!requests.length) return [];
  const simulations = requests.map(({ workflow, input }) => createSimulation(workflow, input));
  const gaps = new Set(
    history.missingScopes
      .filter((s) => s.family === "jobs" && (s.attempt === 1 || s.attempt === null))
      .map((s) => s.runId),
  );
  for (const run of history.runs) {
    const matching = simulations.filter(simulation => simulation.path === run.workflowPath);
    if (!matching.length) continue;
    const prepared = prepareRun(run, gaps);
    for (const simulation of matching) simulation.add(prepared);
  }
  return simulations.map(simulation => simulation.finish());
}

function prepareRun(run: HistoryRun, gaps: ReadonlySet<string | null>) {
  if (run.attempt !== 1 || run.conclusion !== "success" || run.timing?.status !== "completed"
    || gaps.has(null) || gaps.has(run.runId)) return "INCOMPLETE_FIRST_ATTEMPT";
  const jobs = run.jobs.filter(j => j.attempt === 1);
  const v = criticalPath(run, jobs);
  if (v.reason !== undefined) return v.reason;
  const identity = v.attributions.map((m, i) => ({
    name: jobs[i]!.name,
    labels: jobs[i]!.labels,
    workflowIdentity: m.ok ? m.instance.key : null,
  }));
  const jobDigest = verifiedJobDigest(identity);
  if (!jobDigest || identity.some(j => !j.labels.length)) return "ENVIRONMENT_UNVERIFIED";
  const workflowHash = run.definition!.sha256, branch = run.headBranch, event = run.event;
  const proof = run.definitionEvidence;
  const pull = event === "pull_request" && proof && proof.kind !== "commit" ? proof.pull : null;
  const topology = timingTopologyKey(v.timingGraph);
  const scope = digestOf([workflowHash, branch, event, pull ? [pull.number, pull.baseBranch] : [], jobDigest, topology]);
  return { jobs, v, workflowHash, branch, event, pull, jobDigest, topology, scope };
}

function createSimulation(workflow: string, input: Reduction[]) {
  const changes = scenarioJobs({ jobs: input });
  if (!workflow) throw new Error("INVALID_SCENARIO");
  const path = workflow.includes("/") ? workflow : ".github/workflows/" + workflow;
  const all = changes.map((_, i) => i);
  const variants = [all];
  if (all.length > 1) for (const i of all) variants.push([i]);
  if (all.length > 2) for (const i of all) for (const j of all) if (i < j) variants.push([i, j]);
  type Trial = {
    baseline: number;
    projected: number;
    runner: number;
    critical: boolean;
    slowest: string;
  };
  const groups = new Map<
    string,
    {
      topology: string;
      pullRequest: number | null;
      baseBranch?: string;
      workflowHash: string;
      branch: string | null;
      event: string;
      jobDigest: string;
      samples: Trial[][];
    }
  >();
  const exclusions: Record<string, number> = {};
  const skip = (reason: string) => {
    exclusions[reason] = (exclusions[reason] ?? 0) + 1;
  };
  let budget = 250000;
  function add(prepared: ReturnType<typeof prepareRun>) {
    if (typeof prepared === "string") return skip(prepared);
    const { jobs, v, workflowHash, branch, event, pull, jobDigest, topology, scope } = prepared;
    const targets = changes.map((c) =>
      v.attributions.flatMap((match, i) => {
        if (!match.ok) return [];
        const node = match.instance;
        const calls: string[] = [];
        for (let call = node.call; call; call = call.parent ?? null) calls.unshift(call.jobKey);
        return c.job === node.job.key &&
          (c.caller ?? "") === calls.join("/") &&
          (!c.leg || c.leg === jobs[i]!.name)
          ? [{ key: node.key, name: jobs[i]!.name }]
          : [];
      }),
    );
    if (targets.some((t) => !t.length)) {
      skip("TARGET_UNAVAILABLE");
      return;
    }
    const keys = targets.flat().map((t) => t.key);
    if (new Set(keys).size !== keys.length) throw new Error("OVERLAPPING_TARGETS");
    if ((budget -= jobs.length * variants.length) < 0) {
      skip("COMPUTE_LIMIT");
      return;
    }
    const group = groups.get(scope) ?? {
      topology,
      pullRequest: pull?.number ?? null,
      ...(pull?.baseBranch == null ? {} : { baseBranch: pull.baseBranch }),
      workflowHash,
      branch,
      event,
      jobDigest,
      samples: variants.map(() => [] as Trial[]),
    };
    for (const [index, variant] of variants.entries()) {
      const times = new Map(v.durations);
      let runner = 0,
        longest = -1,
        slowest = "",
        critical = false;
      for (const i of variant)
        for (const target of targets[i]!) {
          const duration = times.get(target.key)!;
          const saved = duration * (changes[i]!.reducePercent / 100);
          times.set(target.key, duration - saved);
          runner += saved;
          critical ||= v.criticalLeaves.includes(target.key);
          if (duration > longest) {
            longest = duration;
            slowest = target.name;
          }
        }
      group.samples[index]!.push({
        baseline: v.millis / 1000,
        projected: projectedMillis(v.timingGraph, times) / 1000,
        runner: runner / 1000,
        critical,
        slowest,
      });
    }
    groups.set(scope, group);
  }
  const finish = () => ({
    workflow: path,
    changes,
    excluded: Object.values(exclusions).reduce((a, b) => a + b, 0),
    exclusions,
    model: "Dependency work only. Queue, capacity, cache state and external delays excluded.",
    scenarios: [...groups].map(([scope, { samples, ...env }]) => {
      const choices = samples.map((rows, i) => ({
        targets: variants[i]!,
        completionReductionSeconds: median(rows.map((r) => r.baseline - r.projected))!,
        runnerReductionSeconds: median(rows.map((r) => r.runner))!,
      }));
      const best = (key: "completionReductionSeconds" | "runnerReductionSeconds") =>
        [...choices].sort((a, b) => b[key] - a[key] || a.targets.length - b.targets.length)[0]!;
      const rows = samples[0]!;
      return {
        scope,
        ...env,
        samples: rows.length,
        criticalRuns: rows.filter((r) => r.critical).length,
        ...choices[0]!,
        baselineSeconds: median(rows.map((r) => r.baseline)),
        projectedSeconds: median(rows.map((r) => r.projected)),
        slowestLegs: [...new Set(rows.map((r) => r.slowest))],
        choices,
        recommended: {
          latency: best("completionReductionSeconds"),
          runner: best("runnerReductionSeconds"),
        },
      };
    }),
  });
  return { path, add, finish };
}
