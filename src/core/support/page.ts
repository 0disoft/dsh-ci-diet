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
