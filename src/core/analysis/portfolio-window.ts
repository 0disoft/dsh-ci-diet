import { historyWindowKey, sameHistoryWindow, type HistoryWindow } from "../history/window.ts";

export const DEFAULT_PORTFOLIO_MAX_AGE_HOURS = 24;

interface WindowObservation {
  readonly repositoryKey: string;
  readonly window: HistoryWindow;
  readonly historyComplete: boolean;
}

export function selectPortfolioWindow(observations: readonly WindowObservation[], now: Date, maxAgeHours: number,
  requested?: HistoryWindow, mode: "automatic" | "explicit" | "collection" = requested === undefined ? "automatic" : "explicit") {
  const end = now.getTime();
  const cutoff = end - maxAgeHours * 3_600_000;
  const groups = new Map<string, { window: HistoryWindow; recorded: Set<string>; complete: Set<string> }>();
  for (const { window, repositoryKey, historyComplete } of observations) {
    const key = historyWindowKey(window);
    const group = groups.get(key) ?? { window, recorded: new Set<string>(), complete: new Set<string>() };
    group.recorded.add(repositoryKey);
    if (historyComplete) group.complete.add(repositoryKey);
    groups.set(key, group);
  }
  const candidates = [...groups.values()].map(({ window, recorded, complete }) => {
    const to = Date.parse(window.to);
    return { window, repositories: recorded.size, completeRepositories: complete.size, fresh: to >= cutoff && to <= end };
  }).sort((a, b) => Number(b.fresh) - Number(a.fresh)
    || b.completeRepositories - a.completeRepositories || b.repositories - a.repositories
    || Date.parse(b.window.to) - Date.parse(a.window.to) || Date.parse(b.window.from) - Date.parse(a.window.from));
  const window = requested ?? candidates[0]?.window ?? null;
  const chosen = candidates.find((candidate) => sameHistoryWindow(candidate.window, window));
  return {
    window, mode, maxAgeHours, fresh: chosen?.fresh ?? null,
    completeRepositories: chosen?.completeRepositories ?? 0, repositories: chosen?.repositories ?? 0,
    candidateCount: candidates.length, alternatives: candidates.filter((candidate) => candidate !== chosen).slice(0, 10),
  };
}

export type PortfolioWindowSelection = ReturnType<typeof selectPortfolioWindow>;
