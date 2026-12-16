import { reviewPage } from "../support/page.ts";
import { join } from "node:path";
import { ReportIndex } from "../report/index-cache.ts";
import { ID_PATTERN } from "../support/store-files.ts";

type Kind = "plans" | "changes";
interface Entry { at: string; id: string; bindingId: string }
interface Group { bindingId: string; ids: Entry[] }

function groupByBinding(entries: readonly Entry[]): Group[] {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const { bindingId } = entry;
    const ids = groups.get(bindingId) ?? [];
    ids.push(entry);
    groups.set(bindingId, ids);
  }
  return Array.from(groups, ([bindingId, ids]) => ({ bindingId, ids }));
}

/** Locations only. Approval and recovery always use the authoritative journal. */
export class JournalIndex {
  private readonly cache: ReportIndex;
  private readonly root: string;

  constructor(root: string, write: (path: string, value: unknown) => void) {
    this.root = root;
    this.cache = new ReportIndex(root, write);
  }

  private read(kind: Kind) {
    const stored = this.cache.read<string>("journal-" + kind, [join(this.root, kind)]);
    if (!stored) return null;
    let groups: Group[];
    try {
      groups = stored.map(value => JSON.parse(value) as Group);
    } catch { return null; }
    return groups?.every(group => typeof group?.bindingId === "string" && Array.isArray(group.ids)
      && group.ids.every(row => row?.bindingId === group.bindingId && typeof row.id === "string" && ID_PATTERN.test(row.id) && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)))) ? groups : null;
  }

  page<T>(kind: Kind, bindingId: string, after: string | undefined, locate: (item: T) => Entry, read: (id: string) => T | null) {
    const groups = this.read(kind);
    if (!groups) return null;
    const rows = groups.find(group => group.bindingId === bindingId)?.ids ?? [];
    const page = reviewPage(rows, row => [row.at, row.id], after);
    const items: T[] = [];
    for (const row of page.items) {
      const item = read(row.id);
      if (item === null) return null;
      const actual = locate(item);
      if (actual.id !== row.id || actual.bindingId !== bindingId || actual.at !== row.at) return null;
      items.push(item);
    }
    return { items, count: rows.length, next: page.next };
  }

  list<T>(kind: Kind, bindingId: string, scan: () => T[], locate: (item: T) => Entry, read: (id: string) => T | null): T[] {
    const groups = this.read(kind);
    if (groups !== null) {
      const ids = groups.find(group => group.bindingId === bindingId)?.ids ?? [];
      const items: T[] = [];
      for (const { id } of ids) {
        const item = read(id);
        if (item === null) break;
        const location = locate(item);
        if (location.bindingId !== bindingId || location.id !== id) break;
        items.push(item);
      }
      if (items.length === ids.length) return items;
    }
    let all: T[] = [];
    this.cache.rebuild("journal-" + kind, [join(this.root, kind)], () => {
      all = scan();
      return groupByBinding(all.map(locate)).map(group => JSON.stringify(group));
    });
    return all.filter(item => locate(item).bindingId === bindingId);
  }

  /** Read the old stamp before the atomic replacement. Called under the store lock. */
  publish(kind: Kind, entry: Entry, write: () => void, scan: () => Entry[]): void {
    const prior = this.read(kind);
    write();
    try {
      const groups = prior === null ? groupByBinding(scan()) : prior.map(({ bindingId, ids }) =>
        ({ bindingId, ids: ids.filter(row => row.id !== entry.id) }));
      if (prior !== null) {
        const target = groups.find(group => group.bindingId === entry.bindingId);
        if (target) target.ids.push(entry);
        else groups.push({ bindingId: entry.bindingId, ids: [entry] });
      }
      this.cache.save("journal-" + kind, [join(this.root, kind)], groups.filter(group => group.ids.length > 0).map(group => JSON.stringify(group)));
    } catch {
      // An unreadable sibling cannot roll back an already committed write.
    }
  }
}
