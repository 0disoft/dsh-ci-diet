import { join } from "node:path";
import { lstatSync, existsSync } from "node:fs";
import { digestOf } from "../../shared/cdj1.ts";
import {
  CHECKPOINT_MAX_BYTES,
  checkpointText,
  readCheckpoint,
  type CheckpointItem,
  type CheckpointStore,
} from "./checkpoint.ts";

export function checkpointStore(
  workspaceRoot: string,
  repository: string,
  cutoff: (now: Date) => number,
  directory: string,
  cap: number,
  io: {
    read(path: string): unknown;
    lock(f: () => void): void;
    write(path: string, value: string): void;
  },
): CheckpointStore {
  const scope = digestOf({ workspaceRoot, repository: repository.toLowerCase() }).slice(
    "sha256:".length,
  );
  const path = join(directory, "sync-" + scope + ".json");
  const limit = cap > 0 ? Math.min(CHECKPOINT_MAX_BYTES, cap) : CHECKPOINT_MAX_BYTES;
  const read = (repositoryId: string, now: Date): CheckpointItem[] => {
    try {
      if (!lstatSync(directory).isDirectory()) return [];
      const entry = lstatSync(path);
      if (!entry.isFile() || entry.size > limit) return [];
      return readCheckpoint(io.read(path), repositoryId, cutoff(now));
    } catch {
      return [];
    }
  };
  return {
    read,
    merge: (repositoryId, now, items) => {
      if (items.length === 0) return;
      io.lock(() => {
        if (existsSync(directory) && !lstatSync(directory).isDirectory())
          throw new Error("SYNC_CACHE_UNAVAILABLE");
        const merged = new Map(read(repositoryId, now).map((item) => [item.key, item]));
        for (const item of items) {
          const existing = merged.get(item.key);
          if (existing === undefined || existing.at <= item.at) merged.set(item.key, item);
        }
        const text = checkpointText(repositoryId, [...merged.values()], limit);
        if (Buffer.byteLength(text, "utf8") <= limit) io.write(path, text);
      });
    },
  };
}
