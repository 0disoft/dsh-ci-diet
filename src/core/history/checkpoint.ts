import { createHash } from "node:crypto";
import type { GitHubRun } from "../../adapters/github/client.ts";
import type { HistoryBundle, HistoryJob } from "./model.ts";

export const CHECKPOINT_MAX_BYTES = 16 * 1024 * 1024;

export type CheckpointItem =
  | { readonly kind: "jobs"; readonly key: string; readonly at: number; readonly jobs: readonly HistoryJob[] }
  | { readonly kind: "content"; readonly key: string; readonly at: number; readonly text: string }
  | { readonly kind: "parents"; readonly key: string; readonly at: number; readonly parents: readonly string[] }
  | { readonly kind: "discovery"; readonly key: string; readonly at: number; readonly runs: readonly GitHubRun[]; readonly workflows: HistoryBundle["workflows"] }
  | { readonly kind: "files"; readonly key: string; readonly at: number; readonly files: readonly string[] };

export interface CheckpointStore {
  read(repositoryId: string, now: Date): readonly CheckpointItem[];
  merge(repositoryId: string, now: Date, items: readonly CheckpointItem[]): void;
}

interface CheckpointRecord {
  readonly version: 1;
  readonly repositoryId: string;
  readonly items: readonly CheckpointItem[];
}

function checksum(record: CheckpointRecord): string {
  return createHash("sha256").update(JSON.stringify(record), "utf8").digest("hex");
}

/** The cache is opportunistic. Damaged or incompatible records are cache misses. */
export function readCheckpoint(value: unknown, repositoryId: string, cutoff: number): CheckpointItem[] {
  const envelope = value as { record?: CheckpointRecord; checksum?: unknown } | null;
  const record = envelope?.record;
  if (record?.version !== 1 || record.repositoryId !== repositoryId || !Array.isArray(record.items)
    || checksum(record) !== envelope?.checksum) return [];
  return record.items.filter((item) => item !== null && typeof item === "object" && typeof item.key === "string"
    && Number.isSafeInteger(item.at) && item.at >= cutoff && (
      (item.kind === "jobs" && Array.isArray(item.jobs))
      || (item.kind === "content" && typeof item.text === "string")
      || (item.kind === "parents" && Array.isArray(item.parents) && item.parents.every((parent: unknown) => typeof parent === "string"))
      || (item.kind === "discovery" && Array.isArray(item.runs) && Array.isArray(item.workflows))
      || (item.kind === "files" && Array.isArray(item.files) && item.files.every((file: unknown) => typeof file === "string"))
    ));
}

export function checkpointText(repositoryId: string, entries: readonly CheckpointItem[], limit: number): string {
  const items: CheckpointItem[] = [];
  // Reserve space for the envelope before filling it with the newest entries.
  let size = 256 + Buffer.byteLength(repositoryId, "utf8");
  for (const item of [...entries].sort((a, b) => b.at - a.at)) {
    const additional = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (size + additional > limit) continue;
    items.push(item);
    size += additional;
  }
  const record: CheckpointRecord = { version: 1, repositoryId, items };
  return JSON.stringify({ record, checksum: checksum(record) }) + "\n";
}

export class SyncObservations {
  private readonly store: CheckpointStore | undefined;
  private readonly now: Date;
  private repositoryId: string | null = null;
  private readonly previous = new Map<string, CheckpointItem>();
  private readonly completed = new Map<string, CheckpointItem>();
  readonly reused = { attempts: 0, definitions: 0, commits: 0 };

  constructor(store: CheckpointStore | undefined, now: Date) {
    this.store = store;
    this.now = now;
  }

  open(repositoryId: string): void {
    this.repositoryId = repositoryId;
    for (const item of this.store?.read(repositoryId, this.now) ?? []) this.previous.set(item.key, item);
  }

  cached(key: string): CheckpointItem | undefined {
    return this.previous.get(key);
  }

  record(item: CheckpointItem): void {
    if (this.store !== undefined) this.completed.set(item.key, item);
  }

  flush(): void {
    if (this.repositoryId === null || this.completed.size === 0) return;
    try {
      this.store?.merge(this.repositoryId, this.now, [...this.completed.values()]);
      this.completed.clear();
    } catch {
      // The cache cannot prevent a report or replace a cancellation error.
    }
  }
}
