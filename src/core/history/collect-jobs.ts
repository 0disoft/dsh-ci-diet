import type { GitHubClient, GitHubRun } from "../../adapters/github/client.ts";
import { API_VERSION } from "../../adapters/github/transport.ts";
import { GitHubError } from "../../adapters/github/errors.ts";
import { isCommitSha } from "../../adapters/github/workflow-evidence.ts";
import { workflowFilePath } from "./definitions.ts";
import { durationMillisBetween, skuForLabels, type HistoryJob } from "./model.ts";
import type { MissingScope } from "../contracts/schema.ts";
import type { SyncObservations } from "./checkpoint.ts";
import { mapWithConcurrency } from "../support/concurrency.ts";
const JOB_PAGE_SIZE = 100;

/** Keep the machine code with the human message when a collection step degrades. */
export function failureReason(error: unknown, fallback: string): string {
  if (error instanceof GitHubError) return error.code + ": " + error.message;
  return error instanceof Error ? error.message : fallback;
}

export function missingScope(
  partial: Omit<
    MissingScope,
    "runId" | "attempt" | "path" | "pullRequest" | "branch" | "from" | "to"
  > &
    Partial<MissingScope>,
): MissingScope {
  return {
    family: partial.family,
    resource: partial.resource,
    runId: partial.runId ?? null,
    attempt: partial.attempt ?? null,
    path: partial.path ?? null,
    pullRequest: partial.pullRequest ?? null,
    branch: partial.branch ?? null,
    from: partial.from ?? null,
    to: partial.to ?? null,
    reason: partial.reason,
    resumable: partial.resumable,
  };
}

export interface CollectedRun {
  readonly run: GitHubRun;
  readonly workflowPath: string;
  readonly attempts: number;
  readonly jobs: HistoryJob[];
  readonly pullRequestNumbers: readonly number[];
  readonly jobsFetched: number;
  readonly jobsPageTruncated: boolean;
  readonly runMissingScopes: readonly MissingScope[];
}

export async function collectJobs(
  runs: GitHubRun[],
  concurrency: number,
  workflowPaths: Map<number, string>,
  effectiveClient: GitHubClient,
  observations: SyncObservations,
  signal: AbortSignal,
  now: Date,
) {
  return mapWithConcurrency(
    runs,
    concurrency,
    async (run): Promise<CollectedRun> => {
      signal?.throwIfAborted();
      const workflowPath = workflowFilePath(run, workflowPaths);
      const pullRequestNumbers = (run.pull_requests ?? []).map((pull) => pull.number);
      const jobs: HistoryJob[] = [];
      const runMissingScopes: MissingScope[] = [];
      let fetched = 0;
      let pageTruncated = false;
      const attempts = Math.max(1, run.run_attempt);
      for (let attempt = attempts; attempt >= 1; attempt -= 1) {
        signal?.throwIfAborted();
        const key = JSON.stringify([
          API_VERSION,
          "jobs-with-runner-group",
          run.id,
          attempt,
          workflowPath,
          run.head_sha,
          run.created_at,
        ]);
        const finalized =
          isCommitSha(run.head_sha) &&
          (attempt < attempts ||
            (run.status === "completed" && typeof run.conclusion === "string"));
        const cached = finalized ? observations.cached(key) : undefined;
        if (
          cached?.kind === "jobs" &&
          cached.jobs.every(
            (job) =>
              job?.runId === String(run.id) &&
              job.attempt === attempt &&
              job.workflowPath === workflowPath,
          )
        ) {
          for (const job of cached.jobs) jobs.push(job);
          fetched += cached.jobs.length;
          observations.reused.attempts++;
          continue;
        }
        const jobIds = new Set<number>();
        let paginationChanged = false;
        let reportedJobCount = 0;
        let totalStable = true;
        let expectedJobs: number | null = null;
        let allTerminal = true;
        const firstJob = jobs.length;
        try {
          for (let page = 1; page <= 10; page += 1) {
            const result = await effectiveClient.attemptJobs(run.id, attempt, page, JOB_PAGE_SIZE);
            signal.throwIfAborted();
            // Count against the largest total for this attempt, not a later,
            // smaller page total or another attempt's independently listed jobs.
            if (
              result.totalCount !== null &&
              Number.isSafeInteger(result.totalCount) &&
              result.totalCount >= 0
            ) {
              if (expectedJobs !== null && expectedJobs !== result.totalCount) totalStable = false;
              expectedJobs = result.totalCount;
              reportedJobCount = Math.max(reportedJobCount, result.totalCount);
            } else totalStable = false;
            const previousCount = jobIds.size;
            for (const job of result.items) {
              if (
                job.status !== "completed" ||
                typeof job.conclusion !== "string" ||
                !Number.isSafeInteger(job.id) ||
                job.id < 1
              )
                allTerminal = false;
              // Keep one observation per attempt/job, so overlapping pages cannot
              // inflate timeout cohorts or scenario evidence.
              if (jobIds.has(job.id)) {
                paginationChanged = true;
                continue;
              }
              jobIds.add(job.id);
              fetched += 1;
              const durationMillis =
                job.started_at === null
                  ? null
                  : durationMillisBetween(job.started_at, job.completed_at);
              if (job.conclusion === "success" && durationMillis === null) allTerminal = false;
              jobs.push({
                jobId: String(job.id),
                runId: String(run.id),
                attempt,
                name: job.name,
                workflowPath,
                conclusion: job.conclusion,
                startedAt: job.started_at ?? "",
                completedAt: job.completed_at,
                durationMillis,
                labels: job.labels ?? [],
                runnerGroupName: job.runner_group_name ?? null,
                runnerName: job.runner_name ?? null,
                sku: job.runner_group_name && job.runner_group_name !== "GitHub Actions"
                  ? null : skuForLabels(job.labels ?? []),
              });
            }
            if (!result.hasNext) {
              if (!paginationChanged && jobIds.size < reportedJobCount) {
                runMissingScopes.push(
                  missingScope({
                    family: "jobs",
                    resource: "actions.runs.jobs",
                    runId: String(run.id),
                    attempt,
                    reason: "JOB_COLLECTION_INCOMPLETE",
                    resumable: true,
                  }),
                );
              }
              if (
                finalized &&
                allTerminal &&
                totalStable &&
                !paginationChanged &&
                jobIds.size > 0 &&
                expectedJobs === jobIds.size
              ) {
                observations.record({
                  kind: "jobs",
                  key,
                  at: now.getTime(),
                  jobs: jobs.slice(firstJob),
                });
              }
              break;
            }
            if (jobIds.size === previousCount) {
              paginationChanged = true;
              break;
            }
            if (page === 10) {
              pageTruncated = true;
              runMissingScopes.push(
                missingScope({
                  family: "jobs",
                  resource: "actions.runs.jobs",
                  runId: String(run.id),
                  attempt,
                  reason: "JOB_PAGE_LIMIT_REACHED",
                  resumable: true,
                }),
              );
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
          runMissingScopes.push(
            missingScope({
              family: "jobs",
              resource: "actions.runs.jobs",
              runId: String(run.id),
              attempt,
              reason: failureReason(error, "JOBS_UNAVAILABLE"),
              resumable: true,
            }),
          );
        }
        if (paginationChanged) {
          runMissingScopes.push(
            missingScope({
              family: "jobs",
              resource: "actions.runs.jobs",
              runId: String(run.id),
              attempt,
              reason: "JOB_PAGINATION_CHANGED",
              resumable: true,
            }),
          );
        }
      }
      return {
        run,
        workflowPath,
        attempts,
        jobs,
        pullRequestNumbers,
        jobsFetched: fetched,
        jobsPageTruncated: pageTruncated,
        runMissingScopes,
      };
    },
    { signal },
  );
}
