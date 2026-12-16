import { JournalIndex } from "./journal-index.ts";
import { savedMeasurementOf, type SavedMeasurement } from "../analysis/saved-measurement.ts";
import type { ChangeEffect } from "../analysis/change-effect.ts";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { AnalysisReport, AppliedChange, Attestation, PatchPlan, PlanStatus, RepositoryBinding } from "../contracts/schema.ts";
import type { HistoryBundle } from "../history/model.ts";
import { CHECKPOINT_MAX_BYTES, checkpointText, readCheckpoint, type CheckpointItem, type CheckpointStore } from "../history/checkpoint.ts";
import { assertValidDocument, validationErrors } from "../contracts/validate.ts";
import type { DocumentKind } from "../contracts/validate.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { acquireStoreLock, withStoreWriteLock } from "./locks.ts";
import { STORE_WRITE_LOCK_WAIT_MS } from "../policy/constants.ts";
import { ReportStore, type HistoryEvidence, type StoredHistoryCandidate } from "../report/store.ts";
import { PortfolioCollectionStore } from "../portfolio/store.ts";
import { BillingStore } from "../billing/store.ts";
import { FindingReviewStore, findingOrigin, type FindingOrigin } from "../review/store.ts";
import { deepBytes, entryBytes, ID_PATTERN, requireId, StoreCorruptionError } from "../support/store-files.ts";

export { StoreCorruptionError } from "../support/store-files.ts";
export type { HistoryEvidence, StoredHistoryCandidate } from "../report/store.ts";

export interface PlanMeta {
  readonly patchVersions?: Readonly<Record<string, string>>;
  readonly coverageWriteAllowed: boolean;
  readonly reportId: string | null;
  readonly finding?: FindingOrigin;
}

export interface ApprovalNonce {
  readonly nonceId: string;
  readonly planDigest: string;
  readonly createdAt: string;
  readonly subjectId: string;
  readonly channel: "human-ui" | "human-cli";
}

export interface BackupManifest {
  readonly changeId: string;
  readonly workflowPath: string;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly createdAt: string;
}

export interface StoredBackup {
  readonly manifest: BackupManifest;
  readonly beforeText: string;
  readonly afterText: string;
}

export interface StoredPlan {
  readonly plan: PatchPlan;
  readonly meta: PlanMeta;
}

/** Index pointer that lets latestReport read one record instead of every report. */
function sha256Text(text: string): string {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
}

export function textHash(text: string): string {
  return sha256Text(text);
}

export interface PruneLimits {
  readonly reportDays: number;
  readonly planDays: number;
  readonly cacheDays: number;
  /** Product cache cap; oldest cache entries are pruned until the directory fits. */
  readonly cacheMaxBytes?: number;
}

export interface PruneResult {
  readonly removedReports: number;
  readonly removedPlans: number;
  readonly removedCacheEntries: number;
  readonly bytesFreed: number;
}

/** Product-level limits from `Config.storage`; `null` means the store does not enforce a quota. */
export interface StorageLimits {
  readonly storeMaxBytes: number;
  readonly warningPercent: number;
  readonly cacheMaxBytes: number;
  readonly pruneAppliedBackups: boolean;
}

export interface StorageStatus {
  readonly bytes: number;
  readonly files: number;
  readonly limit: number;
  readonly percent: number;
  readonly warning: boolean;
  readonly blocked: boolean;
}

/** A write that would cross the configured store quota is refused before any byte lands. */
export class StoreQuotaError extends Error {
  constructor(usedBytes: number, limitBytes: number, additionalBytes: number) {
    super(
      "STORAGE_QUOTA_EXCEEDED: " + usedBytes + " + " + additionalBytes + " bytes exceeds the " + limitBytes + "-byte store quota",
    );
    this.name = "StoreQuotaError";
  }
}

export interface AppliedBackupCandidate {
  readonly changeId: string;
  readonly planId: string;
  readonly workflowPath: string;
  readonly state: AppliedChange["state"];
  readonly appliedAt: string;
  readonly bytes: number;
  readonly backupPath: string;
  /** Digest of the backup manifest, so a changed backup invalidates an old token. */
  readonly backupHash: string;
}

export interface AppliedBackupCleanupResult {
  readonly removedBackups: number;
  readonly bytesFreed: number;
}

/**
 * Human-confirmation token for deleting applied backups. It binds the exact
 * change ids to their journal state, update time, size, and backup manifest, so
 * a listing becomes stale if anything about a selected backup changes.
 */
export function appliedBackupConfirmToken(candidates: readonly AppliedBackupCandidate[]): string {
  const sorted = candidates
    .map((candidate) => [candidate.changeId, candidate.state, candidate.appliedAt, candidate.bytes, candidate.backupHash].join("|"))
    .sort();
  return createHash("sha256").update(sorted.join("\n"), "utf8").digest("hex").slice(0, 16);
}

const DAY_MS = 86_400_000;
const USAGE_SNAPSHOT_TTL_MS = 1000;

function ageCutoff(now: Date, days: number): number {
  return now.getTime() - days * DAY_MS;
}

/** Digest of a backup manifest, or null when it is missing or unreadable. */
function backupManifestHash(directory: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(join(directory, "manifest.json"))).digest("hex");
  } catch {
    return null;
  }
}

function planLocation({ plan, meta }: StoredPlan) {
  return { link: findingOrigin(meta.finding, plan.payload.bindingId)?.fingerprint, id: plan.planId, bindingId: plan.payload.bindingId, at: plan.payload.createdAt };
}

function changeLocation(change: AppliedChange) {
  return { link: change.planId + ":" + change.state, id: change.changeId, bindingId: change.bindingId, at: change.updatedAt };
}

export class PatchStore {
  private readonly journal: JournalIndex;
  readonly root: string;
  readonly reports: ReportStore;
  readonly billing: BillingStore;
  readonly reviews: FindingReviewStore;
  readonly portfolio: PortfolioCollectionStore;
  private readonly limits: StorageLimits | null;
  /** Cached store size for this instance; adjusted by its own writes and rescanned when old. */
  private usageSnapshot: { bytes: number; files: number; observedAt: number } | null = null;
  /** Depth of the current write lock; quota checks rescan once per acquisition. */
  private writeLockDepth = 0;

  constructor(root: string, limits: StorageLimits | null = null) {
    this.root = root;
    this.limits = limits;
    this.journal = new JournalIndex(root, (path, value) => this.writeJsonUnlocked(path, value, false));
    this.reports = new ReportStore({
      root,
      readJson: (path, kind) => this.readJson(path, kind),
      withWriteLock: (run) => this.withWriteLock(run),
      writeJsonUnlocked: (path, value) => this.writeJsonUnlocked(path, value),
      writeIndexUnlocked: (path, value) => this.writeJsonUnlocked(path, value, false),
      ensureDirectory: (path) => this.ensureDirectory(path),
      invalidateUsage: () => this.invalidateUsage(),
    });
    const auxiliary = {
      root,
      readJson: <T>(path: string) => this.readJson<T>(path),
      withWriteLock: <T>(run: () => T) => this.withWriteLock(run),
      writeJsonUnlocked: (path: string, value: unknown) => this.writeJsonUnlocked(path, value),
    };
    this.billing = new BillingStore(auxiliary);
    this.reviews = new FindingReviewStore(auxiliary);
    this.portfolio = new PortfolioCollectionStore(auxiliary);
  }

  static open(root: string, limits: StorageLimits | null = null): PatchStore {
    const store = new PatchStore(root, limits);
    store.ensureDirectory(root);
    for (const directory of ["bindings", "reports", "index", "plans", "attestations", "backups", "changes", "events", "snapshots", "snapshots/history", "snapshots/current", "snapshots/generations", "locks"]) {
      store.ensureDirectory(join(root, directory));
    }
    return store;
  }

  private isWithinRoot(path: string): boolean {
    return path === this.root || path.startsWith(this.root.endsWith(sep) ? this.root : this.root + sep);
  }

  /**
   * The store belongs to one user, so its directories are 0700 and its files
   * 0600 on POSIX regardless of umask; Windows has no POSIX bits (ACLs apply).
   * An existing directory with wider modes is tightened on the next open.
   */
  private ensureDirectory(path: string): void {
    mkdirSync(path, { recursive: true });
    if (process.platform === "win32") return;
    let current = path;
    while (this.isWithinRoot(current)) {
      try {
        chmodSync(current, 0o700);
      } catch (error) {
        // Filesystems without POSIX modes (a mounted share, a FAT volume) cannot honor 0700; the store still works.
        const code = (error as { code?: string }).code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "ENOENT" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
      }
      if (current === this.root) break;
      current = dirname(current);
    }
  }

  private path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  private writeJson(path: string, value: unknown): void {
    this.writeText(path, JSON.stringify(value, null, 2) + "\n");
  }

  private writeText(path: string, text: string): void {
    this.withWriteLock(() => this.writeTextUnlocked(path, text));
  }

  /**
   * Every mutation holds the store write lock. A usage snapshot can predate
   * another process's write, so the lock entry discards it; the first quota
   * check inside the lock rescans, and later checks reuse the adjusted total.
   */
  private withWriteLock<T>(run: () => T): T {
    this.writeLockDepth += 1;
    if (this.writeLockDepth === 1) this.invalidateUsage();
    try {
      return withStoreWriteLock(this, run);
    } finally {
      this.writeLockDepth -= 1;
    }
  }

  private writeJsonUnlocked(path: string, value: unknown, evictIndexes = true): void {
    this.writeTextUnlocked(path, JSON.stringify(value, null, 2) + "\n", evictIndexes);
  }

  private writeTextUnlocked(path: string, text: string, evictIndexes = true): void {
    const newBytes = Buffer.byteLength(text, "utf8");
    const existed = existsSync(path);
    const previousBytes = existed ? entryBytes(path) : 0;
    this.ensureCapacity(newBytes, evictIndexes);
    this.ensureDirectory(dirname(path));
    const temporary = path + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2);
    try {
      // Rename keeps the mode, so one 0600 temp file settles the record's mode.
      writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
      const handle = openSync(temporary, "r");
      try {
        try {
          fsyncSync(handle);
        } catch (syncError) {
          // Windows rejects fsync on a read-only handle; durability is best effort there.
          const code = (syncError as { code?: string }).code;
          if (code !== "EPERM" && code !== "EINVAL" && code !== "EBADF") throw syncError;
        }
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, path);
      // The rename landed: book the exact delta. A failure above changes nothing.
      this.adjustUsage(newBytes - previousBytes, existed ? 0 : 1);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private readJson<T>(path: string, kind?: DocumentKind): T | null {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // JSON parser messages can contain record contents; report only the file and category.
      throw new StoreCorruptionError(path, "invalid JSON");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new StoreCorruptionError(path, "expected an object");
    }
    if (kind !== undefined && validationErrors(kind, value).length > 0) {
      throw new StoreCorruptionError(path, kind + " schema mismatch");
    }
    return value as T;
  }

  saveBinding(binding: RepositoryBinding): void {
    this.reports.saveBinding(binding);
  }

  readBinding(bindingId: string): RepositoryBinding | null {
    return this.reports.readBinding(bindingId);
  }

  saveReport(report: AnalysisReport): void {
    this.reports.saveReport(report);
  }

  findBindingByRoot(workspaceRoot: string): RepositoryBinding | null {
    return this.reports.findBindingByRoot(workspaceRoot);
  }

  readReport(reportId: string): AnalysisReport | null {
    return this.reports.readReport(reportId);
  }

  latestReport(): AnalysisReport | null {
    return this.reports.latestReport();
  }

  latestReportForBinding(bindingId: string, repairIndex = true): AnalysisReport | null {
    return this.reports.latestReportForBinding(bindingId, repairIndex);
  }

  latestStaticReportForBinding(bindingId: string): AnalysisReport | null {
    return this.reports.latestStaticReportForBinding(bindingId);
  }

  readHistoryEvidence(bindingId: string): HistoryEvidence | null {
    return this.reports.readHistoryEvidence(bindingId);
  }

  historyCandidates(bindingId: string): StoredHistoryCandidate[] {
    return this.reports.historyCandidates(bindingId);
  }

  readRetainedHistoryEvidence(bindingId: string, candidate: StoredHistoryCandidate): HistoryEvidence | null {
    return this.reports.readRetainedHistoryEvidence(bindingId, candidate);
  }

  saveHistory(bindingId: string, history: HistoryBundle): boolean {
    return this.reports.saveHistory(bindingId, history);
  }

  saveHistorySnapshot(binding: RepositoryBinding, history: HistoryBundle, report: AnalysisReport,
    options: { retainHistorical?: boolean } = {}): boolean {
    return this.reports.saveHistorySnapshot(binding, history, report, options);
  }

  readLatestHistory(bindingId: string): HistoryBundle | null {
    return this.reports.readLatestHistory(bindingId);
  }

  saveAttestation(attestation: Attestation): void {
    assertValidDocument("Attestation", attestation);
    this.writeJson(this.path("attestations", requireId(attestation.attestationId, "attestationId") + ".json"), attestation);
  }

  readAttestation(attestationId: string): Attestation | null {
    return this.readJson<Attestation>(this.path("attestations", requireId(attestationId, "attestationId") + ".json"), "Attestation");
  }

  savePlan(plan: PatchPlan, meta: PlanMeta): void {
    assertValidDocument("PatchPlan", plan);
    this.withWriteLock(() => this.publishPlan(plan, meta));
  }

  private publishPlan(plan: PatchPlan, meta?: PlanMeta): void {
    const id = requireId(plan.planId, "planId");
    const origin = meta ? findingOrigin(meta.finding, plan.payload.bindingId) : this.readPlanFinding(id, plan.payload.bindingId);
    this.journal.publish("plans", { id, link: origin?.fingerprint, bindingId: plan.payload.bindingId, at: plan.payload.createdAt }, () => {
      if (meta !== undefined) this.writeJsonUnlocked(this.path("plans", id + ".meta.json"), meta);
      this.writeJsonUnlocked(this.path("plans", id + ".json"), plan);
    }, () => this.listPlans().map(planLocation));
  }

  /** Publish a preview without resetting an approval from a concurrent request. */
  savePlanIfAbsent(plan: PatchPlan, meta: PlanMeta): PatchPlan {
    return this.withWriteLock(() => {
      const existing = this.readPlan(plan.planId);
      if (existing !== null) return existing.plan;
      assertValidDocument("PatchPlan", plan);
      this.publishPlan(plan, meta);
      return plan;
    });
  }

  readPlan(planId: string): StoredPlan | null {
    const plan = this.readJson<PatchPlan>(this.path("plans", requireId(planId, "planId") + ".json"), "PatchPlan");
    if (plan === null) return null;
    const metaPath = this.path("plans", requireId(planId, "planId") + ".meta.json");
    const meta = this.readJson<PlanMeta>(metaPath);
    if (meta !== null && (typeof meta.coverageWriteAllowed !== "boolean" || (meta.reportId !== null && typeof meta.reportId !== "string"))) {
      throw new StoreCorruptionError(metaPath, "PlanMeta schema mismatch");
    }
    return { plan, meta: meta ?? { coverageWriteAllowed: false, reportId: null } };
  }

  /** Read a display-only origin even after the applied plan's preview was pruned. */
  readPlanFinding(planId: string, bindingId: string): FindingOrigin | null {
    try {
      const meta = this.readJson<PlanMeta>(this.path("plans", requireId(planId, "planId") + ".meta.json"));
      return findingOrigin(meta?.finding, bindingId);
    } catch { return null; }
  }

  /**
   * Compare-and-set a plan status. Approval is already serialized per plan, but
   * other store writers use the global write lock. Hold it across the read,
   * revision check and replacement so waiting for it cannot stale the check.
   */
  updatePlanStatus(planId: string, status: PlanStatus, expectedRevision?: number): void {
    this.withWriteLock(() => {
      const stored = this.readPlan(planId);
      if (stored === null) throw new Error("STORE_PLAN_NOT_FOUND: " + planId);
      if (expectedRevision !== undefined && stored.plan.status.revision !== expectedRevision) {
        throw new Error("PLAN_STATUS_CONFLICT: expected revision " + expectedRevision + ", found " + stored.plan.status.revision);
      }
      const plan = { ...stored.plan, status };
      assertValidDocument("PatchPlan", plan);
      // The lock is already held; do not reacquire it or rewrite metadata.
      this.publishPlan(plan);
    });
  }

  // Display only. Mutation paths always read the original records.
  lifecycleIndex(bindingId: string) {
    const plans = this.journal.links("plans", bindingId);
    const changes = this.journal.links("changes", bindingId);
    if (!changes || (!plans && readdirSync(this.path("plans")).length)) return null;
    const rows = new Map<string, { planIds: string[]; changes: {changeId:string;state:string;measuredAt:null}[] }>();
    const origin = new Map((plans ?? []).map(p => [p.id, p.link]));
    for (const plan of plans ?? []) {
      if (!plan.link) continue;
      const row = rows.get(plan.link) ?? {planIds: [], changes: []};
      row.planIds.push(plan.id);
      rows.set(plan.link, row);
    }
    for (const change of changes.sort((a,b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))) {
      const [id,state] = change.link?.split(":") ?? [];
      if (!id || !state || !ID_PATTERN.test(id)) return null;
      const fingerprint = origin.has(id) ? origin.get(id) : plans ? this.readPlanFinding(id,bindingId)?.fingerprint : undefined;
      if (!fingerprint) continue;
      const row = rows.get(fingerprint) ?? {planIds: [], changes: []};
      row.changes.push({ changeId: change.id, state, measuredAt: null });
      rows.set(fingerprint,row);
    }
    return rows;
  }

  planPage(bindingId: string, after?: string) {
    return this.journal.page("plans", bindingId, after, planLocation, id => this.readPlan(id));
  }

  changePage(bindingId: string, after?: string) {
    return this.journal.page("changes", bindingId, after, changeLocation, id => this.readChange(id));
  }

  plansForBinding(bindingId: string): StoredPlan[] {
    return this.journal.list("plans", bindingId, () => this.listPlans(), planLocation, id => this.readPlan(id));
  }

  listPlans(): StoredPlan[] {
    const directory = this.path("plans");
    const plans: StoredPlan[] = [];
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(".json") || file.endsWith(".meta.json") || file.endsWith(".nonce.json")) continue;
      const stored = this.readPlan(file.slice(0, -".json".length));
      if (stored !== null) plans.push(stored);
    }
    return plans;
  }

  saveNonce(planId: string, nonce: ApprovalNonce): void {
    this.writeJson(this.path("plans", requireId(planId, "planId") + ".nonce.json"), nonce);
  }

  readNonce(planId: string): ApprovalNonce | null {
    const path = this.path("plans", requireId(planId, "planId") + ".nonce.json");
    const nonce = this.readJson<ApprovalNonce>(path);
    if (nonce !== null && (
      typeof nonce.nonceId !== "string" || !ID_PATTERN.test(nonce.nonceId)
      || typeof nonce.planDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(nonce.planDigest)
      || typeof nonce.createdAt !== "string" || !Number.isFinite(Date.parse(nonce.createdAt))
      || typeof nonce.subjectId !== "string" || nonce.subjectId.trim() === ""
      || (nonce.channel !== "human-cli" && nonce.channel !== "human-ui")
    )) {
      throw new StoreCorruptionError(path, "ApprovalNonce schema mismatch");
    }
    return nonce;
  }

  consumeNonce(planId: string, nonceId: string): boolean {
    const nonce = this.readNonce(planId);
    if (nonce === null || nonce.nonceId !== nonceId) return false;
    rmSync(this.path("plans", requireId(planId, "planId") + ".nonce.json"), { force: true });
    this.invalidateUsage();
    return true;
  }

  writeBackup(changeId: string, beforeText: string, afterText: string, workflowPath: string, now: Date): BackupManifest {
    // One lock covers the reservation and all three files, so a concurrent
    // writer cannot pass the quota check with the same free bytes.
    return this.withWriteLock(() => {
      // Reserve before, after, manifest, and target temp space in one check so a
      // quota failure cannot leave a partially written backup behind.
      this.ensureCapacity(
        Buffer.byteLength(beforeText, "utf8") + Buffer.byteLength(afterText, "utf8") + 2048,
      );
      const directory = this.path("backups", requireId(changeId, "changeId"));
      const existed = existsSync(directory);
      try {
        this.ensureDirectory(directory);
        this.writeTextUnlocked(join(directory, "before.yml"), beforeText);
        this.writeTextUnlocked(join(directory, "after.yml"), afterText);
        const manifest: BackupManifest = {
          changeId,
          workflowPath,
          beforeHash: sha256Text(beforeText),
          afterHash: sha256Text(afterText),
          beforeBytes: Buffer.byteLength(beforeText, "utf8"),
          afterBytes: Buffer.byteLength(afterText, "utf8"),
          createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
        };
        this.writeJsonUnlocked(join(directory, "manifest.json"), manifest);
        return manifest;
      } catch (error) {
        // Only remove a directory this call created: a pre-existing backup may be
        // the only copy of the user's bytes.
        if (!existed) {
          rmSync(directory, { recursive: true, force: true });
          this.invalidateUsage();
        }
        throw error;
      }
    });
  }

  /** Removes a backup that no journal record can reference. */
  removeBackup(changeId: string): void {
    rmSync(this.path("backups", requireId(changeId, "changeId")), { recursive: true, force: true });
    this.invalidateUsage();
  }

  readBackup(changeId: string): StoredBackup | null {
    const directory = this.path("backups", requireId(changeId, "changeId"));
    const manifest = this.readJson<BackupManifest>(join(directory, "manifest.json"));
    if (manifest === null) return null;
    const beforePath = join(directory, "before.yml");
    const afterPath = join(directory, "after.yml");
    if (!existsSync(beforePath) || !existsSync(afterPath)) return null;
    return { manifest, beforeText: readFileSync(beforePath, "utf8"), afterText: readFileSync(afterPath, "utf8") };
  }

  saveChange(change: AppliedChange): void {
    assertValidDocument("AppliedChange", change);
    this.withWriteLock(() => this.journal.publish("changes", changeLocation(change), () => {
      this.writeJsonUnlocked(this.path("changes", requireId(change.changeId, "changeId") + ".json"), change);
    }, () => this.listChanges().map(changeLocation)));
  }

  readChange(changeId: string): AppliedChange | null {
    return this.readJson<AppliedChange>(this.path("changes", requireId(changeId, "changeId") + ".json"), "AppliedChange");
  }

  /** Latest measurement per change; ordinary cache retention/cap and store quota apply. */
  saveMeasurement(effect: ChangeEffect, now: Date): void {
    const change = this.readChange(effect.changeId);
    const saved = { measuredAt: now.toISOString(), bindingId: change?.bindingId, effect };
    if (change === null || savedMeasurementOf(change, saved) === null) throw new Error("INVALID_MEASUREMENT");
    this.writeJson(this.path("cache", "effect-" + requireId(change.changeId, "changeId") + ".json"), saved);
  }

  readMeasurement(changeId: string, knownChange?: AppliedChange): SavedMeasurement | null {
    const change = knownChange?.changeId === changeId ? knownChange : this.readChange(changeId);
    if (change === null) return null;
    try { return savedMeasurementOf(change, this.readJson<unknown>(this.path("cache", "effect-" + requireId(changeId, "changeId") + ".json"))); }
    catch { return null; } // A missing/corrupt measurement never blocks approval or recovery.
  }

  /** Separate from committed snapshots. Only the sync collector can consume this cache. */
  syncCheckpoint(workspaceRoot: string, repository: string, cacheDays: number): CheckpointStore {
    const scope = digestOf({ workspaceRoot, repository: repository.toLowerCase() }).slice("sha256:".length);
    const directory = this.path("cache");
    const path = join(directory, "sync-" + scope + ".json");
    const cap = this.limits?.cacheMaxBytes ?? 0;
    const limit = cap > 0 ? Math.min(CHECKPOINT_MAX_BYTES, cap) : CHECKPOINT_MAX_BYTES;
    const read = (repositoryId: string, now: Date): CheckpointItem[] => {
      try {
        if (!lstatSync(directory).isDirectory()) return [];
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.size > limit) return [];
        return readCheckpoint(this.readJson<unknown>(path), repositoryId, ageCutoff(now, cacheDays));
      } catch { return []; }
    };
    return { read, merge: (repositoryId, now, items) => {
      if (items.length === 0) return;
      this.withWriteLock(() => {
        if (existsSync(directory) && !lstatSync(directory).isDirectory()) throw new Error("SYNC_CACHE_UNAVAILABLE");
        const merged = new Map(read(repositoryId, now).map((item) => [item.key, item]));
        for (const item of items) {
          const existing = merged.get(item.key);
          if (existing === undefined || existing.at <= item.at) merged.set(item.key, item);
        }
        const text = checkpointText(repositoryId, [...merged.values()], limit);
        if (Buffer.byteLength(text, "utf8") <= limit) this.writeTextUnlocked(path, text);
      });
    } };
  }

  changesForBinding(bindingId: string): AppliedChange[] {
    return this.journal.list("changes", bindingId, () => this.listChanges(), changeLocation, id => this.readChange(id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.changeId.localeCompare(a.changeId));
  }

  listChanges(): AppliedChange[] {
    const directory = this.path("changes");
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => this.readJson<AppliedChange>(join(directory, name), "AppliedChange"))
      .filter((change): change is AppliedChange => change !== null)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  appendEvent(event: Record<string, unknown>, now: Date): void {
    // Reserve and append under the same lock; otherwise two processes can pass
    // the quota check and both append past the limit.
    this.withWriteLock(() => {
      const line = JSON.stringify({ at: now.toISOString().replace(/\.\d{3}Z$/, "Z"), ...event }) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf8");
      this.ensureCapacity(lineBytes);
      const path = this.path("events", "events.jsonl");
      const existed = existsSync(path);
      this.ensureDirectory(dirname(path));
      writeFileSync(path, line, { encoding: "utf8", flag: "a", mode: 0o600 });
      this.adjustUsage(lineBytes, existed ? 0 : 1);
      if (process.platform !== "win32") {
        // The log is appended to, so an older 0644 file is repaired in place.
        try {
          chmodSync(path, 0o600);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code !== "EPERM" && code !== "EACCES" && code !== "ENOENT" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
        }
      }
    });
  }

  /** Auxiliary summaries must not replace an authoritative success or refusal. */
  appendSummaryEvent(event: Record<string, unknown>, now: Date): readonly string[] {
    try {
      this.appendEvent(event, now);
      return [];
    } catch {
      return ["EVENT_LOG_UNAVAILABLE"];
    }
  }

  changeIdFor(planId: string, now: Date): string {
    const digest = digestOf({ planId, at: now.toISOString() }).slice("sha256:".length, "sha256:".length + 16);
    return "c_" + digest;
  }

  prune(now: Date, limits: PruneLimits): PruneResult {
    const reportCutoff = ageCutoff(now, limits.reportDays);
    const planCutoff = ageCutoff(now, limits.planDays);
    const cacheCutoff = ageCutoff(now, limits.cacheDays);
    const { removedReports, bytesFreed: reportBytesFreed } = this.reports.pruneReports(reportCutoff);
    let removedPlans = 0;
    let removedCacheEntries = 0;
    let bytesFreed = reportBytesFreed;

    let journaledPlans: ReadonlySet<string> | null | undefined;
    for (const stored of this.listPlans()) {
      const createdAt = Date.parse(stored.plan.payload.createdAt);
      if (!Number.isFinite(createdAt) || createdAt >= planCutoff) continue;
      const planId = stored.plan.planId;
      // An approval holds this claim from its first read through the status
      // write. Skip rather than delete a plan out from under it; the next prune
      // removes it once the approval has finished.
      let lock;
      try {
        lock = acquireStoreLock(this, "approve-" + planId, 0);
      } catch {
        continue;
      }
      try {
        const current = this.readPlan(planId);
        if (current === null) continue;
        const hasOrigin = findingOrigin(current.meta.finding, current.plan.payload.bindingId) !== null;
        if (hasOrigin && journaledPlans === undefined) {
          try { journaledPlans = new Set(this.listChanges().map((change) => change.planId)); }
          catch (error) {
            if (!(error instanceof StoreCorruptionError)) throw error;
            journaledPlans = null;
          }
        }
        // An approved plan can already have an in-flight apply that has yet to journal.
        const keepOrigin = hasOrigin && (current.plan.status.state === "approved" || journaledPlans?.has(planId) !== false);
        for (const suffix of [".json", ".meta.json", ".nonce.json"]) {
          if (keepOrigin && suffix === ".meta.json") continue;
          const full = this.path("plans", requireId(planId, "planId") + suffix);
          bytesFreed += entryBytes(full);
          rmSync(full, { force: true });
        }
      } finally {
        lock.release();
      }
      removedPlans += 1;
    }

    const cacheRoot = this.path("cache");
    const cacheCap = limits.cacheMaxBytes ?? 0;
    // A redirected cache root must never turn cleanup into external deletion.
    if (existsSync(cacheRoot) && lstatSync(cacheRoot).isDirectory()) {
      const entries: { full: string; size: number; modified: number }[] = [];
      for (const entry of readdirSync(cacheRoot)) {
        const full = join(cacheRoot, entry);
        let info;
        try {
          info = lstatSync(full);
        } catch {
          continue;
        }
        // Match usage(): links are not owned cache bytes or cleanup targets.
        if (info.isSymbolicLink()) continue;
        const expired = info.mtimeMs < cacheCutoff;
        // Without a capacity cap, retained trees do not need to be measured.
        if (!expired && cacheCap <= 0) continue;
        const size = info.isDirectory() ? deepBytes(full) : info.size;
        if (expired) {
          rmSync(full, { recursive: true, force: true });
          bytesFreed += size;
          removedCacheEntries += 1;
        } else {
          entries.push({ full, size, modified: info.mtimeMs });
        }
      }
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      entries.sort((a, b) => a.modified - b.modified);
      for (const entry of entries) {
        if (total <= cacheCap) break;
        bytesFreed += entry.size;
        total -= entry.size;
        rmSync(entry.full, { recursive: true, force: true });
        removedCacheEntries += 1;
      }
    }

    this.invalidateUsage();
    return { removedReports, removedPlans, removedCacheEntries, bytesFreed };
  }

  /**
   * Backups whose revert outcome is already settled: applied changes that are
   * still live and changes that were already reverted. Recovery-relevant states
   * are never listed, because their backup is the only way back.
   */
  appliedBackupCandidates(): AppliedBackupCandidate[] {
    return this.withMaintenance(() => this.appliedBackupCandidatesUnlocked());
  }

  private appliedBackupCandidatesUnlocked(): AppliedBackupCandidate[] {
    const settled = new Set<AppliedChange["state"]>(["APPLIED", "REVERTED"]);
    const candidates: AppliedBackupCandidate[] = [];
    for (const change of this.listChanges()) {
      if (!settled.has(change.state)) continue;
      const directory = this.path("backups", change.changeId);
      if (!existsSync(directory)) continue;
      const backupHash = backupManifestHash(directory);
      // A backup without a readable manifest cannot be verified or safely
      // deleted on confirmation; leave it for the recovery path.
      if (backupHash === null) continue;
      candidates.push({
        changeId: change.changeId,
        planId: change.planId,
        workflowPath: change.workflowPath,
        state: change.state,
        appliedAt: change.updatedAt,
        bytes: deepBytes(directory),
        backupPath: directory,
        backupHash,
      });
    }
    return candidates.sort((a, b) => (a.appliedAt < b.appliedAt ? -1 : 1));
  }

  /**
   * Delete applied backups only for the exact ids a human confirmed. There is
   * no age-based path here: the token binds the listing to the deletion, and a
   * stale token refuses instead of deleting a backup that appeared later.
   *
   * The listing, revalidation, and deletion all run under one maintenance lock,
   * so a revert cannot read a backup that prune deletes between its read and
   * the restore.
   */
  pruneAppliedBackups(changeIds: readonly string[], confirmToken: string): AppliedBackupCleanupResult {
    return this.withMaintenance(() => {
      const candidates = this.appliedBackupCandidatesUnlocked();
      const byId = new Map(candidates.map((candidate) => [candidate.changeId, candidate]));
      const selected: AppliedBackupCandidate[] = [];
      for (const changeId of changeIds) {
        const candidate = byId.get(changeId);
        if (candidate === undefined) throw new Error("STORAGE_BACKUP_NOT_SETTLED: " + changeId);
        selected.push(candidate);
      }
      if (confirmToken !== appliedBackupConfirmToken(selected)) {
        throw new Error("STORAGE_BACKUP_TOKEN_MISMATCH");
      }
      let removedBackups = 0;
      let bytesFreed = 0;
      for (const candidate of selected) {
        rmSync(this.path("backups", requireId(candidate.changeId, "changeId")), { recursive: true, force: true });
        removedBackups += 1;
        bytesFreed += candidate.bytes;
      }
      this.invalidateUsage();
      return { removedBackups, bytesFreed };
    });
  }

  private withMaintenance<T>(run: () => T): T {
    const lock = acquireStoreLock(this, "maintenance", STORE_WRITE_LOCK_WAIT_MS);
    try {
      return run();
    } finally {
      lock.release();
    }
  }

  /** Current usage together with the configured quota verdict. */
  storageStatus(): StorageStatus {
    const { bytes, files } = this.usage();
    const limit = this.limits?.storeMaxBytes ?? 0;
    const percent = limit > 0 ? Math.min(100, Math.floor((bytes / limit) * 100)) : 0;
    const warning = this.limits !== null && limit > 0 && percent >= this.limits.warningPercent;
    return { bytes, files, limit, percent, warning, blocked: limit > 0 && bytes >= limit };
  }

  /**
   * Refuse a write before it starts when it would cross the store quota.
   * Admission never trusts the display cache: outside a write lock it scans,
   * and inside one the entry scan plus this instance's landed writes are exact
   * because every cooperating process serializes on the same lock.
   */
  ensureCapacity(additionalBytes: number, evictIndexes = true): void {
    const limit = this.limits?.storeMaxBytes ?? 0;
    if (limit <= 0 || !Number.isFinite(additionalBytes) || additionalBytes <= 0) return;
    let { bytes } = this.writeLockDepth > 0 ? this.usage() : this.usageFresh();
    if (bytes + additionalBytes <= limit) return;
    if (evictIndexes && this.writeLockDepth > 0 && this.reports.discardIndexes() > 0) {
      ({ bytes } = this.usageFresh());
    }
    if (bytes + additionalBytes > limit) throw new StoreQuotaError(bytes, limit, additionalBytes);
  }

  private usageFresh(): { bytes: number; files: number } {
    const scanned = this.scanUsage();
    this.usageSnapshot = { bytes: scanned.bytes, files: scanned.files, observedAt: Date.now() };
    return scanned;
  }

  /**
   * Store size for quota decisions. A full scan is O(files), so this instance
   * keeps a snapshot adjusted by its own successful writes and deletes, and
   * rescans when it has none or the snapshot is older than one second. The
   * snapshot therefore cannot see another process's changes for up to
   * USAGE_SNAPSHOT_TTL_MS; ensureCapacity re-reads at that bound.
   * Files in the top-level locks directory are transient claim/log state and
   * are excluded, because a scan can run while this or another process holds
   * the write claim (otherwise the token would be counted and never removed).
   */
  usage(): { bytes: number; files: number } {
    const snapshot = this.usageSnapshot;
    if (snapshot !== null && Date.now() - snapshot.observedAt <= USAGE_SNAPSHOT_TTL_MS) {
      return { bytes: snapshot.bytes, files: snapshot.files };
    }
    const scanned = this.scanUsage();
    this.usageSnapshot = { bytes: scanned.bytes, files: scanned.files, observedAt: Date.now() };
    return scanned;
  }

  private scanUsage(): { bytes: number; files: number } {
    let bytes = 0;
    let files = 0;
    const visit = (directory: string, topLevel: boolean): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (topLevel && entry.isDirectory() && entry.name === "locks") continue;
        const full = join(directory, entry.name);
        if (entry.isDirectory()) visit(full, false);
        else if (entry.isFile()) {
          bytes += statSync(full).size;
          files += 1;
        }
      }
    };
    visit(this.root, true);
    return { bytes, files };
  }

  /** Book a write or delete that already landed; failure paths must not call this. */
  private adjustUsage(bytesDelta: number, filesDelta: number): void {
    const snapshot = this.usageSnapshot;
    if (snapshot === null) return;
    snapshot.bytes = Math.max(0, snapshot.bytes + bytesDelta);
    snapshot.files = Math.max(0, snapshot.files + filesDelta);
  }

  private invalidateUsage(): void {
    this.usageSnapshot = null;
  }
}
