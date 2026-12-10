import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { reportMode } from "../analysis/report.ts";
import type { AnalysisReport, RepositoryBinding } from "../contracts/schema.ts";
import { assertValidDocument, type DocumentKind } from "../contracts/validate.ts";
import type { HistoryBundle } from "../history/model.ts";
import { historyFromRecord, historyRecord, type HistoryRecord } from "../history/storage.ts";
import { historyWindowOf, sameHistoryWindow, type HistoryWindow } from "../history/window.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { deepBytes, entryBytes, ID_PATTERN, requireId, StoreCorruptionError } from "../support/store-files.ts";
import { ReportIndex } from "./index-cache.ts";

interface ReportPointer {
  readonly reportId: string;
  readonly generatedAt: string;
  readonly bindingId: string;
}

/** Committed generation of one binding, history window, and report. */
interface SnapshotPointer {
  readonly generationId: string;
  readonly bindingId: string;
  readonly requestedTo: string;
  readonly reportId: string;
  readonly generatedAt: string;
}

export interface HistoryEvidence {
  readonly binding: RepositoryBinding;
  readonly history: HistoryBundle;
  readonly report: AnalysisReport;
}

export interface StoredHistoryCandidate {
  readonly generationId: string | null;
  readonly current: boolean;
  readonly reportId: string;
  readonly generatedAt: string;
  readonly window: HistoryWindow;
  readonly historyComplete: boolean;
}

type HistoryDescriptor = Omit<StoredHistoryCandidate, "current" | "generationId">;

interface IndexedHistory {
  readonly generationId: string;
  readonly revision: string;
  readonly descriptor: HistoryDescriptor;
}

interface IndexedRoot {
  readonly rootKey: string;
  readonly bindingId: string;
  readonly source: "binding" | "current";
}

const ROOT_INDEX = "report-roots";

function rootKey(root: string): string {
  return digestOf(process.platform === "win32" ? root.toLowerCase() : root);
}

function newestBinding(left: RepositoryBinding | null, right: RepositoryBinding | null): RepositoryBinding | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right.createdAt) > Date.parse(left.createdAt) ? right : left;
}

function newestReport(left: AnalysisReport | null, right: AnalysisReport | null): AnalysisReport | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right.generatedAt) > Date.parse(left.generatedAt) ? right : left;
}

interface ReportStoreIO {
  readonly root: string;
  readJson<T>(path: string, kind?: DocumentKind): T | null;
  withWriteLock<T>(run: () => T): T;
  writeJsonUnlocked(path: string, value: unknown): void;
  writeIndexUnlocked(path: string, value: unknown): void;
  ensureDirectory(path: string): void;
  invalidateUsage(): void;
}

/** Report records, repository bindings, and legacy and generation history. */
export class ReportStore {
  private readonly index: ReportIndex;
  private readonly io: ReportStoreIO;

  constructor(io: ReportStoreIO) {
    this.io = io;
    this.index = new ReportIndex(io.root, (path, value) => io.writeIndexUnlocked(path, value));
  }

  private path(...parts: string[]): string {
    return join(this.io.root, ...parts);
  }

  private writeJson(path: string, value: unknown): void {
    this.io.withWriteLock(() => this.io.writeJsonUnlocked(path, value));
  }

  saveBinding(binding: RepositoryBinding): void {
    assertValidDocument("RepositoryBinding", binding);
    const id = requireId(binding.bindingId, "bindingId");
    this.io.withWriteLock(() => {
      const previous = this.index.read<IndexedRoot>(ROOT_INDEX, this.rootIndexSources());
      this.io.writeJsonUnlocked(this.path("bindings", id + ".json"), binding);
      this.saveRootIndex(previous, binding, "binding");
    });
  }

  readBinding(bindingId: string): RepositoryBinding | null {
    const id = requireId(bindingId, "bindingId");
    const legacy = this.io.readJson<RepositoryBinding>(this.path("bindings", id + ".json"), "RepositoryBinding");
    const snapshot = this.readCurrentSnapshot(id);
    return snapshot === null ? legacy : newestBinding(legacy, snapshot.binding);
  }

  saveReport(report: AnalysisReport): void {
    assertValidDocument("AnalysisReport", report);
    this.writeJson(this.path("reports", requireId(report.reportId, "reportId") + ".json"), report);
    this.saveReportPointers(report);
  }

  /** Find the most recently recorded binding for a root, including after a remote change. */
  findBindingByRoot(workspaceRoot: string): RepositoryBinding | null {
    const directory = this.path("bindings");
    const wanted = process.platform === "win32" ? workspaceRoot.toLowerCase() : workspaceRoot;
    const matchesRoot = (binding: RepositoryBinding) =>
      (process.platform === "win32" ? binding.workspaceRoot.toLowerCase() : binding.workspaceRoot) === wanted;
    let latest: RepositoryBinding | null = null;
    let latestAt = Number.NEGATIVE_INFINITY;
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(".json")) continue;
      const binding = this.io.readJson<RepositoryBinding>(join(directory, file), "RepositoryBinding");
      if (binding === null) continue;
      const at = Date.parse(binding.createdAt);
      if (matchesRoot(binding) && at > latestAt) {
        latest = binding;
        latestAt = at;
      }
    }
    for (const snapshot of this.currentSnapshots(matchesRoot)) {
      const binding = snapshot.binding;
      const merged = newestBinding(latest, binding);
      if (merged !== latest) {
        latest = merged;
        latestAt = Date.parse(binding.createdAt);
      }
    }
    return latest;
  }

  /** Resolve the workspace for display without loading a snapshot's evidence. */
  findReportBindingByRoot(workspaceRoot: string): RepositoryBinding | null {
    const key = rootKey(workspaceRoot);
    const sources = this.rootIndexSources();
    const cached = this.index.read<IndexedRoot>(ROOT_INDEX, sources);
    const resolve = (entries: readonly IndexedRoot[]): RepositoryBinding | null => {
      let standalone: RepositoryBinding | null = null;
      let current: RepositoryBinding | null = null;
      for (const { rootKey: indexedKey, bindingId, source } of entries) {
        if (indexedKey !== key) continue;
        const binding = source === "binding"
          ? this.io.readJson<RepositoryBinding>(this.path("bindings", bindingId + ".json"), "RepositoryBinding")
          : this.readCurrentBinding(bindingId);
        if (binding?.bindingId === bindingId && rootKey(binding.workspaceRoot) === key) {
          if (source === "binding") standalone = newestBinding(standalone, binding);
          else current = newestBinding(current, binding);
        }
      }
      return newestBinding(standalone, current);
    };
    return (cached === null ? null : resolve(cached))
      ?? resolve(this.index.rebuild(ROOT_INDEX, sources, () => this.scanRoots()));
  }

  private rootIndexSources(): string[] {
    return [this.path("bindings"), this.path("snapshots", "current")];
  }

  private scanRoots(): IndexedRoot[] {
    const directory = this.path("bindings");
    const entries: IndexedRoot[] = [];
    const add = (binding: RepositoryBinding | null, id: string, source: IndexedRoot["source"]) => {
      if (binding?.bindingId === id) entries.push({ rootKey: rootKey(binding.workspaceRoot), bindingId: id, source });
    };
    if (existsSync(directory)) for (const file of readdirSync(directory)) {
      if (!file.endsWith(".json") || !ID_PATTERN.test(file.slice(0, -5))) continue;
      add(this.io.readJson<RepositoryBinding>(join(directory, file), "RepositoryBinding"), file.slice(0, -5), "binding");
    }
    for (const id of this.snapshotBindingIds()) add(this.readCurrentBinding(id), id, "current");
    return entries;
  }

  private saveRootIndex(previous: readonly IndexedRoot[] | null, binding: RepositoryBinding, source: IndexedRoot["source"]): void {
    try {
      const entries = previous === null ? this.scanRoots() : [
        ...previous.filter((row) => row.bindingId !== binding.bindingId || row.source !== source),
        { rootKey: rootKey(binding.workspaceRoot), bindingId: binding.bindingId, source },
      ];
      this.index.save(ROOT_INDEX, this.rootIndexSources(), entries);
    } catch {
      // A catalog can be rebuilt when an unrelated binding becomes readable.
    }
  }

  readReport(reportId: string): AnalysisReport | null {
    const id = requireId(reportId, "reportId");
    const direct = this.io.readJson<AnalysisReport>(this.path("reports", id + ".json"), "AnalysisReport");
    if (direct !== null) return direct;
    // A generation keeps its report after it stops being current, so a stored
    // report id stays addressable until prune removes that generation.
    return this.generationReport(id);
  }

  latestReport(): AnalysisReport | null {
    const snapshotLatest = this.latestSnapshotReport(null);
    const pointer = this.readReportPointer(this.latestReportPointer());
    const pointerReport = pointer === null ? null : this.readReportPointerReport(pointer, null);
    if (pointerReport !== null) {
      // Compare the validated standalone pointer with the current generation
      // without rescanning every stored report.
      return newestReport(snapshotLatest, pointerReport);
    }
    const scanned = this.scanLatestReport(null);
    const latest = newestReport(snapshotLatest, scanned);
    if (latest === null || latest === snapshotLatest) return latest;
    this.saveReportPointers(latest, this.latestReportPointer());
    return latest;
  }

  /** Latest report produced for one binding, never another repository's report. */
  latestReportForBinding(bindingId: string, repairIndex = true): AnalysisReport | null {
    return newestReport(this.latestSnapshotReport(bindingId), this.latestStandaloneReportForBinding(bindingId, repairIndex));
  }

  private latestStandaloneReportForBinding(bindingId: string, repairIndex: boolean): AnalysisReport | null {
    let pointerReport: AnalysisReport | null = null;
    // A binding id is a file name here, so only pattern-safe ids get a pointer;
    // other schema-valid ids still work through the scan below.
    if (ID_PATTERN.test(bindingId)) {
      const pointer = this.readReportPointer(this.latestReportPointerFor(bindingId));
      if (pointer !== null && pointer.bindingId === bindingId) {
        pointerReport = this.readReportPointerReport(pointer, bindingId);
      }
    }
    if (pointerReport !== null) return pointerReport;
    const latest = this.scanLatestReport(bindingId);
    if (latest !== null && repairIndex) this.saveReportPointers(latest, ID_PATTERN.test(bindingId) ? this.latestReportPointerFor(bindingId) : undefined);
    return latest;
  }

  latestStaticReportForBinding(bindingId: string): AnalysisReport | null {
    const latest = this.latestStandaloneReportForBinding(bindingId, false);
    return latest === null || reportMode(latest) === "static" ? latest
      : this.scanLatestReport(bindingId, (report) => reportMode(report) === "static");
  }

  /** Read the report and history together. A standalone scan cannot replace either half. */
  readHistoryEvidence(bindingId: string): HistoryEvidence | null {
    const id = requireId(bindingId, "bindingId");
    const snapshot = this.readCurrentSnapshot(id);
    return snapshot ?? this.readLegacyHistoryEvidence(id);
  }

  /** The display path loads the current report and still supports legacy pairs. */
  currentHistoryReportForBinding(bindingId: string): AnalysisReport | null {
    const id = requireId(bindingId, "bindingId");
    return this.readCurrentReport(id) ?? this.readLegacyHistoryEvidence(id)?.report ?? null;
  }

  private readLegacyHistoryEvidence(id: string): HistoryEvidence | null {
    // Prior releases could write the two files separately. Only pair a report
    // with the legacy history when the repository, window and run set agree.
    const legacyPath = this.path("snapshots", "history", id + ".json");
    if (!existsSync(legacyPath)) return null;
    const binding = this.io.readJson<RepositoryBinding>(this.path("bindings", id + ".json"), "RepositoryBinding");
    const history = this.readHistory(legacyPath);
    if (binding === null || binding.bindingId !== id || history === null
      || binding.repositoryFullName.toLowerCase() !== history.repositoryFullName.toLowerCase()) return null;
    const source = "history:" + history.repositoryFullName + "@" + history.requestedFrom + ".." + history.requestedTo;
    const runHash = digestOf({ history: history.runs.map((run) => run.runId).sort() });
    const report = this.scanLatestReport(id, (candidate) => candidate.normalizedInputs.sourceRefs.includes(source)
      && candidate.inputHashes.includes(runHash) && candidate.coverage.requestedFrom === history.requestedFrom
      && candidate.coverage.requestedTo === history.requestedTo);
    return report === null ? null : { binding, history, report };
  }

  /** List retained report windows without loading every history payload. */
  historyCandidates(bindingId: string): StoredHistoryCandidate[] {
    const id = requireId(bindingId, "bindingId");
    const parent = this.path("snapshots", "generations", id);
    const current = this.readSnapshotPointer(id)?.generationId;
    const name = this.historyIndexName(id);
    const entries = this.index.read<IndexedHistory>(name, [parent])
      ?? this.index.rebuild(name, [parent], () => this.scanHistoryIndex(id, parent));
    const candidates: StoredHistoryCandidate[] = [];
    for (const row of entries) {
      // In-place damage to one report cannot leave its window eligible for the
      // portfolio. Unchanged records only require a metadata check here.
      const path = join(parent, row.generationId, "report.json");
      const revision = this.reportRevision(path);
      if (revision === null) continue;
      const item = revision === row.revision ? row : this.indexHistoryReport(id, row.generationId, path, revision);
      if (item === null) continue;
      candidates.push({ ...item.descriptor, window: { ...item.descriptor.window }, generationId: item.generationId,
        current: item.generationId === current });
    }
    try {
      const legacy = this.readLegacyHistoryEvidence(id)?.report;
      if (legacy !== undefined && reportMode(legacy) === "history") {
        candidates.push({ ...this.historyDescriptor(legacy), generationId: null, current: false });
      }
    } catch (error) {
      if (!(error instanceof StoreCorruptionError)) throw error;
    }
    return candidates.sort((a, b) => Date.parse(b.window.to) - Date.parse(a.window.to)
      || Date.parse(b.generatedAt) - Date.parse(a.generatedAt) || Number(b.current) - Number(a.current)
      || b.reportId.localeCompare(a.reportId));
  }

  private historyIndexName(bindingId: string): string {
    return "report-windows-" + bindingId;
  }

  private historyDescriptor(report: AnalysisReport): HistoryDescriptor {
    return { reportId: report.reportId, generatedAt: report.generatedAt,
      window: historyWindowOf(report.coverage), historyComplete: report.coverage.history.status === "complete" };
  }

  private reportRevision(path: string): string | null {
    try {
      const stat = lstatSync(path, { bigint: true });
      return stat.isFile() ? [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join("/") : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private indexHistoryReport(bindingId: string, generationId: string, path: string, revision: string,
    knownReport?: AnalysisReport): IndexedHistory | null {
    try {
      const report = knownReport ?? this.io.readJson<AnalysisReport>(path, "AnalysisReport");
      return report?.bindingId === bindingId && reportMode(report) === "history"
        ? { descriptor: this.historyDescriptor(report), generationId, revision } : null;
    } catch (error) {
      if (error instanceof StoreCorruptionError) return null;
      throw error;
    }
  }

  private scanHistoryIndex(bindingId: string, directory: string): IndexedHistory[] {
    const entries: IndexedHistory[] = [];
    if (!existsSync(directory)) return entries;
    for (const generation of readdirSync(directory, { withFileTypes: true })) {
      if (!generation.isDirectory() || !ID_PATTERN.test(generation.name)) continue;
      const path = join(directory, generation.name, "report.json");
      const revision = this.reportRevision(path);
      const entry = revision === null ? null : this.indexHistoryReport(bindingId, generation.name, path, revision);
      if (entry !== null) entries.push(entry);
    }
    return entries;
  }

  /** Look up one known generation after an interrupted portfolio publication. */
  historyGeneration(bindingId: string, generationId: string): StoredHistoryCandidate | null {
    const path = join(this.snapshotDirectory(bindingId, generationId), "report.json");
    const report = this.io.readJson<AnalysisReport>(path, "AnalysisReport");
    if (report === null || report.bindingId !== bindingId || reportMode(report) !== "history") return null;
    return { ...this.historyDescriptor(report), generationId, current: false };
  }

  /** Resolve the exact generation used by a portfolio, independently of the current pointer. */
  readRetainedHistoryEvidence(bindingId: string, candidate: StoredHistoryCandidate): HistoryEvidence | null {
    const id = requireId(bindingId, "bindingId");
    if (candidate.generationId === null) {
      const legacy = this.readLegacyHistoryEvidence(id);
      return legacy?.report.reportId === candidate.reportId && sameHistoryWindow(historyWindowOf(legacy.history), candidate.window) ? legacy : null;
    }
    const directory = this.snapshotDirectory(id, candidate.generationId);
    const report = this.io.readJson<AnalysisReport>(join(directory, "report.json"), "AnalysisReport");
    if (report === null || report.bindingId !== id || report.reportId !== candidate.reportId
      || !sameHistoryWindow(historyWindowOf(report.coverage), candidate.window)) return null;
    const binding = this.io.readJson<RepositoryBinding>(join(directory, "binding.json"), "RepositoryBinding");
    const history = this.readHistory(join(directory, "history.json"));
    if (binding === null || binding.bindingId !== id || history === null
      || history.repositoryFullName.toLowerCase() !== binding.repositoryFullName.toLowerCase()
      || !sameHistoryWindow(historyWindowOf(history), candidate.window)) return null;
    const source = "history:" + history.repositoryFullName + "@" + history.requestedFrom + ".." + history.requestedTo;
    const runHash = digestOf({ history: history.runs.map((run) => run.runId).sort() });
    return report.normalizedInputs.sourceRefs.includes(source) && report.inputHashes.includes(runHash) ? { report, history, binding } : null;
  }

  private snapshotPointerPath(bindingId: string): string {
    return this.path("snapshots", "current", requireId(bindingId, "bindingId") + ".json");
  }

  private snapshotDirectory(bindingId: string, generationId: string): string {
    return this.path("snapshots", "generations", requireId(bindingId, "bindingId"), requireId(generationId, "generationId"));
  }

  /** A corrupt or half-written pointer is a cache miss; the legacy files still answer. */
  private readSnapshotPointer(bindingId: string): SnapshotPointer | null {
    let text: string;
    try {
      text = readFileSync(this.snapshotPointerPath(bindingId), "utf8");
    } catch {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.generationId !== "string" || !ID_PATTERN.test(record.generationId)) return null;
    if (record.bindingId !== bindingId) return null;
    if (typeof record.requestedTo !== "string" || !Number.isFinite(Date.parse(record.requestedTo))) return null;
    if (typeof record.reportId !== "string" || !ID_PATTERN.test(record.reportId)) return null;
    if (typeof record.generatedAt !== "string" || !Number.isFinite(Date.parse(record.generatedAt))) return null;
    return {
      generationId: record.generationId,
      bindingId,
      requestedTo: record.requestedTo,
      reportId: record.reportId,
      generatedAt: record.generatedAt,
    };
  }

  private readCurrentBinding(bindingId: string): RepositoryBinding | null {
    return this.readPointedRecord(bindingId, (pointer, directory) => {
      const binding = this.io.readJson<RepositoryBinding>(join(directory, "binding.json"), "RepositoryBinding");
      return binding?.bindingId === pointer.bindingId ? binding : null;
    });
  }

  private readCurrentReport(bindingId: string): AnalysisReport | null {
    return this.readPointedRecord(bindingId, (pointer, directory) => {
      const report = this.readPointedReport(pointer, directory);
      return report?.coverage.requestedTo === pointer.requestedTo ? report : null;
    });
  }

  private readPointedReport(pointer: SnapshotPointer, directory = this.snapshotDirectory(pointer.bindingId, pointer.generationId)): AnalysisReport | null {
    const report = this.io.readJson<AnalysisReport>(join(directory, "report.json"), "AnalysisReport");
    return report?.reportId === pointer.reportId && report.bindingId === pointer.bindingId
      && report.generatedAt === pointer.generatedAt ? report : null;
  }

  private readPointedRecord<T>(bindingId: string, read: (pointer: SnapshotPointer, directory: string) => T | null): T | null {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pointer = this.readSnapshotPointer(bindingId);
      if (pointer === null) return null;
      const record = read(pointer, this.snapshotDirectory(bindingId, pointer.generationId));
      if (record !== null) return record;
    }
    return null;
  }

  /**
   * Resolve the committed generation. A concurrent save can switch the pointer
   * and delete the old generation between the pointer read and the file reads,
   * so a vanished generation is retried once against the new pointer.
   */
  private readCurrentSnapshot(bindingId: string, includeBinding?: (binding: RepositoryBinding) => boolean): HistoryEvidence | null {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pointer = this.readSnapshotPointer(bindingId);
      if (pointer === null) return null;
      const directory = this.snapshotDirectory(bindingId, pointer.generationId);
      const binding = this.io.readJson<RepositoryBinding>(join(directory, "binding.json"), "RepositoryBinding");
      // Reject unrelated roots before loading their potentially large payloads.
      // Matching snapshots still require the complete generation validation below.
      if (binding !== null && includeBinding !== undefined && !includeBinding(binding)) return null;
      const history = this.readHistory(join(directory, "history.json"));
      const report = this.io.readJson<AnalysisReport>(join(directory, "report.json"), "AnalysisReport");
      if (
        binding !== null && history !== null && report !== null
        && binding.bindingId === pointer.bindingId
        && history.requestedTo === pointer.requestedTo
        && report.reportId === pointer.reportId
        && report.bindingId === pointer.bindingId
        && report.generatedAt === pointer.generatedAt
      ) {
        return { binding, history, report };
      }
    }
    return null;
  }

  private currentSnapshots(includeBinding: (binding: RepositoryBinding) => boolean): HistoryEvidence[] {
    const snapshots: HistoryEvidence[] = [];
    for (const id of this.snapshotBindingIds()) {
      const snapshot = this.readCurrentSnapshot(id, includeBinding);
      if (snapshot !== null) snapshots.push(snapshot);
    }
    return snapshots;
  }

  private snapshotBindingIds(): string[] {
    try {
      return readdirSync(this.path("snapshots", "current")).filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length)).filter((id) => ID_PATTERN.test(id));
    } catch {
      return [];
    }
  }

  /** Snapshot pointers newest first; loading only the newest avoids reading every generation. */
  private snapshotPointers(): SnapshotPointer[] {
    const pointers: SnapshotPointer[] = [];
    for (const id of this.snapshotBindingIds()) {
      const pointer = this.readSnapshotPointer(id);
      if (pointer !== null) pointers.push(pointer);
    }
    return pointers.sort((left, right) => Date.parse(right.generatedAt) - Date.parse(left.generatedAt));
  }

  private latestSnapshotReport(bindingId: string | null): AnalysisReport | null {
    if (bindingId !== null) return ID_PATTERN.test(bindingId) ? this.readCurrentReport(bindingId) : null;
    for (const pointer of this.snapshotPointers()) {
      const report = this.readCurrentReport(pointer.bindingId);
      if (report !== null) return report;
    }
    return null;
  }

  private generationReport(reportId: string): AnalysisReport | null {
    // Current reports are already located by snapshot pointers. Read the named
    // record before walking retained history; unrelated corruption must not
    // break a valid current lookup. Pointers remain hints, never authoritative.
    for (const pointer of this.snapshotPointers()) {
      if (pointer.reportId !== reportId) continue;
      const report = this.readPointedReport(pointer);
      if (report !== null) return report;
    }
    // Catalogs can locate a retained report even when its current pointer is lost.
    const root = this.path("snapshots", "generations");
    let bindings;
    try {
      bindings = readdirSync(root, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const binding of bindings) {
      if (!binding.isDirectory() || !ID_PATTERN.test(binding.name)) continue;
      const parent = join(root, binding.name);
      const entries = this.index.read<IndexedHistory>(this.historyIndexName(binding.name), [parent]);
      for (const { generationId, descriptor } of entries ?? []) {
        if (descriptor.reportId !== reportId) continue;
        const report = this.io.readJson<AnalysisReport>(
          join(this.snapshotDirectory(binding.name, generationId), "report.json"), "AnalysisReport",
        );
        if (report?.reportId === reportId && report.bindingId === binding.name && report.generatedAt === descriptor.generatedAt
          && sameHistoryWindow(historyWindowOf(report.coverage), descriptor.window)) return report;
      }
    }
    for (const binding of bindings) {
      if (!binding.isDirectory() || !ID_PATTERN.test(binding.name)) continue;
      let generations;
      try {
        generations = readdirSync(join(root, binding.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const generation of generations) {
        if (!generation.isDirectory() || !ID_PATTERN.test(generation.name)) continue;
        const report = this.io.readJson<AnalysisReport>(join(root, binding.name, generation.name, "report.json"), "AnalysisReport");
        if (report !== null && report.reportId === reportId) return report;
      }
    }
    return null;
  }

  /**
   * Keep a durable binding before its generation is removed. Revert needs the
   * binding's workspace root, and that requirement is independent of how long a
   * report is retained; a failed preservation keeps the generation instead.
   */
  private preserveBinding(bindingId: string, directory: string): boolean {
    const target = this.path("bindings", bindingId + ".json");
    try {
      const binding = this.io.readJson<RepositoryBinding>(join(directory, "binding.json"), "RepositoryBinding");
      if (binding === null || binding.bindingId !== bindingId) return false;
      const existing = this.io.readJson<RepositoryBinding>(target, "RepositoryBinding");
      if (existing !== null) {
        // Existence alone cannot protect recovery: the surviving record must
        // validate and identify the same workspace. Keep conflicting evidence
        // for operator review rather than overwriting it or deleting its peer.
        return (["bindingId", "repositoryId", "workspaceRoot", "rootIdentityHash", "host", "stateScope", "provenance"] as const)
          .every((key) => existing[key] === binding[key]);
      }
      this.io.writeJsonUnlocked(target, binding);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Apply report retention to committed generations. A generation stores its
   * report beside the binding and history, so an expired generation is removed
   * as a unit; when it is current, its pointer goes with it. The binding is
   * preserved first because revert and recovery do not expire with reports.
   */
  private pruneExpiredSnapshots(reportCutoff: number): { removedReports: number; bytesFreed: number } {
    const root = this.path("snapshots", "generations");
    let bindings;
    try {
      bindings = readdirSync(root, { withFileTypes: true });
    } catch {
      return { removedReports: 0, bytesFreed: 0 };
    }
    let removedReports = 0;
    let bytesFreed = 0;
    for (const binding of bindings) {
      if (!binding.isDirectory() || !ID_PATTERN.test(binding.name)) continue;
      const pointer = this.readSnapshotPointer(binding.name);
      let generations;
      try {
        generations = readdirSync(join(root, binding.name), { withFileTypes: true });
      } catch {
        continue;
      }
      let changed = false;
      for (const generation of generations) {
        if (!generation.isDirectory()) continue;
        const directory = join(root, binding.name, generation.name);
        if (/^\.pending-g_[a-f0-9]{32}$/.test(generation.name)) {
          bytesFreed += deepBytes(directory);
          rmSync(directory, { recursive: true, force: true });
          continue;
        }
        if (!ID_PATTERN.test(generation.name)) continue;
        const report = this.io.readJson<AnalysisReport>(join(directory, "report.json"), "AnalysisReport");
        if (report === null) continue;
        const at = Date.parse(report.generatedAt);
        if (!Number.isFinite(at) || at >= reportCutoff) continue;
        if (!this.preserveBinding(binding.name, directory)) continue;
        bytesFreed += deepBytes(directory);
        rmSync(directory, { recursive: true, force: true });
        this.io.invalidateUsage();
        removedReports += 1;
        changed = true;
        if (pointer !== null && pointer.generationId === generation.name) {
          rmSync(this.snapshotPointerPath(binding.name), { force: true });
        }
      }
      if (changed) bytesFreed += this.index.discard(this.historyIndexName(binding.name));
    }
    return { removedReports, bytesFreed };
  }

  /**
   * A pointer is only a cache hint. It must agree with the record it names on
   * both the generation and the binding, otherwise a corrupted or overwritten
   * pointer could answer with a report that is no longer the latest.
   */
  private readReportPointerReport(pointer: ReportPointer, bindingId: string | null): AnalysisReport | null {
    const report = this.io.readJson<AnalysisReport>(this.path("reports", pointer.reportId + ".json"), "AnalysisReport");
    if (report === null) return null;
    if (report.generatedAt !== pointer.generatedAt) return null;
    if (report.bindingId !== pointer.bindingId) return null;
    if (bindingId !== null && report.bindingId !== bindingId) return null;
    return report;
  }

  private scanLatestReport(bindingId: string | null, matches?: (report: AnalysisReport) => boolean): AnalysisReport | null {
    const directory = this.path("reports");
    const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
    let latest: AnalysisReport | null = null;
    let latestAt = Number.NEGATIVE_INFINITY;
    for (const file of files) {
      const report = this.io.readJson<AnalysisReport>(join(directory, file), "AnalysisReport");
      if (report === null) continue;
      if (bindingId !== null && report.bindingId !== bindingId) continue;
      if (matches !== undefined && !matches(report)) continue;
      const at = Date.parse(report.generatedAt);
      if (at > latestAt) {
        latestAt = at;
        latest = report;
      }
    }
    return latest;
  }

  private latestReportPointer(): string {
    return this.path("index", "latest-report.json");
  }

  private latestReportPointerFor(bindingId: string): string {
    return this.path("index", "latest-report-" + requireId(bindingId, "bindingId") + ".json");
  }

  private reportPointerPaths(report: AnalysisReport): string[] {
    const paths = [this.latestReportPointer()];
    if (ID_PATTERN.test(report.bindingId)) paths.push(this.latestReportPointerFor(report.bindingId));
    return paths;
  }

  /** A malformed or missing pointer is simply a cache miss; the scan is authoritative. */
  private readReportPointer(path: string): ReportPointer | null {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.reportId !== "string" || !ID_PATTERN.test(record.reportId)) return null;
    if (typeof record.generatedAt !== "string" || !Number.isFinite(Date.parse(record.generatedAt))) return null;
    if (typeof record.bindingId !== "string" || record.bindingId.length === 0) return null;
    return { reportId: record.reportId, generatedAt: record.generatedAt, bindingId: record.bindingId };
  }

  private writeReportPointersUnlocked(report: AnalysisReport, repairPath?: string): void {
    const record: ReportPointer = { reportId: report.reportId, generatedAt: report.generatedAt, bindingId: report.bindingId };
    for (const path of this.reportPointerPaths(report)) {
      if (path !== repairPath) {
        const current = this.readReportPointer(path);
        // Newest wins even when an older report is saved last (out-of-order sync).
        if (current !== null && Date.parse(current.generatedAt) > Date.parse(record.generatedAt)) continue;
      }
      this.io.writeJsonUnlocked(path, record);
    }
  }

  /** Best effort: a pointer write failure must not fail the report it describes. */
  private saveReportPointers(report: AnalysisReport, repairPath?: string): void {
    try {
      this.io.withWriteLock(() => this.writeReportPointersUnlocked(report, repairPath));
    } catch {
      this.discardReportPointers(report);
    }
  }

  private discardReportPointers(report: AnalysisReport): void {
    for (const path of this.reportPointerPaths(report)) {
      try {
        rmSync(path, { force: true });
      } catch {
        // The index is a cache; a failed cleanup just leaves the scan fallback.
      }
    }
    this.io.invalidateUsage();
  }

  /**
   * Save a history snapshot only when it is at least as new as the stored one.
   * Two syncs can overlap; finishing last must not replace a newer window with
   * an older one and silently shrink what later rules can see. Equal windows
   * still replace, so a retry can complete a partial collection.
   */
  saveHistory(bindingId: string, history: HistoryBundle): boolean {
    return this.io.withWriteLock(() => {
      const current = this.readLatestHistory(bindingId);
      if (current !== null && Date.parse(current.requestedTo) > Date.parse(history.requestedTo)) return false;
      this.io.writeJsonUnlocked(this.path("snapshots", "history", requireId(bindingId, "bindingId") + ".json"), historyRecord(history));
      return true;
    });
  }

  /**
   * Persist a binding, its history window, and the report as one generation.
   * The three records are written into a new directory, and only after all of
   * them are durable does the current-snapshot pointer switch to it. A quota or
   * I/O failure removes the whole generation and leaves the previous pointer,
   * so readers never observe a binding or history whose report is missing.
   * A requested historical backfill can be retained without advancing the pointer.
   */
  saveHistorySnapshot(binding: RepositoryBinding, history: HistoryBundle, report: AnalysisReport,
    options: { retainHistorical?: boolean } = {}): boolean {
    return this.publishHistorySnapshot(binding, history, report, options) !== null;
  }

  publishHistorySnapshot(binding: RepositoryBinding, history: HistoryBundle, report: AnalysisReport,
    options: { retainHistorical?: boolean; generationId?: string } = {}): StoredHistoryCandidate | null {
    assertValidDocument("RepositoryBinding", binding);
    assertValidDocument("AnalysisReport", report);
    return this.io.withWriteLock(() => {
      const bindingId = requireId(binding.bindingId, "bindingId");
      const current = this.readLatestHistory(bindingId);
      const older = current !== null && Date.parse(current.requestedTo) > Date.parse(history.requestedTo);
      if (older && !options.retainHistorical) return null;
      const historical = older || (options.retainHistorical === true && current !== null
        && Date.parse(current.requestedTo) === Date.parse(history.requestedTo)
        && !sameHistoryWindow(historyWindowOf(current), historyWindowOf(history)));
      const generationId = options.generationId ?? "g_" + randomUUID().replaceAll("-", "");
      const directory = this.snapshotDirectory(bindingId, generationId);
      const parent = dirname(directory);
      if (existsSync(directory)) throw new Error("HISTORY_GENERATION_EXISTS");
      const staged = join(parent, ".pending-g_" + randomUUID().replaceAll("-", ""));
      const indexName = this.historyIndexName(bindingId);
      const previousWindows = this.index.read<IndexedHistory>(indexName, [parent]);
      const previousRoots = historical ? null : this.index.read<IndexedRoot>(ROOT_INDEX, this.rootIndexSources());
      let renamed = false;
      try {
        this.io.ensureDirectory(staged);
        this.io.writeJsonUnlocked(join(staged, "binding.json"), binding);
        this.io.writeJsonUnlocked(join(staged, "history.json"), historyRecord(history));
        this.io.writeJsonUnlocked(join(staged, "report.json"), report);
        const pointer: SnapshotPointer = {
          generationId,
          bindingId,
          requestedTo: history.requestedTo,
          reportId: report.reportId,
          generatedAt: report.generatedAt,
        };
        renameSync(staged, directory);
        renamed = true;
        if (!historical) this.io.writeJsonUnlocked(this.snapshotPointerPath(bindingId), pointer);
      } catch (error) {
        rmSync(staged, { recursive: true, force: true });
        if (renamed) rmSync(directory, { recursive: true, force: true });
        this.io.invalidateUsage();
        throw error;
      }
      if (!historical) this.saveRootIndex(previousRoots, binding, "current");
      try {
        const entries = previousWindows === null ? this.scanHistoryIndex(bindingId, parent) : [...previousWindows];
        if (previousWindows !== null) {
          const path = join(directory, "report.json");
          const revision = this.reportRevision(path);
          const entry = revision === null ? null : this.indexHistoryReport(bindingId, generationId, path, revision, report);
          if (entry !== null) entries.push(entry);
        }
        this.index.save(indexName, [parent], entries);
      } catch {
        // The canonical generation can be scanned if the catalog cannot be saved.
      }
      return { ...this.historyDescriptor(report), generationId, current: !historical };
    });
  }

  readLatestHistory(bindingId: string): HistoryBundle | null {
    const id = requireId(bindingId, "bindingId");
    const snapshot = this.readCurrentSnapshot(id);
    const legacy = this.readHistory(this.path("snapshots", "history", id + ".json"));
    if (snapshot === null) return legacy;
    if (legacy === null) return snapshot.history;
    return Date.parse(legacy.requestedTo) > Date.parse(snapshot.history.requestedTo) ? legacy : snapshot.history;
  }

  private readHistory(path: string): HistoryBundle | null {
    const record = this.io.readJson<HistoryRecord>(path);
    if (record === null) return null;
    try {
      return historyFromRecord(record);
    } catch {
      throw new StoreCorruptionError(path, "HistoryBundle storage mismatch");
    }
  }

  discardIndexes(): number {
    return this.index.discardAll();
  }

  pruneReports(reportCutoff: number): { removedReports: number; bytesFreed: number } {
    return this.io.withWriteLock(() => {
      let removedReports = 0;
      let bytesFreed = 0;
      for (const name of readdirSync(this.path("reports"))) {
        if (!name.endsWith(".json")) continue;
        const full = this.path("reports", name);
        const report = this.io.readJson<AnalysisReport>(full, "AnalysisReport");
        if (report === null) continue;
        const at = Date.parse(report.generatedAt);
        if (!Number.isFinite(at) || at >= reportCutoff) continue;
        bytesFreed += entryBytes(full);
        rmSync(full, { force: true });
        removedReports += 1;
      }

      if (removedReports > 0) this.io.invalidateUsage();
      const generations = this.pruneExpiredSnapshots(reportCutoff);
      return { removedReports: removedReports + generations.removedReports, bytesFreed: bytesFreed + generations.bytesFreed };
    });
  }
}
