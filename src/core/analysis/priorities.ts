import { jobScenario } from "../savings/intervals.ts";
import { tier, type Goal } from "../../shared/goals.ts";
import type { AnalysisReport, Finding } from "../contracts/schema.ts";
import { composeCoverage } from "./coverage.ts";
import { RULE_METADATA } from "../rules/registry.ts";

function affectedRun(finding: Finding) {
  // CD001 lists the superseded run first and its replacement second.
  return finding.evidenceRefs.find(ref => ref.startsWith("run:"))?.split("#")[0];
}

/** A relative review order within one report. Scores are never additive savings. */
export function prioritize(report: Pick<AnalysisReport, "coverage" | "findings"> & Partial<Pick<AnalysisReport,"normalizedInputs" | "pricingSnapshot">>, goal: Goal = "cost") {
  // Price each candidate in isolation using the report's original runner rates.
  const prices = new Map<string,number|null>();
  const rates = new Map<string,number>(report.pricingSnapshot?.rows.map(row => [row.sku,row.usdPerMinuteMicro]));
  for (const job of report.normalizedInputs?.jobs ?? []) {
    const rate = job.sku.status === "known" ? rates.get(job.sku.value ?? "") : undefined;
    const grouped = new Map<string,typeof job.removals>();
    for (const removal of job.removals) {
      const group = grouped.get(removal.findingId) ?? [];
      group.push(removal);
      grouped.set(removal.findingId, group);
    }
    for (const [id,intervals] of grouped) {
      const previous = prices.get(id);
      if (previous === null || rate === undefined) { prices.set(id,null); continue; }
      const {baselineMinutes,scenarioMinutes} = jobScenario(job.durationMillis,intervals);
      const total = (previous ?? 0) + (baselineMinutes-scenarioMinutes)*rate;
      prices.set(id, Number.isSafeInteger(total) ? total : null);
    }
  }
  const overlaps = new Map<string, number>();
  const affected = (row: Finding) => row.ruleId === "CD002" || row.ruleId === "CD005"
    ? [...new Set(row.evidenceRefs.filter(ref => ref.startsWith("run:")).map(ref => ref.split("#")[0]!))]
    : [affectedRun(row)].filter((ref): ref is string => !!ref);
  const occurrences = new Map<string, Set<string>>();
  const group = (row: Finding) => row.ruleId + ":" + row.workflowPath;
  for (const row of report.findings) {
    const refs = affected(row);
    for (const ref of refs) overlaps.set(ref, (overlaps.get(ref) ?? 0) + 1);
    if (row.ruleId === "CD002" || !refs.length) continue;
    const runs = occurrences.get(group(row)) ?? new Set<string>();
    for (const ref of refs) runs.add(ref);
    occurrences.set(group(row), runs);
  }
  const levels = new Map<Finding["ruleId"], ReturnType<typeof composeCoverage>["level"]>();
  return report.findings.map(finding => {
    const { ruleId, evidenceLevel, patchability, blockers, standaloneRunnerSeconds: metric } = finding;
    let level = levels.get(ruleId);
    if (level === undefined) {
      level = composeCoverage(report.coverage, ruleId).level;
      levels.set(ruleId, level);
    }
    const seconds = metric.status === "known" && metric.value !== null ? Number(metric.value) : null;
    const runs = ruleId === "CD002" ? (finding.evidenceRefs.filter(ref => ref.startsWith("run:")).length || null)
      : occurrences.get(group(finding))?.size ?? null;
    const blocked = blockers.length > 0 || patchability === "blocked" || level === "skip";
    const patch = RULE_METADATA[ruleId].patch !== false && patchability === "eligible";
    const risk = blocked ? "blocked" : RULE_METADATA[ruleId].risk;
    const evidence = { full: 1, subset: 0.75, degrade: 0.5, skip: 0 }[level]
      * { observed: 1, inferred: 0.75, static: 0.5 }[evidenceLevel];
    const recurrence = 1 + Math.min(4, (runs ?? 1) - 1) * 0.1;
    const score = seconds !== null && seconds > 0 && Number.isFinite(seconds) && !blocked
      ? seconds * recurrence * evidence * (risk === "elevated" ? 0.75 : 1) * (patch ? 1 : 0.8) : null;
    const { criticalRuns, evaluatedRuns } = finding.message?.params ?? {};
    const criticalShare = ruleId === "CD004" && typeof criticalRuns === "number" && typeof evaluatedRuns === "number"
      && evaluatedRuns > 0 ? criticalRuns / evaluatedRuns : null;
    const priority = { modeledMicroUsd: prices.get(finding.findingId) ?? null, criticalShare, sharedRuns: affected(finding).filter(ref => overlaps.get(ref)! > 1), seconds, runs, level, evidenceLevel, risk, patchability, blockers, score,
      reason: blocked ? "blocked" : score === null ? "unquantified" : "ranked" };
    return { finding, priority };
  }).sort((a, b) => tier(goal, b.finding.ruleId, b.priority) - tier(goal, a.finding.ruleId, a.priority)
    || (b.priority.score ?? -1) - (a.priority.score ?? -1)
    || (a.finding.findingId < b.finding.findingId ? -1 : a.finding.findingId > b.finding.findingId ? 1 : 0));
}
