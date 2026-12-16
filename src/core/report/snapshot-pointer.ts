import { readFileSync } from "node:fs";
import { ID_PATTERN } from "../support/store-files.ts";
/** Committed generation of one binding, history window, and report. */
export interface SnapshotPointer {
  readonly generationId: string;
  readonly bindingId: string;
  readonly requestedTo: string;
  readonly reportId: string;
  readonly generatedAt: string;
}

export function parseSnapshotPointer(text: string, bindingId: string): SnapshotPointer | null {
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

export function readReportPointer(path: string) {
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
