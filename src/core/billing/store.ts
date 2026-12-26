import { digestOf } from "../../shared/cdj1.ts";
import { isCsvUsage, type CsvUsage } from "../../shared/monthly-usage.ts";
import { UsageCache, type UsageScope } from "./usage-cache.ts";
import type { reconcilePortfolio } from "./portfolio.ts";
import { lstatSync, readdirSync } from "node:fs";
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

  /** Only model-linked repository reconciliations can establish repository identity.
   * Legacy imports without IDs remain usable for the exact source report only. */
  latestCsv(scope: UsageScope, reportId: string, now: Date): CsvUsage | undefined {
    if (!scope.repository) return;
    const scopeId = digestOf(scope);
    const today = now.toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    const directory = join(this.io.root, "billing");
    let files: string[];
    try {
      if (!lstatSync(directory).isDirectory()) return;
      files = readdirSync(directory);
    } catch { return; }
    let latest: CsvUsage | undefined;
    for (const file of files.sort()) {
      if (!/^billing_[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const id = file.slice(0, -5);
        const savedAt = lstatSync(this.path(id)).mtime;
        if (savedAt > now || savedAt.toISOString().slice(0, 7) !== month) continue;
        const row = this.read(id);
        if (!row || !("buckets" in row) || !row.model) continue;
        const { source, scope: range, model } = row;
        if (source.kind !== "github-metered-usage-csv" || source.currency !== "USD" || range.dateTimezone !== "UTC"
          || range.account.kind !== scope.ownerType.toLowerCase() || range.account.name !== scope.owner
          || range.repository !== scope.repository.name || range.from.slice(0, 7) !== month || range.to > today
          || !source.inScope.rows || source.amountMismatchLines.length) continue;
        if (model.repositoryScopeId ? model.repositoryScopeId !== scopeId : model.reportId !== reportId) continue;
        const candidate = { from: range.from, to: range.to, savedAt: savedAt.toISOString(), netUsd: source.inScope.netUsd };
        if (isCsvUsage(candidate) && (!latest || candidate.to > latest.to
          || (candidate.to === latest.to && candidate.savedAt > latest.savedAt))) latest = candidate;
      } catch {
        // Invalid optional imports are never a basis for automatic estimates.
      }
    }
    return latest;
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
