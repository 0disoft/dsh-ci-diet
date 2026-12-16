import { criticalWork, timingTopologyKey } from "./critical-work.ts";
import { criticalPath } from "./history-timings.ts";
import type { HistoryBundle } from "../history/model.ts";
import { median } from "../savings/median.ts";

export function simulate(history: HistoryBundle, workflow: string, job: string, percent: number) {
  if (!(percent > 0 && percent <= 100) || !job || !workflow) throw new Error("INVALID_SCENARIO");
  const path = workflow.includes("/") ? workflow : ".github/workflows/" + workflow;
  const gaps = new Set(history.missingScopes.filter(s => s.family === "jobs" && (s.attempt === 1 || s.attempt === null)).map(s => s.runId));
  const groups = new Map<string, { baseline: number; projected: number; runner: number; critical: boolean; slowest: string }[]>();
  let excluded = 0;
  for (const run of history.runs) {
    if (run.workflowPath !== path) continue;
    excluded++;
    if (run.attempt !== 1 || run.conclusion !== "success" || run.timing?.status !== "completed" || gaps.has(null) || gaps.has(run.runId)) continue;
    const jobs = run.jobs.filter(j => j.attempt === 1);
    const verified = criticalPath(run, jobs);
    if ("reason" in verified) continue;
    const times = new Map(verified.durations);
    let runner = 0, longest = -1, slowest = "";
    for (const [i, match] of verified.attributions.entries()) {
      if (!match.ok || match.instance.call || match.instance.job.key !== job) continue;
      const key = match.instance.key;
      const duration = times.get(key)!;
      const saved = duration * (percent / 100);
      times.set(key, duration - saved);
      runner += saved;
      if (duration > longest) { longest = duration; slowest = jobs[i]!.name; }
    }
    if (longest < 0) continue;
    const projected = criticalWork(verified.timingGraph, times);
    if (!projected) continue;
    const scope = run.definition!.sha256 + ":" + timingTopologyKey(verified.timingGraph);
    const samples = groups.get(scope) ?? [];
    samples.push({ baseline: verified.millis / 1000, projected: projected.duration / 1000, runner: runner / 1000,
      critical: verified.jobs.includes(job), slowest });
    groups.set(scope, samples);
    excluded--;
  }
  return { workflow: path, job, percent, excluded, model: "Dependency work only. Queue, capacity and external delays excluded.",
    scenarios: [...groups].map(([scope, rows]) => ({ scope, samples: rows.length, criticalRuns: rows.filter(r => r.critical).length,
      baselineSeconds: median(rows.map(r => r.baseline)), projectedSeconds: median(rows.map(r => r.projected)),
      completionReductionSeconds: median(rows.map(r => r.baseline - r.projected)), runnerReductionSeconds: median(rows.map(r => r.runner)),
      slowestLegs: [...new Set(rows.map(r => r.slowest))] })) };
}
