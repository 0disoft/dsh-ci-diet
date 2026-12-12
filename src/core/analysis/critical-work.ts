import { MAX_CALL_DEPTH, MAX_EXPANDED_JOBS } from "../workflow/reusable.ts";
import { digestOf } from "../../shared/cdj1.ts";
import type { WorkflowGraph } from "../workflow/attribution.ts";

interface TimingGroup {
  readonly key: string;
  readonly needs: readonly string[];
  readonly legs: readonly (string | TimingGraph)[];
}

/** A verified topology contains job identities only, with no workflow source or step data. */
export interface TimingGraph {
  readonly ordered: readonly TimingGroup[];
}

const GRAPHS = new WeakMap<WorkflowGraph, TimingGraph>();

export function timingGraphOf(graph: WorkflowGraph): TimingGraph {
  const cached = GRAPHS.get(graph);
  if (cached !== undefined) return cached;
  const projected = { ordered: graph.ordered.map(({ key, needs, work }) => ({
    key, needs, legs: work.map((leg) => "instance" in leg ? leg.instance.key : timingGraphOf(leg.called)),
  })) };
  GRAPHS.set(graph, projected);
  return projected;
}

/** Source order does not change the topology of an otherwise identical DAG. */
export function timingTopologyKey(graph: TimingGraph): string {
  const groups = graph.ordered.map(({ key, needs, legs }) => [
    key, [...needs].sort(), legs.map((leg) => typeof leg === "string" ? "job:" + leg : "call:" + timingTopologyKey(leg)).sort(),
  ] as const);
  return digestOf(groups.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
}

interface CriticalWork {
  readonly duration: number;
  readonly groups: readonly string[];
  readonly jobs: readonly string[];
  readonly pathKey: string;
}

interface LegWork {
  readonly duration: number;
  readonly jobs: readonly string[];
  readonly pathKey: string;
}

interface GroupWork {
  readonly start: number;
  readonly finish: number;
  readonly duration: number;
  readonly legs: readonly LegWork[];
}

function evaluateGraph(graph: TimingGraph, durations: ReadonlyMap<string, number>, seen: Set<string>, depth: number, budget: { remaining: number }): CriticalWork | null {
  if (depth > MAX_CALL_DEPTH || !Array.isArray(graph?.ordered) || graph.ordered.length === 0 || graph.ordered.length > durations.size) return null;
  const completed = new Map<string, GroupWork>();
  let longest = 0;
  for (const { key, needs, legs } of graph.ordered) {
    if (typeof key !== "string" || completed.has(key) || !Array.isArray(needs) || !Array.isArray(legs)
      || (budget.remaining -= 1 + legs.length) < 0 || legs.length === 0 || legs.length > durations.size || new Set(needs).size !== needs.length
      || needs.some((parent) => !completed.has(parent))) return null;
    const start = needs.reduce((latest, parent) => Math.max(latest, completed.get(parent)!.finish), 0);
    const work: LegWork[] = [];
    let duration = 0;
    for (const leg of legs) {
      if (typeof leg === "string") {
        const time = durations.get(leg);
        if (time === undefined || !Number.isFinite(time) || time < 0 || seen.has(leg)) return null;
        seen.add(leg);
        work.push({ duration: time, jobs: [leg], pathKey: leg });
        duration = Math.max(duration, time);
      } else {
        const called = evaluateGraph(leg, durations, seen, depth + 1, budget);
        if (called === null) return null;
        work.push(called);
        duration = Math.max(duration, called.duration);
      }
    }
    const finish = start + duration;
    completed.set(key, { start, finish, duration, legs: work });
    longest = Math.max(longest, finish);
  }
  if (!Number.isFinite(longest)) return null;

  const criticalGroups = new Set<string>();
  const criticalJobs = new Set<string>();
  const path = new Map<string, readonly [readonly string[], readonly string[]]>();
  // Include tied branches and the edges that actually join critical jobs.
  // Matrix/call fan-in waits for all legs, so only the slowest legs are critical.
  for (let index = graph.ordered.length - 1; index >= 0; index--) {
    const group = graph.ordered[index]!;
    const { start, finish, duration, legs } = completed.get(group.key)!;
    if (finish !== longest && !criticalGroups.has(group.key)) continue;
    criticalGroups.add(group.key);
    const parents = group.needs.filter((parent: string) => completed.get(parent)!.finish === start);
    for (const parent of parents) criticalGroups.add(parent);
    const criticalLegs = legs.filter((leg) => leg.duration === duration);
    for (const leg of criticalLegs) for (const job of leg.jobs) criticalJobs.add(job);
    path.set(group.key, [parents.sort(), criticalLegs.map((leg) => leg.pathKey).sort()]);
  }
  const pathKey = digestOf([...path].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return { duration: longest, groups: [...criticalGroups], jobs: [...criticalJobs].sort(), pathKey };
}

/** Calculate a critical path only when every duration belongs to one graph leaf. */
export function criticalWork(graph: TimingGraph, durations: ReadonlyMap<string, number>): CriticalWork | null {
  const seen = new Set<string>();
  const result = evaluateGraph(graph, durations, seen, 0, { remaining: MAX_EXPANDED_JOBS });
  return seen.size === durations.size ? result : null;
}
