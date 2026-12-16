import { reviewPage } from "../support/page.ts";
import { join } from "node:path";
import { ReportIndex } from "../report/index-cache.ts";
import { ID_PATTERN } from "../support/store-files.ts";

type Kind = "plans" | "changes";
interface Entry { link?: string; at: string; id: string; bindingId: string }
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

// Only decode the selected binding on reads. IDs cannot contain ':' or ','.
// Store epoch milliseconds once per entry, without repeating binding IDs.
function encode(group: Group) {
  return group.bindingId + "," + group.ids.map(row => Date.parse(row.at) + ":" + row.id + "|" + (row.link ?? "")).join(",");
}

function decode(value: string): Group {
  const [bindingId, ...entries] = value.split(",");
  if (!bindingId || !ID_PATTERN.test(bindingId) || !entries.length) throw new Error("INVALID_GROUP");
  const ids = entries.map(pair => {
    const match = /^(-?\d{1,16}):([A-Za-z0-9_-]+)\|([A-Za-z0-9_:-]*)$/.exec(pair);
    if (!match) throw new Error("INVALID_LOCATION");
    return { bindingId, id: match[2]!, link: match[3]!, at: new Date(Number(match[1])).toISOString() };
  });
  return { bindingId, ids };
}

/** Locations only. Approval and recovery always use the authoritative journal. */
export class JournalIndex {
  private readonly cache: ReportIndex;
  private readonly root: string;

  constructor(root: string, write: (path: string, value: unknown) => void) {
    this.root = root;
    this.cache = new ReportIndex(root, write);
  }

  private read(kind: Kind, bindingId?: string) {
    const stored = this.cache.read<string>("journal-" + kind, [join(this.root, kind)]);
    if (!stored || !stored.every(row => typeof row === "string" && /^[A-Za-z0-9_-]+,/.test(row))) return null;
    try {
      if (!bindingId) return stored.map(decode);
      const prefix = bindingId + ",";
      return stored.filter(row => row.startsWith(prefix)).map(decode);
    } catch { return null; }
  }

  links(kind: Kind, bindingId: string) {
    const groups = this.read(kind, bindingId);
    return groups ? groups.find(group => group.bindingId === bindingId)?.ids ?? [] : null;
  }

  page<T>(kind: Kind, bindingId: string, after: string | undefined, locate: (item: T) => Entry, read: (id: string) => T | null) {
    const groups = this.read(kind, bindingId);
    if (!groups) return null;
    const rows = groups.find(group => group.bindingId === bindingId)?.ids ?? [];
    const page = reviewPage(rows, row => [row.at, row.id], after);
    const items: T[] = [];
    for (const row of page.items) {
      const item = read(row.id);
      if (item === null) return null;
      const actual = locate(item);
      if (actual.id !== row.id || actual.bindingId !== bindingId || Date.parse(actual.at) !== Date.parse(row.at)) return null;
      items.push(item);
    }
    return { items, count: rows.length, next: page.next };
  }

  list<T>(kind: Kind, bindingId: string, scan: () => T[], locate: (item: T) => Entry, read: (id: string) => T | null): T[] {
    const groups = this.read(kind, bindingId);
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
      return groupByBinding(all.map(locate)).map(encode);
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
      this.cache.save("journal-" + kind, [join(this.root, kind)], groups.filter(group => group.ids.length > 0).map(encode));
    } catch {
      // An unreadable sibling cannot roll back an already committed write.
    }
  }
}
