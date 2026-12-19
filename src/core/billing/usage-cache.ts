import { resolve } from "node:path";
import { digestOf } from "../../shared/cdj1.ts";
import { isMonthlyUsage, type MonthlyUsage } from "../../shared/monthly-usage.ts";
import type { HistoryBundle } from "../history/model.ts";

export const USAGE_TTL_MS = 6 * 60 * 60 * 1000;

export interface UsageScope {
  ownerType: "User" | "Organization";
  ownerId: string;
  owner: string;
  repository: { id: string; name: string } | null;
}

export function usageScope(history: Pick<HistoryBundle, "repositoryId" | "repositoryOwnerId" | "repositoryOwnerType" | "repositoryFullName">,
  account = false): UsageScope | null {
  const { repositoryOwnerType: ownerType, repositoryFullName, repositoryOwnerId, repositoryId } = history;
  if (ownerType !== "User" && ownerType !== "Organization") return null;
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repositoryFullName)) return null;
  const name = repositoryFullName.toLowerCase();
  const owner = name.split("/")[0]!;
  if (account && !repositoryOwnerId) return null;
  return { ownerType, owner, ownerId: repositoryOwnerId ?? "login:" + owner,
    repository: account ? null : { id: repositoryId, name } };
}

interface UsageIO {
  readonly root: string;
  path(key: string): string;
  readJson<T>(path: string): T | null;
  withWriteLock<T>(run: () => T): T;
  writeJsonUnlocked(path: string, value: unknown): void;
}

const pending = new Map<string, Promise<MonthlyUsage>>();

function keyOf(scope: UsageScope, month: string): string {
  return digestOf({ version: 1, scope, month }).slice(7);
}

function waitFor(promise: Promise<MonthlyUsage>, signal: AbortSignal): Promise<MonthlyUsage> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class UsageCache {
  private readonly io: UsageIO;
  constructor(io: UsageIO) { this.io = io; }

  read(scope: UsageScope, month: string): MonthlyUsage | null {
    const key = keyOf(scope, month);
    try {
      const entry = this.io.readJson<{ key: string; usage: MonthlyUsage }>(this.io.path(key));
      return entry?.key === key && isMonthlyUsage(entry.usage) && entry.usage.month === month ? entry.usage : null;
    } catch { return null; }
  }

  async collect(scope: UsageScope, now: Date, signal: AbortSignal, load: () => Promise<MonthlyUsage>, force = false): Promise<MonthlyUsage> {
    signal.throwIfAborted();
    const month = now.toISOString().slice(0, 7);
    const cached = this.read(scope, month);
    if (!force && cached && (cached.status === "available" || cached.status === "empty")) {
      const age = now.getTime() - Date.parse(cached.collectedAt);
      if (age >= 0 && age < USAGE_TTL_MS) return cached;
    }
    const key = keyOf(scope, month);
    const id = resolve(this.io.root, key);
    const running = pending.get(id);
    if (running) {
      try { return await waitFor(running, signal); }
      catch {
        signal.throwIfAborted();
        // A cancelled leader must not cancel another sync.
        return this.collect(scope, now, signal, load, force);
      }
    }
    const request = (async () => {
      const usage = await load();
      signal.throwIfAborted();
      if (!isMonthlyUsage(usage) || usage.month !== month) throw new Error("INVALID_MONTHLY_USAGE");
      try {
        this.io.withWriteLock(() => {
          const existing = this.read(scope, month);
          if (existing && Date.parse(existing.collectedAt) > Date.parse(usage.collectedAt)) return;
          this.io.writeJsonUnlocked(this.io.path(key), { key, usage });
        });
      } catch {
        // Optional storage must not invalidate collected Actions evidence.
        return { month, collectedAt: usage.collectedAt, status: "unavailable" } as const;
      }
      return usage;
    })();
    pending.set(id, request);
    try { return await request; }
    finally { pending.delete(id); }
  }
}
