import { t } from "../../shared/i18n/index.ts";
import type { HistoryBundle, HistoryRun } from "../history/model.ts";
import { notApplicableSeconds } from "../savings/metrics.ts";
import { RULE_METADATA } from "./registry.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";
import { analyzableRuns, jobSeconds, millis } from "./history-utils.ts";
import { buildFinding } from "./types.ts";

const MAX_GAP_MS = 7 * 86400_000;
interface Sample {
  run: HistoryRun;
  definition: WorkflowDefinition;
  at: number;
  seconds: number;
}

function purpose(root: WorkflowDefinition) {
  const text = [root, ...(root.calledWorkflows ?? [])].flatMap(workflow => [
    workflow.path, workflow.name, ...workflow.jobs.flatMap(job => [
      job.key, job.displayName, job.reusableWorkflow, ...job.steps.flatMap(step => [step.name, step.uses, step.run]),
    ]),
  ]).join(" ");
  if (/security|codeql|trivy|snyk|vulnerab|dependabot|\baudit\b/i.test(text)) return "security";
  if (/refresh|sync|fetch[-_ ]?data|curl |wget |update[-_ ]?(data|feed)/i.test(text)) return "refresh";
  if (/nightly|daily|weekly|monthly|expire|\b(date|today|clock)\b/i.test(text)) return "time";
  return "general";
}

function runnerSeconds(run: HistoryRun) {
  const ids = new Set<string>();
  let seconds = 0;
  for (const job of run.jobs) {
    if (job.runId !== run.runId || job.attempt !== 1 || ids.has(job.jobId)) return null;
    ids.add(job.jobId);
    if (job.conclusion === "skipped") continue;
    const value = jobSeconds(job);
    if (job.conclusion !== "success" || value === null || !Number.isFinite(value)) return null;
    seconds += value;
  }
  return seconds > 0 ? seconds : null;
}

function review(samples: Sample[]) {
  const { run, definition, at } = samples[0]!;
  const category = purpose(definition);
  const titleKey = `finding.CD002.repeat.${category}` as const;
  const textKey = "finding.CD002.repeat.text";
  const params = {
    workflow: run.workflowPath, event: run.event, commit: run.headSha.slice(0, 12), category,
    count: samples.length, seconds: Math.round(samples.slice(1).reduce((sum, sample) => sum + sample.seconds, 0)),
    span: Math.round((samples[samples.length - 1]!.at - at) / 1000),
  };
  return buildFinding({
    ruleId: "CD002", ruleVersion: RULE_METADATA.CD002.version, workflowPath: run.workflowPath, workflowHash: definition.sha256,
    title: t(titleKey, params, "en"), renderedText: t(textKey, params, "en"), message: { titleKey, textKey, params },
    evidenceLevel: "observed", patchability: "review-only",
    evidenceRefs: samples.map(sample => "run:" + sample.run.runId),
    assumptions: ["The first run is the baseline. Inputs and external state can change between runs."],
    blockers: ["RUN_EQUIVALENCE_UNVERIFIED"],
    standaloneRunnerSeconds: notApplicableSeconds("Observed repeat work is not verified savings."),
    identity: { repeat: run.runId, sha: run.headSha, event: run.event, branch: run.headBranch },
  });
}

export function repeatedRuns(history: HistoryBundle) {
  const groups = new Map<string, Sample[]>();
  const ids = new Set<string>();
  for (const { run, definition } of analyzableRuns(history)) {
    const at = millis(run.createdAt);
    if (at === null || run.attempt !== 1 || run.conclusion !== "success" || ids.has(run.runId)
      || run.definitionResolution !== "resolved" || run.definitionEvidence?.kind !== "commit"
      || run.definitionEvidence.refs[0] !== run.headSha || !/^[a-f0-9]{40}$/i.test(run.headSha)
      || run.workflowPath !== definition.path || !["push", "schedule", "workflow_dispatch"].includes(run.event)) continue;
    const seconds = runnerSeconds(run);
    if (seconds === null) continue;
    ids.add(run.runId);
    const key = JSON.stringify([definition.path, definition.sha256, run.headSha, run.headBranch, run.event]);
    const group = groups.get(key) ?? [];
    group.push({ run, definition, at, seconds });
    groups.set(key, group);
  }
  const findings = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.at - b.at || a.run.runId.localeCompare(b.run.runId));
    let series: Sample[] = [];
    for (const sample of group) {
      const last = series.at(-1);
      if (last && sample.at - last.at > MAX_GAP_MS) {
        if (series.length >= 3) findings.push(review(series));
        series = [];
      }
      if (last?.at !== sample.at) series.push(sample);
    }
    if (series.length >= 3) findings.push(review(series));
  }
  return findings;
}
