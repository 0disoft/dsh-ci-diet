import { UsageCache } from "./usage-cache.ts";
import type { reconcilePortfolio } from "./portfolio.ts";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { StoreCorruptionError } from "../support/store-files.ts";
import { billingReconciliationId, type BillingReconciliation } from "./reconcile.ts";

type BillingRecord = BillingReconciliation | ReturnType<typeof reconcilePortfolio>;

interface BillingStoreIO {
  readonly root: string;
  readJson<T>(path: string): T | null;
  withWriteLock<T>(run: () => T): T;
  writeJsonUnlocked(path: string, value: unknown): void;
}

/** Immutable local reconciliation results, independent of report and journal retention. */
export class BillingStore {
  readonly usage: UsageCache;
  private readonly io: BillingStoreIO;

  constructor(io: BillingStoreIO) {
    this.io = io;
    this.usage = new UsageCache({ ...io, path: key => this.path("usage_" + key) });
  }

  private path(id: string): string {
    if (!/^(?:billing|usage)_[a-f0-9]{64}$/.test(id)) throw new Error("BILLING_RECONCILIATION_ID");
    const directory = join(this.io.root, "billing");
    const path = join(directory, id + ".json");
    for (const [target, isDirectory] of [[directory, true], [path, false]] as const) {
      try {
        const stat = lstatSync(target);
        if (isDirectory ? !stat.isDirectory() : !stat.isFile()) throw new StoreCorruptionError(target, "invalid billing store path");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return path;
  }

  read(id: string): BillingRecord | null {
    if (!id.startsWith("billing_")) throw new Error("BILLING_RECONCILIATION_ID");
    const path = this.path(id);
    const record = this.io.readJson<BillingRecord>(path);
    if (record === null) return null;
    const { reconciliationId, ...body } = record;
    try {
      if (record.schemaVersion === 1 && reconciliationId === id && billingReconciliationId(body) === id) return record;
    } catch {
      // Report an invalid record without printing any billing fields.
    }
    throw new StoreCorruptionError(path, "billing reconciliation content mismatch");
  }

  save(record: BillingRecord): BillingRecord {
    return this.io.withWriteLock(() => {
      const id = record.reconciliationId;
      const path = this.path(id);
      const existing = this.read(id);
      if (existing !== null) return existing;
      this.io.writeJsonUnlocked(path, record);
      return record;
    });
  }
}
