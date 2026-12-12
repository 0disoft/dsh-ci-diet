export type ReviewSection = "plans" | "changes" | "history" | "plan" | "change";

export function validPage(section: unknown, after: unknown, id: unknown): boolean {
  if (section === "plan" || section === "change") return typeof id === "string" && after === undefined;
  if (section === undefined) return after === undefined;
  if (section !== "plans" && section !== "changes" && section !== "history") return false;
  return after === undefined || (typeof after === "string" && /^-?\d{1,16}:[A-Za-z0-9_-]{1,200}$/.test(after));
}

/** Keyset pagination remains stable when a newer record arrives or the boundary disappears. */
export function reviewPage<T>(items: readonly T[], key: (item: T) => [string, string], after?: string) {
  const [time, id] = after?.split(":") ?? [];
  const rows = items.map(item => {
    const [at, id] = key(item);
    return { item, time: Date.parse(at), id };
  }).filter(row => time === undefined || row.time < Number(time) || (row.time === Number(time) && row.id < id!));
  rows.sort((a, b) => b.time - a.time || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1));
  const page = rows.slice(0, 10);
  const last = page.at(-1);
  return { items: page.map(row => row.item), next: last && rows.length > page.length ? last.time + ":" + last.id : null };
}
