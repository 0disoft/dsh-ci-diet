import { PatchStore } from "../core/patch/store.ts";
import { collectionWindow, collectPortfolio, MAX_PORTFOLIO_CHECKOUTS } from "./portfolio.ts";
import { validCollectionWindow } from "../core/history/window.ts";
import { renderPortfolio } from "../core/report/portfolio.ts";
import { previewPortfolioCollection, readPortfolioCollection, runPortfolioCollection } from "../core/portfolio/collect.ts";
import { comparePortfolioPeriods } from "../core/portfolio/comparison.ts";
import { collectionId, loadPortfolioProfile, portfolioProfile, previousPortfolioWindow } from "../core/portfolio/profile.ts";
import { EXIT_OK, EXIT_INCOMPLETE } from "./exit.ts";
import { outputJson } from "./output.ts";
import type { Options } from "./options.ts";
import { UsageError } from "./options.ts";
import { type CliRuntime } from "./context.ts";

export async function portfolioCommand(io: CliRuntime, options: Options): Promise<number> {
  const { portfolioResumeId: resumeId, portfolioCollectionId: readId, portfolioProfilePath: profilePath,
    portfolioFrom: from, portfolioTo: to, portfolioRequestLimit: requestLimit } = options;
  const byId = resumeId !== null || readId !== null;
  const collects = options.portfolioPreview || options.network || resumeId !== null;
  if (options.repo !== null || options.accountMinutesUsed !== null || options.includedMinutes !== null
    || (collects && options.portfolioMaxAgeHours !== null) || (!collects && (options.days !== null || options.rules !== null))
    || (profilePath !== null && (options.checkouts.length > 0 || options.days !== null || options.rules !== null))
    || (byId && (profilePath !== null || options.checkouts.length > 0 || from !== null || to !== null
      || options.days !== null || options.rules !== null || options.portfolioMaxAgeHours !== null))
    || (readId !== null && collects) || (resumeId !== null && !options.network && !options.portfolioPreview)
    || (requestLimit !== null && !collects)) throw new UsageError("INCOMPATIBLE_PORTFOLIO_OPTIONS");
  if ((from === null) !== (to === null)) throw new UsageError("PORTFOLIO_WINDOW_REQUIRES_FROM_AND_TO");

  const currentTime = io.now();
  const window = from === null || to === null ? undefined : { from, to };
  if (window !== undefined && (Date.parse(window.from) >= Date.parse(window.to) || options.days !== null
    || options.portfolioMaxAgeHours !== null)) throw new UsageError("INVALID_PORTFOLIO_WINDOW");
  const stateDir = io.stateDirOf(options);
  const config = options.days === null ? options.config
    : { ...options.config, history: { ...options.config.history, lookbackDays: options.days } };
  const state = new PatchStore(stateDir, config.storage);
  if (!byId && profilePath === null && (options.checkouts.length < 1 || options.checkouts.length > MAX_PORTFOLIO_CHECKOUTS)) {
    throw new UsageError("PORTFOLIO_REQUIRES_1_TO_" + MAX_PORTFOLIO_CHECKOUTS + "_CHECKOUTS");
  }
  const profile = byId ? undefined : profilePath === null
    ? portfolioProfile({ paths: options.checkouts, config, rules: options.rules ?? undefined }) : loadPortfolioProfile(profilePath, config);
  const launch = { failedOnly: options.portfolioFailedOnly, accountUsage: options.accountUsage, stateDir, now: currentTime, signal: io.context.signal, requestLimit: requestLimit ?? undefined,
    onCollection: (id: string) => io.writeErr("Portfolio collection " + id + "\n") };
  const chosenWindow = !byId && collects
    ? window ?? collectionWindow(currentTime, profile!.config.history.lookbackDays) : window;
  if (!byId && collects && !validCollectionWindow(chosenWindow!, currentTime)) throw new UsageError("INVALID_HISTORY_COLLECTION_WINDOW");
  const chosenId = readId ?? (profile !== undefined && profilePath !== null && window !== undefined && !collects
    ? collectionId(profile, window) : null);
  if (options.portfolioComparePrevious && chosenId === null && !collects) throw new UsageError("PORTFOLIO_COMPARISON_REQUIRES_COLLECTION");
  if (options.portfolioPreview) {
    const plan = previewPortfolioCollection(resumeId ? { ...launch, resumeId } : { ...launch, profile: profile!, window: chosenWindow! });
    const { counts } = plan;
    const rendered = options.json || options.format === "json" ? JSON.stringify(plan, null, 2) : [
      "Offline preview · " + plan.id + " · " + plan.asOf,
      plan.window.from + " → " + plan.window.to,
      "Reuse " + counts.reuse + " · refresh " + counts.refresh + " · hold " + counts.hold,
      "Requests ≤ " + plan.requestCeiling + " · shared limit " + plan.requestLimit + " · per repository " + plan.perRepository
        + " · concurrency " + plan.repositoryConcurrency,
      ...plan.actions.map(row => [row.index + 1, row.repository ?? "—", row.action, row.reason].join(" · ")),
    ].join("\n");
    if (options.out === null) io.writeOut(rendered + "\n");
    else io.writeAtomically(options.out, rendered + "\n");
    return EXIT_OK;
  }
  const saved = resumeId !== null ? await runPortfolioCollection({ ...launch, resumeId })
    : collects ? await runPortfolioCollection({ ...launch, profile: profile!, window: chosenWindow! })
      : chosenId !== null ? readPortfolioCollection(state, chosenId, currentTime) : null;
  const portfolio = saved?.report ?? await collectPortfolio({ paths: profile!.paths, stateDir, network: false,
    now: currentTime, config: profile!.config, window, maxAgeHours: options.portfolioMaxAgeHours ?? undefined, signal: io.context.signal });
  const periodComparison = options.portfolioComparePrevious && saved !== null ? (() => {
    const previousWindow = previousPortfolioWindow(saved.collection.window);
    const id = collectionId(saved.collection.profile, previousWindow);
    const previous = state.portfolio.read(id) === null ? null : readPortfolioCollection(state, id, currentTime).report;
    return comparePortfolioPeriods(portfolio, previous, previousWindow, id);
  })() : undefined;
  const report = periodComparison === undefined ? portfolio : { ...portfolio, periodComparison };
  const rendered = options.json || options.format === "json" ? outputJson("portfolio", report, options.contract)
    : renderPortfolio(report, options.format === "html" ? "html" : "text");
  if (options.out === null) io.writeOut(rendered);
  else io.writeAtomically(options.out, rendered);
  return options.requireComplete && (!report.complete || periodComparison?.previousComplete === false) ? EXIT_INCOMPLETE : EXIT_OK;
}
