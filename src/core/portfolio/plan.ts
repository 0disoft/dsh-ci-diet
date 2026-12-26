import type { GithubRemote } from "../scan/binding.ts";
import type { PortfolioRow } from "./store.ts";
import { schedule } from "./scheduling.ts";

export interface Target { root: string; index: number; remote: GithubRemote }
export interface Observation {
  row: PortfolioRow;
  target?: Target;
  reason?: string;
}

/** One scheduled job per remote. Alternate checkouts share its request cap. */
export function planCollection(observations: readonly Observation[], estimates: ReadonlyMap<string, number>, failedOnly: boolean) {
  const rows = observations.map(item => item.row);
  const completed = new Set(observations.flatMap(({ row, reason }) => !reason && row.state === "complete" && row.repository ? [row.repository.toLowerCase()] : []));
  const groups = new Map<string, Target[]>();
  const unavailable = new Map<number, string>();
  const actions = observations.map(({ row, target, reason }, index) => {
    const item = (action: "reuse" | "refresh" | "hold", why: string) =>
      ({ index, repository: row.repository ?? null, action, reason: why });
    if (row.state === "complete" && !reason) return item("reuse", "RETAINED");
    if (!target) {
      const error = reason ?? row.error ?? "UNAVAILABLE";
      unavailable.set(index, error);
      return item("hold", error);
    }
    const key = target.remote.fullName.toLowerCase();
    if (completed.has(key)) {
      rows[index] = { state: "duplicate", repository: target.remote.fullName, checkout: target.root };
      return item("hold", "DUPLICATE_REPOSITORY");
    }
    if (failedOnly && row.state !== "failed" && row.state !== "partial") return item("hold", reason ?? "NOT_FAILED");
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
    return group.length > 1 ? item("hold", "SHARED_REPOSITORY_FALLBACK") : item("refresh", reason ?? row.error ?? row.state);
  });
  const queue = schedule([...groups].map(([key, group]) => ({
    key, group, previous: rows[group[0]!.index]!.budget?.dispatchAttempts ?? estimates.get(key) ?? 0,
  })));
  const reuse = actions.filter(item => item.action === "reuse").length;
  return { rows, queue, actions, unavailable, counts: { reuse, refresh: queue.length, hold: rows.length - reuse - queue.length } };
}
