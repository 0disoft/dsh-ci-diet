import { HISTORY_LOOKBACK_DAYS_MAX } from "../policy/constants.ts";

export interface HistoryWindow { readonly from: string; readonly to: string }

const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/** Use UTC strings as exact window keys, including legacy subsecond timestamps. */
export function parseHistoryInstant(input: string): string | null {
  const match = INSTANT.exec(input);
  if (match === null) return null;
  const wall = Date.parse(match[1] + "Z"), time = Date.parse(input);
  if (!Number.isFinite(wall) || !Number.isFinite(time) || new Date(wall).toISOString().slice(0, 19) !== match[1]) return null;
  return new Date(time).toISOString();
}

export function historyWindowOf(value: { readonly requestedFrom: string; readonly requestedTo: string }): HistoryWindow {
  return { from: value.requestedFrom, to: value.requestedTo };
}

export function sameHistoryWindow(a: HistoryWindow | null, b: HistoryWindow | null): boolean {
  return a !== null && b !== null && Date.parse(a.from) === Date.parse(b.from) && Date.parse(a.to) === Date.parse(b.to);
}

export function historyWindowKey({ from, to }: HistoryWindow): string {
  return Date.parse(from) + ":" + Date.parse(to);
}

/** GitHub runs are listed with inclusive, second-precision creation bounds. */
export function validCollectionWindow(window: HistoryWindow, now: Date): boolean {
  const start = Date.parse(window.from), end = Date.parse(window.to);
  return start % 1000 === 0 && end % 1000 === 0 && start < end && end <= now.getTime()
    && end - start <= HISTORY_LOOKBACK_DAYS_MAX * 86_400_000;
}
