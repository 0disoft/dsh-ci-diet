import { PatchStore } from "../core/patch/store.ts";
import { readPortfolioCollection, runPortfolioCollection } from "../core/portfolio/collect.ts";
import { collectionId, loadPortfolioProfile, portfolioProfile, previousPortfolioWindow } from "../core/portfolio/profile.ts";
import { validCollectionWindow } from "../core/history/window.ts";
import { buildDigest, renderDigest } from "../core/report/digest.ts";
import { EXIT_OK, EXIT_INCOMPLETE } from "./exit.ts";
import { UsageError, type Options } from "./options.ts";
import type { CliRuntime } from "./context.ts";

export function digestWindow(period: Options["period"], now: Date, through: string | null) {
  const end = through === null ? Date.parse(now.toISOString().slice(0, 10)) - 1000 : Date.parse(through);
  const window = { from: new Date(end + 1000 - (period === "weekly" ? 7 : 30) * 86400000).toISOString(),
    to: new Date(end).toISOString() };
  if (!validCollectionWindow(window, now)) throw new UsageError("INVALID_DIGEST_WINDOW");
  return window;
}

export async function digestCommand(io: CliRuntime, options: Options) {
  const { portfolioProfilePath: path, checkouts, network, period, config } = options;
  if ((path === null) !== (checkouts.length > 0) || options.portfolioFrom || options.portfolioCollectionId
    || options.portfolioResumeId || options.portfolioComparePrevious || options.portfolioMaxAgeHours || options.portfolioRequestLimit
    || options.days || options.rules || options.repo || options.accountMinutesUsed !== null || options.includedMinutes !== null
    || (options.json && ["markdown", "html"].includes(options.format))) throw new UsageError("INVALID_DIGEST_OPTIONS");
  const profile = path ? loadPortfolioProfile(path, config) : portfolioProfile({ paths: checkouts, config });
  const now = io.now(), stateDir = io.stateDirOf(options);
  const store = new PatchStore(stateDir, profile.config.storage);
  const window = digestWindow(period, now, options.portfolioTo);
  const prior = previousPortfolioWindow(window);
  async function load(range: typeof window) {
    const id = collectionId(profile, range);
    if (network) return runPortfolioCollection({ profile, stateDir, window: range, now, signal: io.context.signal });
    return store.portfolio.read(id) ? readPortfolioCollection(store, id, now) : null;
  }
  const previous = await load(prior);
  const current = await load(window);
  if (!current) {
    io.writeErr("DIGEST_COLLECTION_UNAVAILABLE " + collectionId(profile, window) + " (collect with --network)\n");
    return EXIT_INCOMPLETE;
  }
  const digest = buildDigest(store, period, current, previous);
  const text = options.json || options.format === "json" ? JSON.stringify(digest, null, 2) + "\n"
    : renderDigest(digest, options.format === "html");
  if (options.out) io.writeAtomically(options.out, text);
  else io.writeOut(text);
  return options.requireComplete && !digest.complete ? EXIT_INCOMPLETE : EXIT_OK;
}
