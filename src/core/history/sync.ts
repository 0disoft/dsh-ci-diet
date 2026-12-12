import type { Config, Dimension, MissingScope } from "../contracts/schema.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";
import { GitHubError } from "../../adapters/github/errors.ts";
import { RequestBudget } from "../../adapters/github/budget.ts";
import { API_VERSION, GhTransport, readGhVersion } from "../../adapters/github/transport.ts";
import { GitHubClient, MAX_CONTENT_BYTES } from "../../adapters/github/client.ts";
import type { GitHubRun } from "../../adapters/github/client.ts";
import { isCommitSha, readLocalWorkflowCalls, resolveWorkflowEvidence, splitWorkflowRef } from "../../adapters/github/workflow-evidence.ts";
import { incrementalWindow, indexRun, SyncObservations, type CheckpointStore } from "./checkpoint.ts";
import { durationMillisBetween, skuForLabels } from "./model.ts";
import { DEFAULT_SYNC_DEADLINE_MS } from "../policy/constants.ts";
import { collectionNeeds, DEFAULT_ENABLED_RULES } from "../rules/registry.ts";
import { withDeadline } from "../support/deadline.ts";
import { mapWithConcurrency } from "../support/concurrency.ts";
import { validCollectionWindow, type HistoryWindow } from "./window.ts";
import type { ArtifactRecord, HistoryBundle, HistoryJob, HistoryPull, HistoryRun, ProtectionSnapshot, RetentionSnapshot } from "./model.ts";

const PAGE_SIZE = 100;
const JOB_PAGE_SIZE = 100;
const MAX_ARTIFACT_PAGES = 3;
const MAX_CACHED_WORKFLOW_SOURCES = 16;

export interface SyncResult {
  readonly history: HistoryBundle;
  readonly budget: RequestBudget;
  readonly ghVersion: string;
  readonly requests: GhTransport["measurements"];
  readonly reusedRuns: number;
  readonly reused: Readonly<SyncObservations["reused"]>;
}

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Keep the machine code with the human message when a collection step degrades. */
function failureReason(error: unknown, fallback: string): string {
  if (error instanceof GitHubError) return error.code + ": " + error.message;
  return error instanceof Error ? error.message : fallback;
}

function missingScope(partial: Omit<MissingScope, "runId" | "attempt" | "path" | "pullRequest" | "branch" | "from" | "to"> & Partial<MissingScope>): MissingScope {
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

/** Resolve the repository-relative workflow file a run executed. */
function workflowFilePath(run: GitHubRun, knownPaths: ReadonlyMap<number, string>): string {
  const listed = run.workflow_id === undefined ? undefined : knownPaths.get(run.workflow_id);
  if (listed !== undefined && (run.path === listed || (!/\.ya?ml$/i.test(run.path) && run.path.startsWith(listed + "@")))) return listed;
  // The run may refer to an older filename after the workflow was renamed.
  return splitWorkflowRef(run.path, run.head_branch);
}

/** Reuse parsed definitions across refs without keeping every source in memory. */
function cachedWorkflowParser(): typeof parseWorkflow {
  const sources = new Map<string, Map<string, WorkflowDefinition>>();
  return (path, text) => {
    if (text.length > MAX_CONTENT_BYTES) return parseWorkflow(path, text);
    let paths = sources.get(text);
    const existing = paths?.get(path);
    if (existing !== undefined) return existing;

    const definition = parseWorkflow(path, text);
    if (paths === undefined) {
      paths = new Map();
      sources.set(text, paths);
      if (sources.size > MAX_CACHED_WORKFLOW_SOURCES) {
        const oldest = sources.keys().next();
        if (!oldest.done) sources.delete(oldest.value);
      }
    }
    paths.set(path, definition);
    return definition;
  };
}

export interface SyncOptions {
  readonly enabledRules?: readonly string[];
  readonly owner: string;
  readonly repo: string;
  readonly config: Config;
  readonly now: Date;
  readonly window?: HistoryWindow;
  readonly transport?: GhTransport;
  readonly budget?: RequestBudget;
  readonly runner?: import("../../adapters/github/transport.ts").GhRunner;
  readonly checkpoint?: CheckpointStore;
  readonly discoveryCheckpointScope?: string;
  /** Cancels collection between requests, waits, and stages. */
  readonly signal?: AbortSignal;
  /** Overall bound for the whole collection; defaults to five minutes. */
  readonly deadlineMs?: number;
  /** Called after each run is collected, for interactive progress only. */
  readonly onProgress?: (snapshot: { readonly runsProcessed: number; readonly runsTotal: number; readonly jobsFetched: number }) => void;
}

/** Collect one bounded history window through the read-only transport. */
export async function syncRepositoryHistory(options: SyncOptions): Promise<SyncResult> {
  const deadline = withDeadline(options.signal, options.deadlineMs ?? DEFAULT_SYNC_DEADLINE_MS, "history sync");
  const observations = new SyncObservations(options.checkpoint, options.now);
  try {
    return await collectHistory(options, deadline.signal, observations);
  } finally {
    deadline.dispose();
    observations.flush();
  }
}

async function collectHistory(options: SyncOptions, signal: AbortSignal, observations: SyncObservations): Promise<SyncResult> {
  const { config, now } = options;
  signal.throwIfAborted();
  assertValidDocument("Config", config);
  const historyConfig = config.history;
  const requestedTo = options.window === undefined ? now : new Date(options.window.to);
  const requestedFrom = options.window === undefined
    ? new Date(requestedTo.getTime() - historyConfig.lookbackDays * 86_400_000) : new Date(options.window.from);
  if (options.window !== undefined && !validCollectionWindow(options.window, now)) throw new Error("INVALID_HISTORY_COLLECTION_WINDOW");
  const budget = options.budget ?? new RequestBudget(historyConfig.quotas, historyConfig.maxRequests);
  const concurrency = Math.max(1, Math.min(4, Math.floor(historyConfig.concurrentRequests)));
  const http = !options.transport && !options.runner && process.env.CI_DIET_GITHUB_TRANSPORT === "https";
  const ghVersion = options.transport === undefined && !http ? await readGhVersion(options.runner, signal, historyConfig.requestTimeoutMs) : null;
  const versionLabel = http ? "native-https" : ghVersion ?? "unknown";
  const transport = options.transport ?? new GhTransport({
    budget, http,
    timeoutMs: historyConfig.requestTimeoutMs,
    retries: historyConfig.additionalRetries,
    cache: true,
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(signal === undefined ? {} : { signal }),
  });
  const effectiveClient = new GitHubClient(transport, options.owner, options.repo);
  const missingScopes: MissingScope[] = [];
  let jobsPageTruncated = false;
  const { wantsChangedFiles, wantsProtection, wantsRetention } = collectionNeeds(options.enabledRules ?? DEFAULT_ENABLED_RULES);

  const repository = await effectiveClient.repository();
  if (!Number.isSafeInteger(repository.id) || repository.id < 1 || typeof repository.full_name !== "string"
    || typeof repository.default_branch !== "string" || repository.default_branch === "") throw new Error("REPOSITORY_IDENTITY_UNAVAILABLE");
  observations.open(String(repository.id));
  const defaultBranch = repository.default_branch;

  const discoveryKey = options.discoveryCheckpointScope === undefined ? null
    : JSON.stringify([API_VERSION, "portfolio-discovery", options.discoveryCheckpointScope, defaultBranch,
      requestedFrom.toISOString(), requestedTo.toISOString(), historyConfig.maxRuns]);
  const savedDiscovery = discoveryKey === null ? undefined : observations.cached(discoveryKey);
  const workflows: Array<{ id: number; name: string; path: string; state: string }> = savedDiscovery?.kind === "discovery"
    ? [...savedDiscovery.workflows] : [];
  let workflowCount: number | null = null;
  let inventoryCountsStable = true;
  if (savedDiscovery?.kind !== "discovery") for (let page = 1; page <= 10; page += 1) {
    signal?.throwIfAborted();
    const result = await effectiveClient.workflows(page, PAGE_SIZE);
    if (result.totalCount === null || workflowCount !== null && result.totalCount !== workflowCount) inventoryCountsStable = false;
    workflowCount = result.totalCount;
    for (const workflow of result.items) workflows.push({ id: workflow.id, name: workflow.name, path: workflow.path, state: workflow.state });
    if (!result.hasNext) break;
    if (page === 10) {
      missingScopes.push(missingScope({ family: "discovery", resource: "actions.workflows", reason: "WORKFLOW_LIMIT_REACHED", resumable: true }));
    }
  }

  const indexKey = options.window === undefined && discoveryKey === null && options.checkpoint && historyConfig.maxRuns > PAGE_SIZE
    ? JSON.stringify([API_VERSION, "run-index", defaultBranch, historyConfig.lookbackDays, historyConfig.maxRuns]) : null;
  const delta = indexKey === null ? null : incrementalWindow(observations.cached(indexKey), requestedFrom, requestedTo);
  const runs: GitHubRun[] = savedDiscovery?.kind === "discovery" ? [...savedDiscovery.runs] : [];
  const runIds = new Set<number>();
  let reportedRunCount = 0;
  let previousRunCount: number | null = null;
  let runPaginationChanged = false;
  let runOutsideWindow = false;
  let truncatedByLimit = false;
  let historyError: string | null = null;
  try {
    if (savedDiscovery?.kind !== "discovery") for (let page = 1; runs.length < historyConfig.maxRuns; page += 1) {
      signal?.throwIfAborted();
      const result = await effectiveClient.runs({
        page,
        perPage: PAGE_SIZE,
        createdAfter: isoSeconds(delta?.since ?? requestedFrom),
        // Keep every page in the recorded window: new runs must not displace
        // in-window evidence or consume its maxRuns and request budget.
        createdBefore: isoSeconds(requestedTo),
      });
      if (result.totalCount === null || previousRunCount !== null && result.totalCount !== previousRunCount) inventoryCountsStable = false;
      previousRunCount = result.totalCount;
      // A terminal link is not proof of completeness: GitHub can cap a search.
      // Keep the largest observed total so later deletions cannot hide a gap.
      if (result.totalCount !== null && Number.isSafeInteger(result.totalCount) && result.totalCount >= 0) {
        reportedRunCount = Math.max(reportedRunCount, result.totalCount);
      }
      // Count rows this window refused so dropping the tail is reported even when
      // GitHub served the final page (hasNext is false).
      const previousCount = runs.length;
      let dropped = 0;
      for (const run of result.items) {
        if (options.window !== undefined || delta !== null) {
          const created = Date.parse(run.created_at);
          if (!Number.isFinite(created) || created < (delta?.since ?? requestedFrom).getTime() || created > requestedTo.getTime()) {
            runOutsideWindow = true;
            continue;
          }
        }
        // Offset pages can overlap while new runs arrive. Keep the first
        // observation, never spend a sample slot or job request on its repeat.
        if (runIds.has(run.id)) {
          runPaginationChanged = true;
          continue;
        }
        if (runs.length >= historyConfig.maxRuns) {
          dropped += 1;
          continue;
        }
        runIds.add(run.id);
        runs.push(run);
      }
      if (dropped > 0 || (runs.length >= historyConfig.maxRuns && result.hasNext)) truncatedByLimit = true;
      if (runs.length >= historyConfig.maxRuns) break;
      if (!result.hasNext) break;
      // Deduplication must not turn repeating/empty next pages into an endless
      // walk. Keep the collected evidence and disclose the unstable listing.
      if (runs.length === previousCount) {
        runPaginationChanged = true;
        break;
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
    historyError = failureReason(error, "HISTORY_UNAVAILABLE");
  }
  // Existing limit, churn, and error reasons already explain their incomplete
  // collections. Flag otherwise-silent omissions without issuing extra reads.
  const runListingIncomplete = historyError === null && !truncatedByLimit && !runPaginationChanged
    && runs.length < reportedRunCount;
  const stableListing = inventoryCountsStable && workflowCount === workflows.length && previousRunCount === runs.length
    && new Set(workflows.map(workflow => workflow.id)).size === workflows.length;
  let reusedRuns = 0;
  if (delta !== null) {
    if (!stableListing) runPaginationChanged = true;
    for (const older of delta.older) {
      if (runIds.has(older.id)) { runPaginationChanged = true; continue; }
      if (runs.length >= historyConfig.maxRuns) { truncatedByLimit = true; break; }
      runIds.add(older.id);
      runs.push(older);
      reusedRuns++;
    }
  }
  if (discoveryKey !== null && savedDiscovery === undefined && historyError === null && !truncatedByLimit
    && !runPaginationChanged && !runListingIncomplete && !runOutsideWindow && missingScopes.length === 0
    && stableListing
    && runs.every((run) => run.status === "completed" && typeof run.conclusion === "string")) {
    observations.record({ kind: "discovery", key: discoveryKey, at: now.getTime(), runs, workflows });
    observations.flush();
  }
  // Discovery is finished; unused discovery quota may fund the jobs stage.
  budget.finish("discovery");

  const historyRuns: HistoryRun[] = [];
  let jobsFetched = 0;
  const pulls = new Map<number, HistoryPull>();
  const workflowPaths = new Map<number, string>();
  for (const workflow of workflows) workflowPaths.set(workflow.id, workflow.path);

  interface CollectedRun {
    readonly run: GitHubRun;
    readonly workflowPath: string;
    readonly attempts: number;
    readonly jobs: HistoryJob[];
    readonly pullRequestNumbers: readonly number[];
    readonly jobsFetched: number;
    readonly jobsPageTruncated: boolean;
    readonly runMissingScopes: readonly MissingScope[];
  }

  const collectedRuns = await mapWithConcurrency(runs, concurrency, async (run): Promise<CollectedRun> => {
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
      const key = JSON.stringify([API_VERSION, "jobs", run.id, attempt, workflowPath, run.head_sha, run.created_at]);
      const finalized = isCommitSha(run.head_sha) && (attempt < attempts || run.status === "completed" && typeof run.conclusion === "string");
      const cached = finalized ? observations.cached(key) : undefined;
      if (cached?.kind === "jobs" && cached.jobs.every((job) => job?.runId === String(run.id) && job.attempt === attempt && job.workflowPath === workflowPath)) {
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
          if (result.totalCount !== null && Number.isSafeInteger(result.totalCount) && result.totalCount >= 0) {
            if (expectedJobs !== null && expectedJobs !== result.totalCount) totalStable = false;
            expectedJobs = result.totalCount;
            reportedJobCount = Math.max(reportedJobCount, result.totalCount);
          } else totalStable = false;
          const previousCount = jobIds.size;
          for (const job of result.items) {
            if (job.status !== "completed" || typeof job.conclusion !== "string" || !Number.isSafeInteger(job.id) || job.id < 1) allTerminal = false;
            // Keep one observation per attempt/job, so overlapping pages cannot
            // inflate timeout cohorts or scenario evidence.
            if (jobIds.has(job.id)) {
              paginationChanged = true;
              continue;
            }
            jobIds.add(job.id);
            fetched += 1;
            const durationMillis = job.started_at === null ? null : durationMillisBetween(job.started_at, job.completed_at);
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
              runnerName: job.runner_name ?? null,
              sku: skuForLabels(job.labels ?? []),
            });
          }
          if (!result.hasNext) {
            if (!paginationChanged && jobIds.size < reportedJobCount) {
              runMissingScopes.push(missingScope({ family: "jobs", resource: "actions.runs.jobs", runId: String(run.id), attempt, reason: "JOB_COLLECTION_INCOMPLETE", resumable: true }));
            }
            if (finalized && allTerminal && totalStable && !paginationChanged && jobIds.size > 0 && expectedJobs === jobIds.size) {
              observations.record({ kind: "jobs", key, at: now.getTime(), jobs: jobs.slice(firstJob) });
            }
            break;
          }
          if (jobIds.size === previousCount) {
            paginationChanged = true;
            break;
          }
          if (page === 10) {
            pageTruncated = true;
            runMissingScopes.push(missingScope({ family: "jobs", resource: "actions.runs.jobs", runId: String(run.id), attempt, reason: "JOB_PAGE_LIMIT_REACHED", resumable: true }));
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
        runMissingScopes.push(missingScope({ family: "jobs", resource: "actions.runs.jobs", runId: String(run.id), attempt, reason: failureReason(error, "JOBS_UNAVAILABLE"), resumable: true }));
      }
      if (paginationChanged) {
        runMissingScopes.push(missingScope({ family: "jobs", resource: "actions.runs.jobs", runId: String(run.id), attempt, reason: "JOB_PAGINATION_CHANGED", resumable: true }));
      }
    }
    return { run, workflowPath, attempts, jobs, pullRequestNumbers, jobsFetched: fetched, jobsPageTruncated: pageTruncated, runMissingScopes };
  }, { signal });

  // Merge per-run results in the repository order the listing returned.
  for (const entry of collectedRuns) {
    jobsFetched += entry.jobsFetched;
    if (entry.jobsPageTruncated) jobsPageTruncated = true;
    for (const scope of entry.runMissingScopes) missingScopes.push(scope);
  }
  // Jobs are finished; quota this stage never used can fund the definitions stage.
  budget.finish("jobs");
  observations.flush();

  const parseDefinition = cachedWorkflowParser();
  const workflowsByRef = new Map<string, Promise<WorkflowDefinition>>();
  const parentsByRef = new Map<string, Promise<readonly string[] | null>>();
  function readDefinition(path: string, ref: string): Promise<WorkflowDefinition> {
    const key = JSON.stringify([API_VERSION, "content", path, ref]);
    const existing = workflowsByRef.get(key);
    if (existing !== undefined) return existing;
    const reading = (async () => {
      signal.throwIfAborted();
      const cached = observations.cached(key);
      if (cached?.kind === "content") {
        observations.reused.definitions++;
        return parseDefinition(path, cached.text);
      }
      const content = await effectiveClient.contents(path, ref);
      signal.throwIfAborted();
      if (content === null) throw new Error("WORKFLOW_CONTENT_UNAVAILABLE");
      const definition = parseDefinition(path, content.text);
      observations.record({ kind: "content", key, at: now.getTime(), text: content.text });
      return definition;
    })();
    workflowsByRef.set(key, reading);
    return reading;
  }
  function readParents(ref: string): Promise<readonly string[] | null> {
    const key = JSON.stringify([API_VERSION, "parents", ref]);
    const existing = parentsByRef.get(key);
    if (existing !== undefined) return existing;
    const reading = (async () => {
      signal.throwIfAborted();
      const cached = observations.cached(key);
      if (cached?.kind === "parents" && cached.parents.every(isCommitSha)) {
        observations.reused.commits++;
        return cached.parents;
      }
      const parents = await effectiveClient.commitParents(ref);
      signal.throwIfAborted();
      if (parents !== null) observations.record({ kind: "parents", key, at: now.getTime(), parents });
      return parents;
    })();
    parentsByRef.set(key, reading);
    return reading;
  }

  const resolvedDefinitions = await mapWithConcurrency(collectedRuns, concurrency, async ({ run, workflowPath }) => {
    try {
      if (!/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(workflowPath)) throw new Error("WORKFLOW_PATH_UNVERIFIABLE");
      const evidence = await resolveWorkflowEvidence({ event: run.event, headSha: run.head_sha,
        repositoryId: repository.id, pullRequests: run.pull_requests },
      async (ref) => (await readDefinition(workflowPath, ref)).sha256, readParents);
      const root = await readDefinition(workflowPath, evidence.refs[evidence.refs.length - 1]!);
      const scopes: MissingScope[] = [];
      const definition = await readLocalWorkflowCalls(root, evidence, readDefinition, (path, error) => {
        signal.throwIfAborted();
        if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
        scopes.push(missingScope({ family: "definitions", resource: "workflow.called-definition", runId: String(run.id), path,
          reason: failureReason(error, "CALLED_DEFINITION_UNAVAILABLE"), resumable: true }));
      });
      return { definition, evidence, scopes };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
      return { definition: null, evidence: null,
        scopes: [missingScope({ family: "definitions", resource: "workflow.definition", runId: String(run.id), path: workflowPath,
          reason: failureReason(error, "DEFINITION_UNAVAILABLE"), resumable: true })] };
    }
  }, { signal });

  // Build the report in repository order even though reads finished out of order.
  for (let index = 0; index < collectedRuns.length; index++) {
    signal.throwIfAborted();
    const entry = collectedRuns[index]!;
    const { run, workflowPath } = entry;
    const { definition, evidence, scopes } = resolvedDefinitions[index]!;
    missingScopes.push(...scopes);
    if (evidence !== null && evidence.kind !== "commit" && evidence.pull.baseBranch !== null) {
      const { number, baseBranch } = evidence.pull;
      if (!pulls.has(number)) pulls.set(number, { number, baseBranch, headBranch: run.head_branch ?? "", files: null });
    }
    historyRuns.push({
      runId: String(run.id),
      workflowPath,
      workflowName: run.name,
      headSha: run.head_sha,
      headBranch: run.head_branch,
      event: run.event,
      createdAt: run.created_at,
      attempt: entry.attempts,
      conclusion: run.conclusion,
      timing: { startedAt: typeof run.run_started_at === "string" ? run.run_started_at : null, status: run.status ?? null },
      pullRequestNumbers: entry.pullRequestNumbers,
      jobs: entry.jobs,
      definition,
      definitionResolution: definition === null ? "unresolved" : "resolved",
      ...(evidence === null ? {} : { definitionEvidence: evidence }),
    });
    options.onProgress?.({ runsProcessed: historyRuns.length, runsTotal: runs.length, jobsFetched });
  }
  budget.finish("definitions");
  observations.flush();

  let retention: RetentionSnapshot | null = null;
  let retentionStatus: Dimension["status"] = "unavailable";
  const retentionReasons: string[] = [];
  signal?.throwIfAborted();
  if (wantsRetention) try {
    const policy = await effectiveClient.retentionPolicy();
    retention = { days: policy.days, maximumAllowedDays: policy.maximum_allowed_days, fetchedAt: now.toISOString() };
    retentionStatus = "complete";
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
    retentionStatus = error instanceof GitHubError && error.code === "PERMISSION_DENIED" ? "partial" : "unavailable";
    retentionReasons.push(failureReason(error, "RETENTION_UNAVAILABLE"));
  }

  let protection: ProtectionSnapshot | null = null;
  let protectionStatus: Dimension["status"] = "unavailable";
  const protectionReasons: string[] = [];
  signal?.throwIfAborted();
  if (wantsProtection) try {
    const rules = await effectiveClient.branchRules(defaultBranch);
    let classic: boolean | null = null;
    try {
      classic = (await effectiveClient.branchProtection(defaultBranch)) !== null;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
      protectionReasons.push(failureReason(error, "BRANCH_PROTECTION_UNAVAILABLE"));
    }
    protection = { defaultBranch, ruleCount: rules.length, classicProtection: classic, fetchedAt: now.toISOString() };
    protectionStatus = classic === null ? "partial" : "complete";
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
    protectionStatus = error instanceof GitHubError && error.code === "PERMISSION_DENIED" ? "partial" : "unavailable";
    protectionReasons.push(failureReason(error, "PROTECTION_UNAVAILABLE"));
  }

  let expectedDiffs = 0;
  let verifiedDiffs = 0;
  if (wantsChangedFiles) {
    const filesByRef = new Map<string, Promise<readonly string[] | null>>();
    const comparisonFailures = new Map<string, string>();
    const collectedDiffs = await mapWithConcurrency(historyRuns, concurrency, async (run): Promise<HistoryRun> => {
      if (run.event !== "pull_request") return run;
      const evidence = run.definitionEvidence;
      if (evidence === undefined || evidence.kind === "commit") return run;
      const { number, baseSha, headSha } = evidence.pull;
      const key = baseSha + "..." + headSha;
      let reading = filesByRef.get(key);
      if (reading === undefined) {
        const fileKey = JSON.stringify([API_VERSION, "compare.files", baseSha, headSha]);
        const cached = observations.cached(fileKey);
        reading = cached?.kind === "files" ? Promise.resolve(cached.files)
          : effectiveClient.changedFilesAt(baseSha, headSha).then((files) => {
            if (files !== null && options.discoveryCheckpointScope !== undefined) {
              observations.record({ kind: "files", key: fileKey, at: now.getTime(), files });
            }
            return files;
          }).catch((error: unknown) => {
            signal.throwIfAborted();
            if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
            comparisonFailures.set(key, failureReason(error, "COMPARE_UNAVAILABLE"));
            return null;
          });
        filesByRef.set(key, reading);
      }
      return { ...run, pullDiffs: [{ number, baseSha, headSha, files: await reading }] };
    }, { signal });
    for (const [index, run] of collectedDiffs.entries()) {
      historyRuns[index] = run;
      if (run.event !== "pull_request") continue;
      expectedDiffs++;
      const diff = run.pullDiffs?.[0];
      if (diff !== undefined && diff.files !== null) {
        verifiedDiffs++;
        continue;
      }
      const failure = diff === undefined ? undefined : comparisonFailures.get(diff.baseSha + "..." + diff.headSha);
      missingScopes.push(missingScope({ family: "policyAndFiles", resource: "compare.files", runId: run.runId,
        pullRequest: diff?.number ?? run.pullRequestNumbers[0] ?? null, path: run.workflowPath,
        reason: failure === undefined ? "RUN_DIFF_UNVERIFIED" : "RUN_DIFF_UNVERIFIED: " + failure, resumable: true }));
    }
  }

  const artifacts: ArtifactRecord[] = [];
  let artifactsTruncated = false;
  signal?.throwIfAborted();
  if (wantsRetention) try {
    for (let page = 1; page <= MAX_ARTIFACT_PAGES; page += 1) {
      signal?.throwIfAborted();
      const result = await effectiveClient.artifacts(page, PAGE_SIZE);
      for (const artifact of result.items) {
        artifacts.push({
          artifactId: String(artifact.id),
          name: artifact.name,
          sizeBytes: artifact.size_in_bytes,
          createdAt: artifact.created_at,
          expiresAt: artifact.expires_at,
          runId: null,
        });
      }
      if (!result.hasNext) break;
      if (page === MAX_ARTIFACT_PAGES) artifactsTruncated = true;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GitHubError && error.code === "AUTH_REQUIRED") throw error;
    missingScopes.push(missingScope({ family: "policyAndFiles", resource: "actions.artifacts", reason: failureReason(error, "ARTIFACTS_UNAVAILABLE"), resumable: true }));
  }

  const unresolvedDefinitions = historyRuns.filter((run) => run.definitionResolution === "unresolved").length;
  const historyReasons: string[] = [];
  if (historyError !== null) historyReasons.push(historyError);
  if (truncatedByLimit) historyReasons.push("RUN_LIMIT_REACHED");
  if (runPaginationChanged) historyReasons.push("RUN_PAGINATION_CHANGED");
  if (runListingIncomplete) historyReasons.push("RUN_COLLECTION_INCOMPLETE");
  if (runOutsideWindow) historyReasons.push("RUN_OUTSIDE_REQUESTED_WINDOW");
  if (jobsPageTruncated) historyReasons.push("JOB_PAGE_LIMIT_REACHED");
  if (missingScopes.some((scope) => scope.reason === "JOB_PAGINATION_CHANGED")) historyReasons.push("JOB_PAGINATION_CHANGED");
  if (missingScopes.some((scope) => scope.reason === "JOB_COLLECTION_INCOMPLETE")) historyReasons.push("JOB_COLLECTION_INCOMPLETE");
  if (artifactsTruncated) missingScopes.push(missingScope({ family: "policyAndFiles", resource: "actions.artifacts",
    reason: "ARTIFACT_RUN_LIMIT_REACHED", resumable: true }));
  const artifactScopes = missingScopes.filter((scope) => scope.resource === "actions.artifacts");
  const historyStatus: Dimension["status"] =
    historyError !== null
      ? "unavailable"
      : truncatedByLimit || runPaginationChanged || runListingIncomplete || runOutsideWindow || jobsPageTruncated || missingScopes.some((scope) => scope.family === "jobs")
        ? "partial"
        : "complete";
  const definitionScopes = missingScopes.filter((scope) => scope.family === "definitions");
  const incompleteDefinitionRuns = new Set(definitionScopes.map((scope) => scope.runId));
  const definitionsStatus: Dimension["status"] = historyRuns.length === 0 ? "unavailable"
    : definitionScopes.length > 0 ? "partial" : "complete";
  const changedFilesStatus: Dimension["status"] =
    !wantsChangedFiles || expectedDiffs === 0 ? "unavailable" : verifiedDiffs < expectedDiffs ? "partial" : "complete";

  const coverageReasons = (status: Dimension["status"], reasons: readonly string[]): string[] =>
    status === "complete" ? [] : reasons.length === 0 ? [status === "partial" ? "PARTIAL_COLLECTION" : "UNAVAILABLE"] : [...reasons];

  const history: HistoryBundle = {
    apiVersion: API_VERSION,
    workflowEvidenceVersion: 1,
    collectionScope: {
      source: "github-actions", runTimeField: "created_at", workflows: "all", events: "all", attempts: "all",
      limits: { maxRuns: historyConfig.maxRuns, maxRequests: budget.limit },
    },
    ghVersion: versionLabel,
    repositoryId: String(repository.id),
    repositoryFullName: repository.full_name,
    defaultBranch,
    requestedFrom: requestedFrom.toISOString(),
    requestedTo: requestedTo.toISOString(),
    runs: historyRuns,
    pulls,
    workflows,
    artifacts,
    artifactsCoverage: { status: !wantsRetention ? "unavailable" : artifactScopes.length === 0 ? "complete" : "partial",
      scope: "repository artifacts", fetched: artifacts.length, expected: null,
      reasons: wantsRetention ? artifactScopes.map((scope) => scope.reason) : ["NOT_REQUESTED"], missingScopes: artifactScopes },
    retention,
    protection,
    coverage: {
      history: {
        status: historyStatus,
        scope: options.window === undefined ? historyConfig.lookbackDays + "d recent runs" : "runs in the requested creation window",
        fetched: historyRuns.length,
        expected: null,
        reasons: coverageReasons(historyStatus, historyReasons),
        missingScopes: missingScopes.filter((scope) => scope.family === "jobs"),
      },
      workflowDefinitions: {
        status: definitionsStatus,
        scope: "selected runs with immutable workflow definitions",
        fetched: historyRuns.length - incompleteDefinitionRuns.size,
        expected: historyRuns.length,
        reasons: coverageReasons(definitionsStatus, [
          ...(unresolvedDefinitions > 0 ? ["UNRESOLVED_WORKFLOW_REF"] : []),
          ...(definitionScopes.some(({ resource }) => resource === "workflow.called-definition") ? ["UNRESOLVED_CALLED_WORKFLOW_REF"] : []),
        ]),
        missingScopes: definitionScopes,
      },
      changedFiles: {
        status: changedFilesStatus,
        scope: "files between the recorded PR base and head commits",
        fetched: verifiedDiffs,
        expected: wantsChangedFiles ? expectedDiffs : null,
        reasons: coverageReasons(changedFilesStatus, [!wantsChangedFiles ? "NOT_REQUESTED"
          : expectedDiffs === 0 ? "NO_PULL_REQUESTS" : "RUN_DIFF_UNVERIFIED"]),
        missingScopes: missingScopes.filter((scope) => scope.resource === "compare.files"),
      },
      protectionRules: {
        status: protectionStatus,
        scope: "rules and classic protection for " + defaultBranch,
        fetched: protection === null ? 0 : 1,
        expected: wantsProtection ? 1 : null,
        reasons: coverageReasons(protectionStatus, wantsProtection ? protectionReasons : ["NOT_REQUESTED"]),
        missingScopes: [],
      },
      retentionPolicy: {
        status: retentionStatus,
        scope: "repository artifact retention",
        fetched: retention === null ? 0 : 1,
        expected: wantsRetention ? 1 : null,
        reasons: coverageReasons(retentionStatus, wantsRetention ? retentionReasons : ["NOT_REQUESTED"]),
        missingScopes: [],
      },
    },
    missingScopes,
  };

  signal.throwIfAborted();
  if (indexKey !== null && stableListing && historyStatus === "complete" && definitionsStatus !== "partial"
    && missingScopes.length === 0 && runs.every((run, i) => {
      const created = Date.parse(run.created_at);
      return Number.isSafeInteger(run.id) && created <= now.getTime() && created >= Math.floor(requestedFrom.getTime() / 1000) * 1000
        && (i === 0 || created <= Date.parse(runs[i - 1]!.created_at));
    })) {
    observations.record({ kind: "run-index", key: indexKey, at: now.getTime(), fullAt: delta?.fullAt ?? now.getTime(),
      runs: runs.length > PAGE_SIZE ? runs.map(indexRun) : [] });
  }
  return { history, budget, ghVersion: versionLabel, requests: transport.measurements, reusedRuns, reused: observations.reused };
}
