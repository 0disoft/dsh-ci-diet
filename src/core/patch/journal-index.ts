import { join } from "node:path";
import { ReportIndex } from "../report/index-cache.ts";
import { ID_PATTERN } from "../support/store-files.ts";

type Kind = "plans" | "changes";
interface Entry { id: string; bindingId: string }
interface Group { bindingId: string; ids: string[] }

function groupByBinding(entries: readonly Entry[]): Group[] {
  const groups = new Map<string, string[]>();
  for (const { id, bindingId } of entries) {
    const ids = groups.get(bindingId) ?? [];
    ids.push(id);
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
    const groups = this.cache.read<Group>("journal-" + kind, [join(this.root, kind)]);
    return groups?.every(group => typeof group?.bindingId === "string" && Array.isArray(group.ids)
      && group.ids.every(id => typeof id === "string" && ID_PATTERN.test(id))) ? groups : null;
  }

  list<T>(kind: Kind, bindingId: string, scan: () => T[], locate: (item: T) => Entry, read: (id: string) => T | null): T[] {
    const groups = this.read(kind);
    if (groups !== null) {
      const ids = groups.find(group => group.bindingId === bindingId)?.ids ?? [];
      const items: T[] = [];
      for (const id of ids) {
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
      return groupByBinding(all.map(locate));
    });
    return all.filter(item => locate(item).bindingId === bindingId);
  }

  /** Read the old stamp before the atomic replacement. Called under the store lock. */
  publish(kind: Kind, entry: Entry, write: () => void, scan: () => Entry[]): void {
    const prior = this.read(kind);
    write();
    try {
      const groups = prior === null ? groupByBinding(scan()) : prior.map(({ bindingId, ids }) =>
        ({ bindingId, ids: ids.filter(id => id !== entry.id) }));
      if (prior !== null) {
        const target = groups.find(group => group.bindingId === entry.bindingId);
        if (target) target.ids.push(entry.id);
        else groups.push({ bindingId: entry.bindingId, ids: [entry.id] });
      }
      this.cache.save("journal-" + kind, [join(this.root, kind)], groups.filter(group => group.ids.length > 0));
    } catch {
      // An unreadable sibling cannot roll back an already committed write.
    }
  }
}
