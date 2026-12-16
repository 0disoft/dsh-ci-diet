import { digestOf } from "../../shared/cdj1.ts";
import { findingIdFromFingerprint } from "../analysis/fingerprint.ts";
import { attributeWorkflowJobs } from "../workflow/attribution.ts";
import type { HistoryBundle } from "../history/model.ts";
import { supplemental } from "./catalog.ts";

export function retries(history: HistoryBundle) {
  const rule = supplemental.CD010;
  const groups = new Map<
    string,
    {
      workflowPath: string;
      workflowHash: string;
      job: string;
      labels: string[];
      attempts: number;
      milliseconds: number;
      failures: number;
      recovered: Set<string>;
      runs: Set<string>;
    }
  >();
  const seen = new Set<string>();
  const missing = new Set(
    history.missingScopes.filter((s) => s.family === "jobs").map((s) => s.runId),
  );
  let excluded = 0,
    observed = 0,
    unverified = 0;
  for (const run of history.runs) {
    if (run.attempt < 2) continue;
    const prior = new Map<string, string | null>();
    const definition = run.definition;
    const verified =
      definition &&
      run.definitionResolution === "resolved" &&
      run.definitionEvidence &&
      /^[0-9a-f]{40}$/i.test(run.headSha) &&
      !missing.has(null) &&
      !missing.has(run.runId);
    const attempts = new Map<number, (typeof run.jobs)[number][]>();
    for (const job of run.jobs) {
      const key = JSON.stringify([run.runId, job.attempt, job.jobId]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        job.attempt < 1 ||
        job.attempt > run.attempt ||
        job.workflowPath !== run.workflowPath ||
        job.runId !== run.runId
      ) {
        excluded++;
        continue;
      }
      const jobs = attempts.get(job.attempt) ?? [];
      jobs.push(job);
      attempts.set(job.attempt, jobs);
    }
    for (const [attempt, jobs] of [...attempts].sort(([a], [b]) => a - b)) {
      const matches =
        verified && definition
          ? attributeWorkflowJobs(definition, jobs, run.definitionEvidence!.refs).attributions
          : [];
      for (const [i, job] of jobs.entries()) {
        if (job.conclusion === "skipped") continue;
        if (!job.conclusion || job.durationMillis === null || job.durationMillis < 0) {
          excluded++;
          continue;
        }
        if (attempt > 1) observed += job.durationMillis;
        const match = matches[i];
        if (!match?.ok || !definition || !job.labels.length) {
          if (attempt > 1) unverified += job.durationMillis;
          continue;
        }
        const labels = [...job.labels].sort();
        const fingerprint = digestOf([
          rule.id,
          rule.version,
          definition.path,
          definition.sha256,
          match.instance.key,
          labels,
          run.event,
        ]);
        const previous = prior.get(fingerprint);
        prior.set(fingerprint, job.conclusion);
        if (attempt === 1) continue;
        const row = groups.get(fingerprint) ?? {
          workflowPath: definition.path,
          workflowHash: definition.sha256,
          job: job.name,
          labels,
          attempts: 0,
          milliseconds: 0,
          failures: 0,
          recovered: new Set<string>(),
          runs: new Set<string>(),
        };
        row.attempts++;
        row.runs.add(run.runId);
        row.milliseconds += job.durationMillis;
        if (job.conclusion === "failure") row.failures++;
        if (previous === "failure" && job.conclusion === "success") row.recovered.add(run.runId);
        groups.set(fingerprint, row);
      }
    }
  }
  const rows = [...groups]
    .map(([fingerprint, { runs, recovered, milliseconds, ...scope }]) => ({
      ...scope,
      ruleId: rule.id,
      ruleVersion: rule.version,
      fingerprint,
      findingId: findingIdFromFingerprint(fingerprint),
      retrySeconds: milliseconds / 1000,
      runIds: [...runs].sort(),
      recoveredRuns: [...recovered].sort(),
      instabilityCandidate: recovered.size >= 2,
      reviewable: true,
      provenance: "observed" as const,
    }))
    .sort((a, b) => b.retrySeconds - a.retrySeconds || a.fingerprint.localeCompare(b.fingerprint));
  return {
    contract: "advisory-v1",
    reportId:
      "retry_" +
      digestOf(JSON.stringify([history.repositoryId, history.requestedTo, rows])).slice(7, 31),
    observedRetrySeconds: observed / 1000,
    unverifiedSeconds: unverified / 1000,
    excluded,
    partial: !!(excluded || missing.size || history.coverage.history.status !== "complete"),
    rows,
  };
}
