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
      return data;
    } catch {
      throw new StoreCorruptionError(path, "Portfolio collection checksum or scope mismatch");
    }
  }

  save(data: PortfolioCollection): void {
    const path = this.path(data.id);
    const hash = sha256Hex(JSON.stringify(data));
    this.io.withWriteLock(() => this.io.writeJsonUnlocked(path, { data, hash }));
  }
}
