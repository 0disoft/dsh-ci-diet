import { requestShare, schedule, nextPressure } from "./scheduling.ts";
import { emptyVerdicts } from "../review/quality-policy.ts";
import { portfolioQuality, qualityCandidates, type QualityCandidate } from "../review/portfolio-quality.ts";
import { gitWorktreeRoot } from "../../adapters/git/local.ts";
import { PortfolioRequestBudget, RequestBudget } from "../../adapters/github/budget.ts";
import { GitHubError } from "../../adapters/github/errors.ts";
import { allocateCredit } from "../billing/allocation.ts";
import { parseUsageTotal } from "../billing/decimal.ts";
import { USAGE_TTL_MS, usageScope, type UsageScope } from "../billing/usage-cache.ts";
import { readScopedUsage } from "../billing/monthly-usage.ts";
import type { MonthlyUsage } from "../../shared/monthly-usage.ts";
import { GhTransport, type GhRunner } from "../../adapters/github/transport.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { buildPortfolio, portfolioCoverageGaps, type PortfolioInput, type PortfolioReport } from "../analysis/portfolio.ts";
import { DEFAULT_PORTFOLIO_MAX_AGE_HOURS, selectPortfolioWindow } from "../analysis/portfolio-window.ts";
import { historyWindowOf, sameHistoryWindow, validCollectionWindow, type HistoryWindow } from "../history/window.ts";
import { collectWorkspaceHistory } from "../history/workspace-sync.ts";
import { acquireStoreLock } from "../patch/locks.ts";
import { PatchStore, StoreCorruptionError } from "../patch/store.ts";
import { latestEvaluations } from "../review/findings.ts";
import { createLocalBinding, lookupGithubRemote, type GithubRemote } from "../scan/binding.ts";
import { discoverWorkflows } from "../scan/discover.ts";
import { mapWithConcurrency } from "../support/concurrency.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import { collectionId, previousPortfolioWindow, type PortfolioProfile } from "./profile.ts";
import type { PortfolioCollection, PortfolioRow } from "./store.ts";

interface CollectionOptions {
  readonly accountUsage?: boolean;
  readonly stateDir: string;
  readonly now: Date;
  readonly signal?: AbortSignal;
  readonly runner?: GhRunner;
  readonly onCollection?: (id: string) => void;
  readonly requestLimit?: number;
}

export type PortfolioCollectionReport = PortfolioReport & {
  readonly accountUsage?: readonly { account: string; usage: MonthlyUsage; allocation: ReturnType<typeof allocateCredit> }[];
  readonly quality?: ReturnType<typeof portfolioQuality>;
  readonly collection: {
    readonly id: string;
    readonly repositories: number;
    readonly completed: number;
    readonly remaining: number;
    readonly reusedRepositories: number;
    readonly repositoryConcurrency: number;
    readonly requests: ReturnType<PortfolioRequestBudget["snapshot"]> | null;
  };
};

function generationId(collection: PortfolioCollection, index: number): string {
  return "g_" + digestOf([collection.id, index]).slice(7, 39);
}

type ReviewReader = { reviews: Pick<PatchStore["reviews"], "list"> };
type PortfolioReader = Pick<PatchStore, "readRetainedHistoryEvidence"> & ReviewReader & {
  portfolio: Pick<PatchStore["portfolio"], "read">;
};
type PortfolioWriter = PortfolioReader & Pick<PatchStore, "root" | "syncCheckpoint" | "billing"> & {
  portfolio: Pick<PatchStore["portfolio"], "read" | "save" | "checkpoint">;
  reports: Pick<PatchStore["reports"], "historyGeneration" | "publishHistorySnapshot">;
};

export function retained(store: Pick<PatchStore, "readRetainedHistoryEvidence">, row: PortfolioRow, window: HistoryWindow): PortfolioInput["snapshot"] {
  if (row.bindingId === undefined || row.candidate === undefined || !sameHistoryWindow(row.candidate.window, window)) return undefined;
  try { return store.readRetainedHistoryEvidence(row.bindingId, row.candidate) ?? undefined; }
  catch (error) { if (error instanceof StoreCorruptionError) return undefined; throw error; }
}

function reviewCounts(store: ReviewReader, snapshot: NonNullable<PortfolioInput["snapshot"]>,
  profile: PortfolioProfile, candidates: QualityCandidate[]) {
  const counts = emptyVerdicts();
  try {
    const decisions = latestEvaluations(store.reviews.list(snapshot.binding.bindingId));
    if (profile.quality) candidates.push(...qualityCandidates(snapshot, profile.config, decisions));
    for (const fingerprint of new Set(snapshot.report.findings.map((finding) => finding.fingerprint))) {
      counts[decisions.get(fingerprint)?.evaluation.verdict ?? "unreviewed"]++;
    }
    return counts;
  } catch (error) {
    if (error instanceof StoreCorruptionError) return undefined;
    throw error;
  }
}

function reportFor(store: PortfolioReader, collection: PortfolioCollection, now: Date,
  requests: ReturnType<PortfolioRequestBudget["snapshot"]> | null, reused: number): PortfolioCollectionReport {
  const candidates: QualityCandidate[] = [];
  const inputs: PortfolioInput[] = collection.rows.map((row) => {
    const snapshot = retained(store, row, collection.window);
    const error = row.state === "duplicate" ? "DUPLICATE_REPOSITORY"
      : snapshot !== undefined ? row.error
      : row.candidate !== undefined ? "SNAPSHOT_UNAVAILABLE"
      : row.error ?? (requests?.remaining === 0 ? "PORTFOLIO_BUDGET_EXHAUSTED" : "COLLECTION_PENDING");
    const warnings = snapshot === undefined ? [] : [...new Set([
      ...snapshot.history.missingScopes.map((scope) => scope.reason),
      ...(snapshot.history.runs.some((run) => run.conclusion === null) ? ["RUNS_IN_PROGRESS"] : []),
    ])];
    return { checkout: row.checkout, repository: row.repository, snapshot, error, requestBudget: row.budget, warnings,
      collectionState: row.candidate !== undefined && snapshot === undefined ? "failed" : row.state,
      reviews: snapshot === undefined ? undefined : reviewCounts(store, snapshot, collection.profile, candidates) };
  });
  const observations = inputs.flatMap(({ snapshot }) => snapshot === undefined ? [] : [{
    repositoryKey: snapshot.history.repositoryId, window: historyWindowOf(snapshot.history),
    historyComplete: snapshot.history.coverage.history.status === "complete",
  }]);
  const selection = selectPortfolioWindow(observations, now, DEFAULT_PORTFOLIO_MAX_AGE_HOURS, collection.window, "collection");
  const report = buildPortfolio(inputs, collection.startedAt, collection.window, selection);
  const completed = inputs.filter(({ snapshot }, index) => snapshot !== undefined && collection.rows[index]?.state === "complete").length;
  const remaining = collection.rows.length - completed - collection.rows.filter((row) => row.state === "duplicate").length;
  const unavailable = inputs.filter(input => input.collectionState !== "duplicate"
    && (input.collectionState !== "complete" || !input.reviews)).length;
  const duplicates = collection.rows.filter(row => row.state === "duplicate").length;
  return { ...report, complete: report.complete && remaining === 0,
    ...(collection.profile.quality ? { quality: portfolioQuality(candidates, unavailable, duplicates) } : {}), collection: {
    id: collection.id, repositories: collection.rows.length, completed, remaining, reusedRepositories: reused,
    repositoryConcurrency: collection.profile.repositoryConcurrency, requests,
  } };
}

export function readPortfolioCollection(store: PortfolioReader, id: string, now: Date) {
  const collection = store.portfolio.read(id);
  if (collection === null) throw new Error("PORTFOLIO_COLLECTION_NOT_FOUND");
  return { collection, report: reportFor(store, collection, now, collection.lastAttempt?.requests ?? null,
    collection.lastAttempt?.reusedRepositories ?? 0) };
}

function completeSnapshot(snapshot: NonNullable<PortfolioInput["snapshot"]>): boolean {
  return snapshot.history.coverage.history.status === "complete" && portfolioCoverageGaps(snapshot.report).length === 0
    && snapshot.history.missingScopes.length === 0 && snapshot.history.runs.every((run) => run.conclusion !== null);
}

function failureCode(error: unknown): string {
  if (error instanceof GitHubError) return error.code;
  if (error instanceof Error && /^[A-Z_]+(?::|$)/.test(error.message)) return error.message.split(":")[0]!;
  return "SYNC_FAILED";
}

export async function runPortfolioCollection(options: CollectionOptions & (
  | { readonly profile: PortfolioProfile; readonly window: HistoryWindow; readonly resumeId?: never }
  | { readonly resumeId: string; readonly profile?: never; readonly window?: never }
)) {
  const reader = new PatchStore(options.stateDir);
  const prior = options.resumeId === undefined ? null : reader.portfolio.read(options.resumeId);
  if (options.resumeId !== undefined && prior === null) throw new Error("PORTFOLIO_COLLECTION_NOT_FOUND");
  const profile = prior?.profile ?? options.profile!;
  const window = prior?.window ?? options.window!;
  if (!validCollectionWindow(window, options.now)) throw new Error("INVALID_HISTORY_COLLECTION_WINDOW");
  const id = prior?.id ?? collectionId(profile, window);
  const writer: PortfolioWriter = PatchStore.open(options.stateDir, profile.config.storage);
  const lock = acquireStoreLock(writer, id, 0);
  try {
    const existing = writer.portfolio.read(id);
    let collection: PortfolioCollection = existing ?? { version: 1, id, profile, window, startedAt: options.now.toISOString(),
      rows: profile.paths.map((checkout) => ({ checkout, state: "pending" })) };
    const rows = [...collection.rows];
    const sharedBudget = new PortfolioRequestBudget(options.requestLimit ?? profile.totalMaxRequests);
    let reused = 0;
    const save = () => {
      collection = { ...collection, rows: [...rows], lastAttempt: { requests: sharedBudget.snapshot(), reusedRepositories: reused } };
      writer.portfolio.checkpoint(collection);
    };
    if (existing === null) save();
    options.onCollection?.(id);

    const groups = new Map<string, { root: string; index: number; remote: GithubRemote }[]>();
    const completed = new Set<string>();
    for (const [index, row] of rows.entries()) {
      options.signal?.throwIfAborted();
      if (row.state === "complete" && retained(writer, row, window) !== undefined) {
        completed.add(row.repository!.toLowerCase());
        reused++;
        continue;
      }
      if (row.state === "complete") rows[index] = { checkout: row.checkout, repository: row.repository, state: "pending" };
      const path = profile.paths[index]!;
      let root: string;
      try { root = gitWorktreeRoot(path); }
      catch { rows[index] = { checkout: row.checkout, repository: row.repository, state: "failed", error: "GIT_CHECKOUT_UNAVAILABLE" }; continue; }
      const lookup = lookupGithubRemote(root, { signal: options.signal });
      if (lookup.kind !== "github") {
        rows[index] = { checkout: root, repository: row.repository, state: "failed", error: "GITHUB_ORIGIN_UNAVAILABLE" };
        continue;
      }
      const remote = lookup.remote;
      const key = remote.fullName.toLowerCase();
      if (row.repository !== undefined && (row.repository.toLowerCase() !== key || row.checkout !== root)) {
        rows[index] = { checkout: row.checkout, repository: row.repository, state: "failed", error: "PORTFOLIO_CHECKOUT_SCOPE_CHANGED" };
        continue;
      }
      const group = groups.get(key) ?? [];
      group.push({ root, index, remote });
      groups.set(key, group);
      rows[index] = { ...rows[index]!, checkout: root, repository: remote.fullName };
    }
    save();

    // Use the previous fixed window only as a scheduling hint, never as evidence.
    let previousWindow: PortfolioCollection | null = null;
    try { previousWindow = writer.portfolio.read(collectionId(profile, previousPortfolioWindow(window))); }
    catch (error) { if (!(error instanceof StoreCorruptionError)) throw error; }
    const estimates = new Map(previousWindow?.rows.flatMap(row =>
      row.state === "complete" && row.repository && row.budget
        ? [[row.repository.toLowerCase(), row.budget.dispatchAttempts] as const] : []));
    // Try smaller prior dispatch counts first. Keep saved row order stable.
    const queue = schedule([...groups].map(([key, group]) => ({
      key, group, previous: rows[group[0]!.index]!.budget?.dispatchAttempts ?? estimates.get(key) ?? 0,
    })));
    let pressure = 0;
    let pending = queue.filter(item => !completed.has(item.key)).length;
    const active = new Set<RequestBudget>();
    await mapWithConcurrency(queue, profile.repositoryConcurrency, async ({ key, group }) => {
      const duplicates = () => {
        for (const { index, root, remote } of group) {
          if (rows[index]!.state !== "complete") rows[index] = { checkout: root, repository: remote.fullName, state: "duplicate" };
        }
      };
      if (completed.has(key)) { duplicates(); save(); return; }
      // Reserve only the unspent portion of active shares. Finished groups
      // return their surplus to the next admission, including after errors.
      const available = sharedBudget.remaining - [...active].reduce((sum, budget) => sum + budget.remaining, 0);
      const cap = profile.config.history.maxRequests;
      const share = requestShare(available,pending,cap,estimates.get(key),pressure);
      pending--;
      let spent = 0;
      const roots = new Set<string>();
      for (const { root, index, remote } of group) {
        options.signal?.throwIfAborted();
        const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
        if (roots.has(rootKey)) {
          rows[index] = { checkout: root, repository: remote.fullName, state: "duplicate" };
          save();
          continue;
        }
        roots.add(rootKey);
        const base = { checkout: root, repository: remote.fullName };
        const binding = createLocalBinding(root, collection.startedAt, { repositoryFullName: remote.fullName }).binding;
        const fixedGeneration = generationId(collection, index);
        let candidate;
        try { candidate = writer.reports.historyGeneration(binding.bindingId, fixedGeneration); }
        catch (error) { if (!(error instanceof StoreCorruptionError)) throw error; }
        const recovered = candidate == null ? undefined : retained(writer, { ...base, state: "complete", bindingId: binding.bindingId, candidate }, window);
        if (candidate != null && recovered !== undefined && completeSnapshot(recovered)) {
          rows[index] = { ...base, bindingId: binding.bindingId, candidate, state: "complete" };
          reused++;
          duplicates();
          save();
          break;
        }
        if (sharedBudget.remaining === 0 || spent >= share) break;
        const { config } = profile;
        const budget = new RequestBudget(config.history.quotas, share - spent, sharedBudget);
        active.add(budget);
        let snapshot: NonNullable<PortfolioInput["snapshot"]>;
        try {
          const discovery = discoverWorkflows(root, { maxBytes: config.storage.workflowMaxBytes });
          const result = await collectWorkspaceHistory(root, discovery.workflows.map((file) => parseWorkflow(file.path, file.text)), {
            stateDir: options.stateDir, owner: remote.owner, repo: remote.repository, now: options.now, config,
            checkpoint: writer.syncCheckpoint(root, remote.fullName, config.storage.cacheDays), discoveryCheckpointScope: id,
            budget, window, enabledRules: profile.rules, reviewQuality: profile.quality, signal: options.signal, runner: options.runner,
          }, collection.startedAt);
          if (result.binding.bindingId !== binding.bindingId) throw new Error("PORTFOLIO_REPOSITORY_IDENTITY_CHANGED");
          const reusedReads = Object.values(result.synced.reused).reduce((sum, n) => sum + n, 0);
          const reuse = reusedReads / Math.max(1, reusedReads + budget.used);
          pressure = nextPressure(pressure,budget.remaining === 0,reuse,result.synced.requests.some(r => r.waitMs + r.executionMs > 5000));
          snapshot = { binding: result.binding, history: result.history, report: result.report };
        } catch (error) {
          options.signal?.throwIfAborted();
          const priorRow = rows[index]!;
          rows[index] = { ...priorRow, ...base, state: "failed", error: failureCode(error), budget: budget.snapshot() };
          save();
          continue;
        } finally {
          active.delete(budget);
          spent += budget.used;
        }

        const state = completeSnapshot(snapshot) ? "complete" : "partial";
        const publish = (knownId?: string) => writer.reports.publishHistorySnapshot(snapshot.binding, snapshot.history, snapshot.report,
          { retainHistorical: true, generationId: knownId });
        try {
          let published;
          try { published = publish(state === "complete" ? fixedGeneration : undefined); }
          catch (error) {
            if (!(error instanceof Error) || error.message !== "HISTORY_GENERATION_EXISTS") throw error;
            published = publish();
          }
          if (published === null) throw new Error("SNAPSHOT_NOT_SAVED");
          rows[index] = { ...base, state, bindingId: snapshot.binding.bindingId, candidate: published, budget: budget.snapshot() };
        } catch (error) {
          rows[index] = { ...rows[index]!, ...base, state: "failed", error: failureCode(error), budget: budget.snapshot() };
        }
        if (rows[index]!.state === "complete") duplicates();
        save();
        if (rows[index]!.state === "complete") break;
      }
    }, { signal: options.signal });
    const accountUsage = options.accountUsage ? await collectAccountUsage(writer, collection, options, sharedBudget) : undefined;
    if (options.accountUsage) collection = { ...collection, lastAttempt: { requests: sharedBudget.snapshot(), reusedRepositories: reused } };
    writer.portfolio.save(collection);
    const report = reportFor(writer, collection, options.now, sharedBudget.snapshot(), reused);
    return { collection, report: accountUsage ? { ...report, accountUsage } : report };
  } finally {
    lock.release();
  }
}

/** Account totals include repositories outside this portfolio and must never be added to repository savings. */
async function collectAccountUsage(store: PortfolioWriter, collection: PortfolioCollection, options: CollectionOptions,
  shared: PortfolioRequestBudget): Promise<NonNullable<PortfolioCollectionReport["accountUsage"]>> {
  const signal = options.signal ?? new AbortController().signal;
  const scopes = new Map<string, { account: UsageScope; repos: Map<string, UsageScope> }>();
  for (const row of collection.rows) {
    signal.throwIfAborted();
    const history = retained(store, row, collection.window)?.history;
    const scope = history && usageScope(history, true);
    const repo = history && usageScope(history);
    if (scope && repo?.repository) {
      const key = scope.ownerType + ":" + scope.ownerId;
      const group = scopes.get(key) ?? { account: scope, repos: new Map<string, UsageScope>() };
      group.repos.set(repo.repository.id, repo);
      scopes.set(key, group);
    }
  }
  const history = collection.profile.config.history;
  const transport = new GhTransport({ budget: new RequestBudget({ ...history.quotas, policyAndFiles: scopes.size }, scopes.size, shared),
    http: !options.runner && process.env.CI_DIET_GITHUB_TRANSPORT === "https", runner: options.runner,
    signal, retries: 0, timeoutMs: Math.min(5000, history.requestTimeoutMs) });
  return mapWithConcurrency([...scopes.values()], 2, async ({ account: scope, repos }) => {
    const usage = await store.billing.usage.collect(scope, options.now, signal,
      () => readScopedUsage(scope, options.now, transport, signal));
    const direct = [...repos.values()].flatMap(repo => {
      const snapshot = store.billing.usage.read(repo, usage.month);
      if (!repo.repository || snapshot?.status !== "available") return [];
      const age = options.now.getTime() - Date.parse(snapshot.collectedAt);
      return age < 0 || age >= USAGE_TTL_MS ? [] : [{ repository: repo.repository.name,
        grossUsd: snapshot.grossUsd, netUsd: snapshot.netUsd }];
    });
    const allocation = usage.status === "available" && direct.length
      ? allocateCredit(direct, parseUsageTotal(usage.grossUsd), parseUsageTotal(usage.discountUsd)) : null;
    return { account: scope.ownerType + ":" + scope.owner, usage, allocation };
  }, { signal });
}
