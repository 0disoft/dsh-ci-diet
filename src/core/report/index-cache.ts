import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "../../shared/cdj1.ts";

/** Atomic directory-entry changes invalidate a catalog across processes. */
function sourceStamp(directories: readonly string[]): string | null {
  const stamps: string[] = [];
  for (const directory of directories) {
    try {
      const info = lstatSync(directory, { bigint: true });
      if (!info.isDirectory()) return null;
      stamps.push([info.dev, info.ino, info.mtimeNs, info.ctimeNs].join("/"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      stamps.push("-");
    }
  }
  return stamps.join(" ");
}

interface Catalog<T> {
  readonly stamp: string;
  readonly entries: readonly T[];
  readonly digest: string;
}

/** Disposable lookup catalogs. Their entries locate records that callers validate. */
export class ReportIndex {
  private readonly directory: string;
  private readonly write: (path: string, value: unknown) => void;
  private readonly rebuilt = new Map<string, Catalog<unknown>>();

  constructor(root: string, write: (path: string, value: unknown) => void) {
    this.directory = join(root, "index");
    this.write = write;
  }

  private path(name: string): string | null {
    try {
      return lstatSync(this.directory).isDirectory() ? join(this.directory, name + "-v1.json") : null;
    } catch {
      return null;
    }
  }

  read<T>(name: string, sources: readonly string[]): readonly T[] | null {
    const stamp = sourceStamp(sources);
    const path = this.path(name);
    if (stamp === null || path === null) return null;
    const cached = this.rebuilt.get(name);
    if (cached?.stamp === stamp) return cached.entries as readonly T[];
    try {
      if (!lstatSync(path).isFile()) return null;
      const catalog = JSON.parse(readFileSync(path, "utf8")) as Catalog<T> | null;
      return catalog?.stamp === stamp && Array.isArray(catalog.entries) && digestOf(catalog.entries) === catalog.digest
        ? catalog.entries : null;
    } catch {
      return null;
    }
  }

  /** Rebuild without mutating a read-only store. Avoid caching across a racing write. */
  rebuild<T>(name: string, sources: readonly string[], scan: () => readonly T[]): readonly T[] {
    const stamp = sourceStamp(sources);
    const entries = scan();
    if (stamp !== null && stamp === sourceStamp(sources)) {
      this.rebuilt.set(name, { stamp, entries, digest: digestOf(entries) });
    }
    return entries;
  }

  /** Called with the store write lock after the canonical records are published. */
  save<T>(name: string, sources: readonly string[], entries: readonly T[]): void {
    const stamp = sourceStamp(sources);
    const path = this.path(name);
    if (stamp === null || path === null) return;
    const catalog = { stamp, entries, digest: digestOf(entries) };
    this.rebuilt.set(name, catalog);
    try {
      this.write(path, catalog);
    } catch {
      // A quota or I/O failure in the index cannot undo a committed record.
    }
  }

  /** Give canonical writes first use of the quota, including during recovery. */
  discardAll(): number {
    if (this.path("report-roots") === null) return 0;
    let freed = 0;
    try {
      for (const file of readdirSync(this.directory)) {
        if (/^(?:report-(?:roots|windows-[A-Za-z0-9_-]+)|journal-(?:plans|changes))-v1\.json$/.test(file)) {
          freed += this.discard(file.slice(0, -"-v1.json".length));
        }
      }
    } catch {
      // The caller rechecks the quota before writing any canonical records.
    }
    return freed;
  }

  discard(name: string): number {
    this.rebuilt.delete(name);
    const path = this.path(name);
    if (path === null) return 0;
    try {
      const info = lstatSync(path);
      if (!info.isFile()) return 0;
      rmSync(path);
      return info.size;
    } catch {
      return 0;
    }
  }
}
