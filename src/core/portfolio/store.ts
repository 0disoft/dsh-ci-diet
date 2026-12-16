import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sha256Hex } from "../../shared/cdj1.ts";
import type { PortfolioRequestBudget } from "../../adapters/github/budget.ts";
import type { BudgetLedger } from "../contracts/schema.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import { validCollectionWindow, type HistoryWindow } from "../history/window.ts";
import type { StoredHistoryCandidate } from "../report/store.ts";
import { StoreCorruptionError } from "../support/store-files.ts";
import { COLLECTION_ID, collectionId, type PortfolioProfile } from "./profile.ts";

export interface PortfolioRow {
  readonly checkout: string;
  readonly repository?: string;
  readonly bindingId?: string;
  readonly candidate?: StoredHistoryCandidate;
  readonly state: "pending" | "failed" | "partial" | "complete" | "duplicate";
  readonly error?: string;
  readonly budget?: BudgetLedger;
}

export interface PortfolioCollection {
  readonly version: 1;
  readonly id: string;
  readonly profile: PortfolioProfile;
  readonly window: HistoryWindow;
  readonly startedAt: string;
  readonly rows: readonly PortfolioRow[];
  readonly lastAttempt?: { readonly requests: ReturnType<PortfolioRequestBudget["snapshot"]>; readonly reusedRepositories: number };
}

interface CollectionStoreIO {
  readonly root: string;
  readJson(path: string): unknown;
  withWriteLock<T>(run: () => T): T;
  writeJsonUnlocked(path: string, value: unknown): void;
}

interface Delta {
  base: string;
  rows: [number, PortfolioRow][];
  lastAttempt: PortfolioCollection["lastAttempt"];
}

export class PortfolioCollectionStore {
  private readonly io: CollectionStoreIO;

  constructor(io: CollectionStoreIO) { this.io = io; }

  private path(id: string): string {
    if (!COLLECTION_ID.test(id)) throw new Error("INVALID_PORTFOLIO_COLLECTION_ID");
    return join(this.io.root, "portfolio", id + ".json");
  }

  read(id: string): PortfolioCollection | null {
    const path = this.path(id);
    const envelope = this.io.readJson(path) as { data: PortfolioCollection; hash: string } | null;
    if (envelope === null) return null;
    try {
      const data = envelope.data;
      if (sha256Hex(JSON.stringify(data)) !== envelope.hash || data.version !== 1 || data.id !== id
        || !validCollectionWindow(data.window, new Date(data.startedAt)) || collectionId(data.profile, data.window) !== id
        || !Array.isArray(data.rows) || data.rows.length !== data.profile.paths.length) throw new Error("INVALID_COLLECTION");
      assertValidDocument("Config", data.profile.config);
      const generation = (envelope as { generation?: string }).generation;
      if (!generation) return data;
      const pending = this.io.readJson(path + ".delta") as { delta: Delta; hash: string } | null;
      if (!pending || pending.delta.base !== generation) return data;
      if (sha256Hex(JSON.stringify(pending.delta)) !== pending.hash) throw new Error("INVALID_DELTA");
      const rows = [...data.rows];
      for (const [index, row] of pending.delta.rows) {
        if (!Number.isInteger(index) || index < 0 || index >= rows.length || !row) throw new Error("INVALID_ROW");
        rows[index] = row;
      }
      return { ...data, rows, lastAttempt: pending.delta.lastAttempt };
    } catch {
      throw new StoreCorruptionError(path, "Portfolio collection checksum or scope mismatch");
    }
  }

  // Called under the collection lease. Persist a bounded cumulative delta
  // against one immutable base. A new base atomically supersedes old deltas.
  private base?: { data: PortfolioCollection; generation: string };
  checkpoint(data: PortfolioCollection) {
    const base = this.base;
    if (!base || base.data.id !== data.id || data.rows.length < 20) return this.save(data);
    const rows: Delta["rows"] = [];
    data.rows.forEach((row, i) => { if (row !== base.data.rows[i]) rows.push([i, row]); });
    if (rows.length >= 12) return this.save(data);
    const delta = { base: base.generation, rows, lastAttempt: data.lastAttempt };
    const hash = sha256Hex(JSON.stringify(delta));
    this.io.withWriteLock(() => this.io.writeJsonUnlocked(this.path(data.id) + ".delta", { delta, hash }));
  }

  save(data: PortfolioCollection): void {
    const path = this.path(data.id);
    const hash = sha256Hex(JSON.stringify(data));
    const generation = randomUUID();
    this.io.withWriteLock(() => this.io.writeJsonUnlocked(path, { data, hash, generation }));
    this.base = { data, generation };
  }
}
