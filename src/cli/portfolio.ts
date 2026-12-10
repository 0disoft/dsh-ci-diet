import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitWorktreeRoot } from "../adapters/git/local.ts";
import type { GhRunner } from "../adapters/github/transport.ts";
import { buildPortfolio, type PortfolioInput, type PortfolioReport } from "../core/analysis/portfolio.ts";
import { DEFAULT_PORTFOLIO_MAX_AGE_HOURS, selectPortfolioWindow } from "../core/analysis/portfolio-window.ts";
import { sameHistoryWindow, type HistoryWindow } from "../core/history/window.ts";
import type { Config } from "../core/contracts/schema.ts";
import type { RuleId } from "../core/model/domain.ts";
import { PatchStore, StoreCorruptionError, type StoredHistoryCandidate } from "../core/patch/store.ts";
import { runPortfolioCollection, type PortfolioCollectionReport } from "../core/portfolio/collect.ts";
import { MAX_PORTFOLIO_CHECKOUTS, portfolioProfile, type PortfolioProfile } from "../core/portfolio/profile.ts";
import { createLocalBinding, lookupGithubRemote } from "../core/scan/binding.ts";

export { MAX_PORTFOLIO_CHECKOUTS } from "../core/portfolio/profile.ts";

export function collectionWindow(now: Date, days: number): HistoryWindow {
  const until = Math.floor(now.getTime() / 1000) * 1000;
  return { from: new Date(until - days * 86_400_000).toISOString(), to: new Date(until).toISOString() };
}

export async function collectPortfolio(options: {
  readonly paths: readonly string[];
  readonly stateDir: string;
  readonly network: boolean;
  readonly now: Date;
  readonly config: Config;
  readonly window?: HistoryWindow;
  readonly maxAgeHours?: number;
  readonly enabledRules?: readonly RuleId[];
  readonly profile?: PortfolioProfile;
  readonly signal?: AbortSignal;
  readonly runner?: GhRunner;
  readonly onCollection?: (id: string) => void;
}): Promise<PortfolioReport | PortfolioCollectionReport> {
  if (options.paths.length < 1 || options.paths.length > MAX_PORTFOLIO_CHECKOUTS) throw new Error("PORTFOLIO_CHECKOUT_LIMIT");
  const { config, network, now, window } = options;
  if (network) {
    const profile = options.profile ?? portfolioProfile({ paths: options.paths, config, rules: options.enabledRules });
    const collected = await runPortfolioCollection({ ...options, profile,
      window: window ?? collectionWindow(now, profile.config.history.lookbackDays) });
    return collected.report;
  }

  const generatedAt = now.toISOString();
  const maxAgeHours = options.maxAgeHours ?? DEFAULT_PORTFOLIO_MAX_AGE_HOURS;
  const inputs: PortfolioInput[] = [];
  const retained: { input: PortfolioInput; bindingId: string; candidates: StoredHistoryCandidate[] }[] = [];
  const roots = new Set<string>();
  const reader = new PatchStore(options.stateDir, config.storage);
  for (const path of options.paths) {
    options.signal?.throwIfAborted();
    let root: string;
    try { root = gitWorktreeRoot(path); }
    catch { inputs.push({ checkout: path, error: "GIT_CHECKOUT_UNAVAILABLE" }); continue; }
    const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
    if (roots.has(rootKey)) continue;
    roots.add(rootKey);
    const lookup = lookupGithubRemote(root);
    const remote = lookup.kind === "github" ? lookup.remote : null;

    try {
      const binding = remote === null ? (existsSync(join(options.stateDir, "bindings")) ? reader.reports.findReportBindingByRoot(root) : null)
        : createLocalBinding(root, generatedAt, { repositoryFullName: remote.fullName }).binding;
      const input = { checkout: root, repository: remote?.fullName ?? binding?.repositoryFullName };
      const candidates = binding === null ? [] : reader.historyCandidates(binding.bindingId);
      if (binding === null || candidates.length === 0) inputs.push(input);
      else retained.push({ input, bindingId: binding.bindingId, candidates });
    } catch { inputs.push({ checkout: root, repository: remote?.fullName, error: "SNAPSHOT_UNAVAILABLE" }); }
  }
  const observations = retained.flatMap(({ input, candidates }) => candidates.map(({ window, historyComplete }) => ({
    repositoryKey: input.repository?.toLowerCase() ?? input.checkout, window, historyComplete,
  })));
  const selection = selectPortfolioWindow(observations, now, maxAgeHours, window);
  for (const { input, bindingId, candidates } of retained) {
    const matching = candidates.filter((candidate) => sameHistoryWindow(candidate.window, selection.window));
    const different = candidates.filter((candidate) => !sameHistoryWindow(candidate.window, selection.window));
    const preferred = [...matching].sort((a, b) => Number(b.historyComplete) - Number(a.historyComplete));
    let snapshot: PortfolioInput["snapshot"];
    for (const candidate of [...preferred, ...different]) {
      try { snapshot = reader.readRetainedHistoryEvidence(bindingId, candidate) ?? undefined; }
      catch (error) { if (!(error instanceof StoreCorruptionError)) break; }
      if (snapshot !== undefined) break;
    }
    inputs.push(snapshot === undefined ? { ...input, error: "SNAPSHOT_UNAVAILABLE" } : { ...input, snapshot });
  }
  return buildPortfolio(inputs, generatedAt, window, selection);
}
