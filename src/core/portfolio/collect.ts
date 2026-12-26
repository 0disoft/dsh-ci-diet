import { planCollection, type Observation } from "./plan.ts";
import { requestShare, nextPressure } from "./scheduling.ts";
import { emptyVerdicts } from "../review/quality-policy.ts";
import { portfolioQuality, qualityCandidates, type QualityCandidate } from "../review/portfolio-quality.ts";
import { gitWorktreeRoot } from "../../adapters/git/local.ts";
import { PortfolioRequestBudget, RequestBudget } from "../../adapters/github/budget.ts";
import { GitHubError } from "../../adapters/github/errors.ts";
import { allocateCredit } from "../billing/allocation.ts";
import { parseUsageTotal } from "../billing/decimal.ts";
import { USAGE_TTL_MS, usageScope, type UsageScope } from "../billing/usage-cache.ts";
import { createUsageTransport, readScopedUsage } from "../billing/monthly-usage.ts";
import type { MonthlyUsage } from "../../shared/monthly-usage.ts";
import type { GhRunner } from "../../adapters/github/transport.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { buildPortfolio, portfolioCoverageGaps, type PortfolioInput, type PortfolioReport } from "../analysis/portfolio.ts";
import { DEFAULT_PORTFOLIO_MAX_AGE_HOURS, selectPortfolioWindow } from "../analysis/portfolio-window.ts";
import { historyWindowOf, sameHistoryWindow, validCollectionWindow, type HistoryWindow } from "../history/window.ts";
import { collectWorkspaceHistory } from "../history/workspace-sync.ts";
import { acquireStoreLock } from "../patch/locks.ts";
import { PatchStore, StoreCorruptionError } from "../patch/store.ts";
import { latestEvaluations } from "../review/findings.ts";
import { createLocalBinding, lookupGithubRemote } from "../scan/binding.ts";
import { discoverWorkflows } from "../scan/discover.ts";
import { mapWithConcurrency } from "../support/concurrency.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import { collectionId, previousPortfolioWindow, type PortfolioProfile } from "./profile.ts";
import type { PortfolioCollection, PortfolioRow } from "./store.ts";

interface CollectionOptions {
  readonly failedOnly?: boolean;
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

type Launch = CollectionOptions & (
  | { readonly profile: PortfolioProfile; readonly window: HistoryWindow; readonly resumeId?: never }
  | { readonly resumeId: string; readonly profile?: never; readonly window?: never }
);
function resolveLaunch(options: Launch) {
  if (options.failedOnly && !options.resumeId) throw new Error("PORTFOLIO_RESUME_REQUIRED");
  const reader = new PatchStore(options.stateDir);
  const prior = options.resumeId === undefined ? null : reader.portfolio.read(options.resumeId);
  if (options.resumeId !== undefined && prior === null) throw new Error("PORTFOLIO_COLLECTION_NOT_FOUND");
  const profile = prior?.profile ?? options.profile!;
  const window = prior?.window ?? options.window!;
  if (!validCollectionWindow(window, options.now)) throw new Error("INVALID_HISTORY_COLLECTION_WINDOW");
  const id = prior?.id ?? collectionId(profile, window);
  const initial: PortfolioCollection = { version: 1, id, profile, window, startedAt: options.now.toISOString(),
    rows: profile.paths.map(checkout => ({ checkout, state: "pending" })) };
  return { reader, initial };
}

function prepare(store: PortfolioReader & { reports: Pick<PatchStore["reports"], "historyGeneration"> },
  collection: PortfolioCollection, options: Launch) {
  const { profile, window } = collection;
  const observations = collection.rows.map((row, index): Observation => {
    options.signal?.throwIfAborted();
    const expired = row.state === "complete" && !retained(store, row, window);
    // Ordinary resume can replay retained generations without a live checkout.
    const reusable = row.state === "complete" && !expired;
    if (reusable && !options.failedOnly) return { row };
    const unavailable = (error: string): Observation => options.failedOnly ? { row, reason: error } : ({
      row: { checkout: row.checkout, repository: row.repository, state: "failed", error }, reason: error,
    });
    let root: string;
    try { root = gitWorktreeRoot(profile.paths[index]!); }
    catch { return unavailable("GIT_CHECKOUT_UNAVAILABLE"); }
    const lookup = lookupGithubRemote(root, { signal: options.signal });
    if (lookup.kind !== "github") return unavailable("GITHUB_ORIGIN_UNAVAILABLE");
    const remote = lookup.remote;
    if (row.repository && (row.repository.toLowerCase() !== remote.fullName.toLowerCase() || row.checkout !== root)) {
      return unavailable("PORTFOLIO_CHECKOUT_SCOPE_CHANGED");
    }
    if (reusable) return { row };
    const base = { checkout: root, repository: remote.fullName };
    const binding = createLocalBinding(root, collection.startedAt, { repositoryFullName: remote.fullName }).binding;
    // Recover a publication interrupted before its journal checkpoint, even during a dry run.
    try {
      const candidate = store.reports.historyGeneration(binding.bindingId, generationId(collection, index));
      if (candidate) {
        const recovered: PortfolioRow = { ...base, state: "complete", bindingId: binding.bindingId, candidate };
        const snapshot = retained(store, recovered, window);
        if (snapshot && completeSnapshot(snapshot)) return { row: recovered };
      }
    } catch (error) { if (!(error instanceof StoreCorruptionError)) throw error; }
    if (expired && options.failedOnly) return { row, reason: "SNAPSHOT_UNAVAILABLE" };
    return { target: { index, root, remote }, row: expired ? { ...base, state: "pending" } : { ...row, ...base },
      reason: expired ? "SNAPSHOT_UNAVAILABLE" : undefined };
  });
  // Use the previous fixed window only as a scheduling hint, never as evidence.
  let previousWindow: PortfolioCollection | null = null;
  try { previousWindow = store.portfolio.read(collectionId(profile, previousPortfolioWindow(window))); }
  catch (error) { if (!(error instanceof StoreCorruptionError)) throw error; }
  const estimates = new Map(previousWindow?.rows.flatMap(row =>
    row.state === "complete" && row.repository && row.budget
      ? [[row.repository.toLowerCase(), row.budget.dispatchAttempts] as const] : []));
  return { ...planCollection(observations, estimates, options.failedOnly === true), estimates };
}

export function previewPortfolioCollection(options: Launch) {
  const { reader, initial } = resolveLaunch(options);
  const collection = reader.portfolio.read(initial.id) ?? initial;
  const { counts, actions, queue } = prepare(reader, collection, options);
  const { profile, window, id } = collection;
  const requestLimit = new PortfolioRequestBudget(options.requestLimit ?? profile.totalMaxRequests).limit;
  const perRepository = profile.config.history.maxRequests;
  return { id, window, asOf: options.now.toISOString(), counts, requestLimit, perRepository,
    accountUsage: options.accountUsage === true,
    requestCeiling: Math.min(requestLimit, counts.refresh * perRepository + (options.accountUsage ? profile.paths.length : 0)),
    repositoryConcurrency: profile.repositoryConcurrency, order: queue.map(item => item.group[0]!.index), actions };
}

export async function runPortfolioCollection(options: Launch) {
  const { initial } = resolveLaunch(options);
  const { id, profile, window } = initial;
  const writer: PortfolioWriter = PatchStore.open(options.stateDir, profile.config.storage);
  const lock = acquireStoreLock(writer, id, 0);
  try {
    const existing = writer.portfolio.read(id);
    let collection = existing ?? initial;
    if (existing === null) writer.portfolio.checkpoint(collection);
    options.onCollection?.(id);
    const { rows, queue, counts, estimates, unavailable } = prepare(writer, collection, options);
    const sharedBudget = new PortfolioRequestBudget(options.requestLimit ?? profile.totalMaxRequests);
    const reused = counts.reuse;
    const save = () => {
      collection = { ...collection, rows: [...rows], lastAttempt: { requests: sharedBudget.snapshot(), reusedRepositories: reused } };
      writer.portfolio.checkpoint(collection);
    };
    save();
    let pressure = 0;
    let pending = queue.length;
    const active = new Set<RequestBudget>();
    await mapWithConcurrency(queue, profile.repositoryConcurrency, async ({ key, group }) => {
      const duplicates = () => {
        for (const { index, root, remote } of group) {
          if (rows[index]!.state !== "complete") rows[index] = { checkout: root, repository: remote.fullName, state: "duplicate" };
        }
      };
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
    // A failed-only run cannot rewrite valid historical evidence for a checkout
    // that now points elsewhere. Exclude it from this attempt's views only.
    const attempt = options.failedOnly ? { ...collection, rows: rows.map((row, index): PortfolioRow => {
      const error = unavailable.get(index);
      return error ? { checkout: row.checkout, repository: row.repository, state: "failed", error } : row;
    }) } : collection;
    const accountUsage = options.accountUsage ? await collectAccountUsage(writer, attempt, options, sharedBudget) : undefined;
    if (options.accountUsage) collection = { ...collection, lastAttempt: { requests: sharedBudget.snapshot(), reusedRepositories: reused } };
    writer.portfolio.save(collection);
    const report = reportFor(writer, attempt, options.now, sharedBudget.snapshot(), reused);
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
  const transport = createUsageTransport(history.requestTimeoutMs, {
    budget: new RequestBudget({ ...history.quotas, policyAndFiles: scopes.size }, scopes.size, shared),
    runner: options.runner, signal,
  });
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
