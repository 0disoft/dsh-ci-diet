import { isAdvisory, type Advisory } from "../rules/catalog.ts";
import { continuityKey } from "../analysis/fingerprint.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { findingIdFromFingerprint } from "../analysis/fingerprint.ts";
import type { Finding, FindingEvaluation, Suppression } from "../contracts/schema.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import { RULE_IDS, type RuleId } from "../model/domain.ts";
import { ID_PATTERN, requireId, StoreCorruptionError } from "../support/store-files.ts";

export const REVIEW_VERDICTS = ["valid", "false_positive", "deferred"] as const;
export const REVIEW_REASON_MAX = 1000;
export const MAX_SUPPRESSION_DAYS = 365;
const HASH = /^sha256:[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;

export type ReviewVerdict = FindingEvaluation["verdict"];

export interface FindingReviewRecord {
  readonly reportId: string;
  readonly ruleId: RuleId | Advisory;
  readonly continuity?: string | null;
  readonly workflowPath: string;
  readonly workflowHash: string;
  readonly evaluation: FindingEvaluation;
  readonly suppression: Suppression | null;
}

interface ReviewLedger {
  readonly version: 1;
  readonly records: readonly FindingReviewRecord[];
}

interface ReviewStoreIO {
  readonly root: string;
  readJson(path: string): unknown;
  withWriteLock<T>(run: () => T): T;
  writeJsonUnlocked(path: string, value: unknown): void;
}

function assertRecord(row: FindingReviewRecord, bindingId: string): void {
  assertValidDocument("FindingEvaluation", row.evaluation);
  if (typeof row.reportId !== "string" || !ID_PATTERN.test(row.reportId) || (!isAdvisory(row.ruleId) && !RULE_IDS.includes(row.ruleId)) || typeof row.workflowPath !== "string"
    || typeof row.workflowHash !== "string" || !HASH.test(row.workflowHash) || row.evaluation.bindingId !== bindingId
    || row.evaluation.reason.trim() === "" || row.evaluation.reason.length > REVIEW_REASON_MAX) throw new Error("INVALID_REVIEW_RECORD");
  const suppression = row.suppression;
  if (suppression === null) return;
  assertValidDocument("Suppression", suppression);
  if (suppression.bindingId !== bindingId || suppression.fingerprint !== row.evaluation.fingerprint
    || suppression.workflowHash !== row.workflowHash || suppression.createdAt !== row.evaluation.at
    || suppression.reason !== row.evaluation.reason || suppression.provenance !== row.evaluation.provenance
    || Date.parse(suppression.expiresAt) <= Date.parse(suppression.createdAt)
    || row.evaluation.verdict === "valid") throw new Error("INVALID_SUPPRESSION");
}

export class FindingReviewStore {
  private readonly io: ReviewStoreIO;

  constructor(io: ReviewStoreIO) { this.io = io; }

  private path(bindingId: string): string {
    return join(this.io.root, "reviews", requireId(bindingId, "bindingId") + ".json");
  }

  list(bindingId: string): readonly FindingReviewRecord[] {
    const path = this.path(bindingId);
    const ledger = this.io.readJson(path) as ReviewLedger | null;
    if (ledger === null) return [];
    try {
      if (ledger.version !== 1 || !Array.isArray(ledger.records)) throw new Error("INVALID_REVIEW_LEDGER");
      for (const row of ledger.records) assertRecord(row, bindingId);
      return ledger.records;
    } catch {
      throw new StoreCorruptionError(path, "FindingReview ledger schema mismatch");
    }
  }

  record(input: {
    readonly bindingId: string;
    readonly reportId: string;
    readonly provenance: FindingEvaluation["provenance"];
    readonly finding: Finding | (Pick<Finding, "findingId" | "fingerprint" | "workflowPath" | "workflowHash"> & { ruleId: Advisory });
    readonly verdict: ReviewVerdict;
    readonly reason: string;
    readonly now: Date;
    readonly source: FindingEvaluation["source"];
    readonly suppressDays?: number;
  }): FindingReviewRecord {
    const { bindingId, reportId, provenance, finding, verdict, now, source, suppressDays } = input;
    const reason = input.reason.trim();
    if (!REVIEW_VERDICTS.includes(verdict) || reason.length < 1 || reason.length > REVIEW_REASON_MAX) throw new Error("INVALID_FINDING_EVALUATION");
    if (suppressDays !== undefined && (verdict === "valid" || !Number.isInteger(suppressDays)
      || suppressDays < 1 || suppressDays > MAX_SUPPRESSION_DAYS)) throw new Error("INVALID_SUPPRESSION_DAYS");
    const { findingId, fingerprint, ruleId, workflowPath, workflowHash } = finding;
    const at = now.toISOString();
    const evaluation: FindingEvaluation = {
      schemaVersion: 2, provenance, evaluationId: "e_" + randomUUID(), findingId, fingerprint, bindingId, verdict, reason, at, source,
    };
    const suppression: Suppression | null = suppressDays === undefined ? null : {
      schemaVersion: 2, provenance, suppressionId: "s_" + randomUUID(), bindingId, fingerprint, workflowHash, reason, createdAt: at,
      expiresAt: new Date(now.getTime() + suppressDays * DAY_MS).toISOString(),
    };
    const record = { reportId, ruleId, workflowPath, workflowHash, evaluation, suppression,
      continuity: "evidenceRefs" in finding ? continuityKey(finding) : null };
    assertRecord(record, bindingId);
    return this.io.withWriteLock(() => {
      const records = this.list(bindingId);
      this.io.writeJsonUnlocked(this.path(bindingId), { version: 1, records: [...records, record] } satisfies ReviewLedger);
      return record;
    });
  }
}

export interface FindingOrigin { readonly bindingId: string; readonly findingId: string; readonly fingerprint: string }

export function findingOrigin(value: unknown, bindingId: string): FindingOrigin | null {
  if (value === null || typeof value !== "object") return null;
  const entry = value as Partial<FindingOrigin>;
  return entry.bindingId === bindingId && typeof entry.fingerprint === "string" && /^sha256:[0-9a-f]{64}$/.test(entry.fingerprint)
    && entry.findingId === findingIdFromFingerprint(entry.fingerprint) ? { bindingId, fingerprint: entry.fingerprint, findingId: entry.findingId } : null;
}
