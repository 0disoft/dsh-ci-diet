import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function requireId(value: string, label: string): string {
  if (!ID_PATTERN.test(value)) throw new Error("STORE_INVALID_ID: " + label);
  return value;
}

/** Corrupt local state stays on disk for review and must not be treated as absent. */
export class StoreCorruptionError extends Error {
  constructor(path: string, reason: string) {
    super("STATE_INVALID: " + path + " (" + reason + ")");
    this.name = "StoreCorruptionError";
  }
}

export function entryBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Owned bytes only: never follow symbolic links or Windows junctions. */
export function deepBytes(path: string): number {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of readdirSync(path)) total += deepBytes(join(path, entry));
  return total;
}
