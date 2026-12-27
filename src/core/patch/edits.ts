import { isBunCachePath, jobKeyOf, stepEditPath, stepIndexOf } from "../workflow/edit-path.ts";
import { bunCacheEdit } from "../rules/bun-cache.ts";
import type { NpmCacheTarget } from "../rules/npm-cache.ts";
import { Buffer } from "node:buffer";
import { isMap, isScalar, parseDocument } from "yaml";
import { sha256Hex } from "../../shared/cdj1.ts";
import type { ByteEdit } from "../contracts/schema.ts";
import type { WorkflowDefinition, WorkflowJob, WorkflowStep } from "../workflow/model.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import { PROPOSED_RETENTION_DAYS, TIMEOUT_MINUTES_MAX, TIMEOUT_MINUTES_MIN } from "../policy/constants.ts";

export { PROPOSED_RETENTION_DAYS } from "../policy/constants.ts";

export interface EditError {
  readonly code:
    | "EDIT_NOT_APPLICABLE"
    | "EDIT_AMBIGUOUS"
    | "EDIT_OVERLAP"
    | "EDIT_RANGE_INVALID"
    | "EDIT_RESULT_INVALID";
  readonly detail: string;
}

export interface EditResult {
  readonly edit: ByteEdit | null;
  readonly error: EditError | null;
}

export function concurrencyGroup(repositoryId: string, workflowPath: string): string {
  const unique = sha256Hex(repositoryId + "\n" + workflowPath).slice(0, 16);
  return "ci-diet-" + unique + "-pr-${{ github.event.pull_request.number || github.run_id }}";
}

function bufferOf(text: string): Buffer {
  return Buffer.from(text, "utf8");
}

function lineStartOf(buffer: Buffer, offset: number): number {
  let index = Math.min(Math.max(offset, 0), buffer.length);
  while (index > 0 && buffer[index - 1] !== 0x0a) index -= 1;
  return index;
}

function lineEndOf(buffer: Buffer, offset: number): number {
  let index = Math.min(Math.max(offset, 0), buffer.length);
  while (index < buffer.length && buffer[index] !== 0x0a) index += 1;
  return index;
}

/** Insert before the complete line separator, including the CR in CRLF. */
function beforeLineBreak(buffer: Buffer, offset: number): number {
  const end = buffer[offset - 1] === 0x0a ? offset - 1 : lineEndOf(buffer, offset);
  return buffer[end] === 0x0a && buffer[end - 1] === 0x0d ? end - 1 : end;
}

function indentAt(buffer: Buffer, offset: number): string {
  const start = lineStartOf(buffer, offset);
  let index = start;
  while (buffer[index] === 0x20) index += 1;
  return " ".repeat(index - start);
}

/** A block mapping starts at its first key, independent of the sequence marker. */
function stepKeyIndent(buffer: Buffer, step: WorkflowStep): string {
  if (step.range !== null) {
    const key = step.range.startByte;
    return " ".repeat(key - lineStartOf(buffer, key));
  }
  if (step.usesRange !== null) return indentAt(buffer, step.usesRange.startByte) + "  ";
  return "  ";
}

function newlineStyle(text: string): string {
  const lf = (text.match(/\n/g) ?? []).length;
  const crlf = (text.match(/\r\n/g) ?? []).length;
  return crlf > 0 && crlf * 2 >= lf ? "\r\n" : "\n";
}

export function planConcurrencyEdit(
  text: string,
  workflow: WorkflowDefinition,
  repositoryId: string,
): EditResult {
  const buffer = bufferOf(text);
  const group = concurrencyGroup(repositoryId, workflow.path);
  const newline = newlineStyle(text);
  const document = parseDocument(text, { prettyErrors: false });
  const contentEnd = document.directives?.docEnd ? document.range?.[1] : undefined;
  const offset = contentEnd === undefined ? buffer.length : Buffer.byteLength(text.slice(0, contentEnd), "utf8");
  const prefix = offset === 0 || buffer[offset - 1] === 0x0a ? "" : newline;
  const rootStart = document.contents?.range?.[0] ?? 0;
  const indent = indentAt(buffer, Buffer.byteLength(text.slice(0, rootStart), "utf8"));
  const replacement = prefix + indent + "concurrency:" + newline
    + indent + "  group: " + group + newline + indent + "  cancel-in-progress: true" + newline;
  return {
    edit: {
      kind: "insertMapping",
      startByte: offset,
      endByte: offset,
      replacementUtf8: replacement,
      semanticPath: "concurrency",
      ruleId: "CD001",
    },
    error: null,
  };
}

export function planTimeoutEdit(text: string, workflow: WorkflowDefinition, job: WorkflowJob, minutes: number): EditResult {
  if (job.reusableWorkflow !== null) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "timeout-minutes is not supported on a reusable workflow caller" } };
  }
  if (!Number.isSafeInteger(minutes) || minutes < TIMEOUT_MINUTES_MIN || minutes > TIMEOUT_MINUTES_MAX) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "timeout minutes must be an integer between " + TIMEOUT_MINUTES_MIN + " and " + TIMEOUT_MINUTES_MAX } };
  }
  const buffer = bufferOf(text);
  const newline = newlineStyle(text);
  if (job.timeoutRange !== null) {
    return {
      edit: {
        kind: "replaceScalar",
        startByte: job.timeoutRange.startByte,
        endByte: job.timeoutRange.endByte,
        replacementUtf8: String(minutes),
        semanticPath: "jobs." + job.key + ".timeout-minutes",
        ruleId: "CD005",
      },
      error: null,
    };
  }
  // The source range ends at the job mapping, even when the last job is
  // followed by top-level keys. Keep padding inside a block scalar intact.
  const mapping = parseDocument(text, { prettyErrors: false }).getIn(["jobs", job.key], true);
  const firstKey = isMap(mapping) ? mapping.items[0]?.key : undefined;
  if (workflow.parseError !== null || !isMap(mapping) || mapping.flow || mapping.range == null
    || !isScalar(firstKey) || firstKey.range == null) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "timeout insertion requires a block job mapping" } };
  }
  const indentation = indentAt(buffer, Buffer.byteLength(text.slice(0, firstKey.range[0]), "utf8"));
  const boundary = Buffer.byteLength(text.slice(0, mapping.range[2]), "utf8");
  const afterLineBreak = buffer[boundary - 1] === 0x0a;
  const end = afterLineBreak ? boundary : beforeLineBreak(buffer, boundary);
  const property = indentation + "timeout-minutes: " + String(minutes);
  const replacement = afterLineBreak ? property + newline : newline + property;
  return {
    edit: {
      kind: "insertScalar",
      startByte: end,
      endByte: end,
      replacementUtf8: replacement,
      semanticPath: "jobs." + job.key + ".timeout-minutes",
      ruleId: "CD005",
    },
    error: null,
  };
}

export function planRetentionEdit(text: string, job: WorkflowJob, step: WorkflowStep, days: number = PROPOSED_RETENTION_DAYS): EditResult {
  if (!Number.isSafeInteger(days) || days < 1) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "retention days must be a positive integer" } };
  }
  const buffer = bufferOf(text);
  const newline = newlineStyle(text);
  const semanticPath = stepEditPath(job.key, step.index, "retention");
  const existing = step.withEntries.find((entry) => entry.key === "retention-days");
  if (existing !== undefined) {
    if (existing.kind !== "literal" || existing.valueRange === null) {
      return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "existing retention-days is an expression and stays report-only" } };
    }
    const current = Number(existing.literal);
    if (!Number.isSafeInteger(current) || current < 0) {
      return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "existing retention-days is not an integer" } };
    }
    // 0 means the repository default, which is normally far above the proposal,
    // so it must be lowered like any larger literal (rules.md:195-199).
    if (current >= 1 && current <= days) {
      return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "existing retention-days is already at or below the proposal" } };
    }
    let { startByte, endByte } = existing.valueRange;
    // Block scalar ranges include the header and the newline before the next key.
    if (buffer[startByte] === 0x3e || buffer[startByte] === 0x7c) {
      const block = buffer.subarray(startByte, endByte);
      const digits = /\n +(\d+)[\r\n]*$/.exec(block.toString("latin1"));
      if (!digits || digits[1] !== existing.literal) {
        return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "ambiguous retention-days block" } };
      }
      startByte += block.lastIndexOf(existing.literal);
      endByte = startByte + existing.literal.length;
    }
    return {
      edit: {
        kind: "replaceScalar",
        startByte,
        endByte,
        replacementUtf8: String(days),
        semanticPath,
        ruleId: "CD008",
      },
      error: null,
    };
  }
  if (step.withPresent) {
    if (step.withFlow === true) {
      return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "flow-style with mapping is report-only" } };
    }
    const last = step.withEntries.length === 0 ? null : (step.withEntries[step.withEntries.length - 1] ?? null);
    if (last === null) {
      return { edit: null, error: { code: "EDIT_AMBIGUOUS", detail: "with mapping has no scalar entries" } };
    }
    if (last.valueRange === null) {
      return { edit: null, error: { code: "EDIT_AMBIGUOUS", detail: "last with entry has no value range" } };
    }
    const indent = indentAt(buffer, last.keyRange.startByte);
    const valueEnd = last.valueRange.endByte;
    // The range of a block scalar can already include its final line break.
    const afterLineBreak = buffer[valueEnd - 1] === 0x0a;
    const end = afterLineBreak ? valueEnd : beforeLineBreak(buffer, valueEnd);
    const property = indent + "retention-days: " + String(days);
    return {
      edit: {
        kind: "insertScalar",
        startByte: end,
        endByte: end,
        replacementUtf8: afterLineBreak ? property + newline : newline + property,
        semanticPath,
        ruleId: "CD008",
      },
      error: null,
    };
  }
  if (step.usesRange === null) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "upload step has no uses line" } };
  }
  const indent = stepKeyIndent(buffer, step);
  const end = beforeLineBreak(buffer, step.usesRange.endByte);
  const replacement =
    newline + indent + "with:" + newline + indent + "  retention-days: " + String(days);
  return {
    edit: {
      kind: "insertParentMapping",
      startByte: end,
      endByte: end,
      replacementUtf8: replacement,
      semanticPath,
      ruleId: "CD008",
    },
    error: null,
  };
}

export interface AppliedEdits {
  readonly text: string;
  readonly hash: string;
}

export function applyEdits(text: string, edits: readonly ByteEdit[]): AppliedEdits {
  const ordered = [...edits].sort((a, b) => (a.startByte === b.startByte ? a.endByte - b.endByte : a.startByte - b.startByte));
  const buffer = bufferOf(text);
  let previousEnd = -1;
  let previousStart = -1;
  for (const edit of ordered) {
    if (edit.startByte > edit.endByte) throw new Error("EDIT_RANGE_INVALID: start after end");
    if (edit.startByte < previousEnd || edit.startByte === previousStart) {
      throw new Error("EDIT_OVERLAP: edits must not overlap");
    }
    if (edit.endByte > buffer.length) throw new Error("EDIT_RANGE_INVALID: edit past end of file");
    previousEnd = edit.endByte;
    previousStart = edit.startByte;
  }
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const edit of ordered) {
    chunks.push(buffer.subarray(cursor, edit.startByte));
    chunks.push(Buffer.from(edit.replacementUtf8, "utf8"));
    cursor = edit.endByte;
  }
  chunks.push(buffer.subarray(cursor));
  const result = Buffer.concat(chunks);
  const resultText = result.toString("utf8");
  return { text: resultText, hash: "sha256:" + sha256Hex(resultText) };
}

/** Add only the two setup-node inputs; never insert steps or skip npm ci. */
export function planNpmCacheEdit(text: string, job: WorkflowJob, step: WorkflowStep, target: Pick<NpmCacheTarget, "manager" | "lockfile"> = { manager: "npm", lockfile: "package-lock.json" }): EditResult {
  if (target.manager === "bun") {
    const edit = bunCacheEdit(text, { ...target, job, step, directory: "." });
    return { edit, error: edit === null ? { code: "EDIT_NOT_APPLICABLE", detail: "unsupported Bun cache insertion" } : null };
  }
  if (step.flow || step.withFlow || step.withEntries.some((e) => ["cache", "cache-dependency-path", "package-manager-cache"].includes(e.key))) {
    return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "cache settings already exist or use flow syntax" } };
  }
  const buffer = bufferOf(text);
  const newline = newlineStyle(text);
  const indent = stepKeyIndent(buffer, step);
  const lockfile = target.lockfile.startsWith("@") ? JSON.stringify(target.lockfile) : target.lockfile;
  // Insert before the first existing with key, avoiding multiline scalar tails.
  const first = step.withEntries[0];
  let end: number;
  let replacement: string;
  if (step.withPresent) {
    if (first === undefined) return { edit: null, error: { code: "EDIT_AMBIGUOUS", detail: "empty with mapping" } };
    end = lineStartOf(buffer, first.keyRange.startByte);
    const keyIndent = indentAt(buffer, first.keyRange.startByte);
    replacement = keyIndent + "cache: " + target.manager + newline + keyIndent + "cache-dependency-path: " + lockfile + newline;
  } else {
    if (step.usesRange === null) return { edit: null, error: { code: "EDIT_NOT_APPLICABLE", detail: "setup step has no uses line" } };
    end = beforeLineBreak(buffer, step.usesRange.endByte);
    replacement = newline + indent + "with:" + newline + indent + "  cache: " + target.manager + newline + indent + "  cache-dependency-path: " + lockfile;
  }
  return { edit: { kind: step.withPresent ? "insertScalar" : "insertParentMapping", startByte: end, endByte: end,
    replacementUtf8: replacement, semanticPath: stepEditPath(job.key, step.index, "cache"), ruleId: "CD006" }, error: null };
}

export function semanticCheck(
  original: WorkflowDefinition,
  resultText: string,
  edit: ByteEdit,
  expected: { readonly group?: string; readonly minutes?: number; readonly days?: number },
): string | null {
  const reparsed = parseWorkflow(original.path, resultText);
  if (reparsed.parseError !== null || reparsed.unsupported.length > 0) return "EDIT_RESULT_INVALID: result does not parse";
  if (edit.ruleId === "CD001") {
    if (reparsed.concurrency === null) return "EDIT_RESULT_INVALID: concurrency missing";
    if (expected.group !== undefined && reparsed.concurrency.group !== expected.group) {
      return "EDIT_RESULT_INVALID: concurrency group mismatch";
    }
    if (reparsed.concurrency.cancelInProgress !== true) {
      return "EDIT_RESULT_INVALID: cancel-in-progress must be true";
    }
    return null;
  }
  const jobKey = jobKeyOf(edit);
  if (jobKey === undefined) return "EDIT_RESULT_INVALID: semantic path is not a job path";
  const job = reparsed.jobs.find((candidate) => candidate.key === jobKey);
  if (job === undefined) return "EDIT_RESULT_INVALID: edited job disappeared";
  if (edit.ruleId === "CD005") {
    if (!Number.isInteger(job.timeoutMinutes) || job.timeoutMinutes === null || job.timeoutMinutes < TIMEOUT_MINUTES_MIN || job.timeoutMinutes > TIMEOUT_MINUTES_MAX) return "EDIT_RESULT_INVALID: timeout out of bounds";
    if (expected.minutes !== undefined && job.timeoutMinutes !== expected.minutes) return "EDIT_RESULT_INVALID: timeout minutes mismatch";
    return null;
  }
  if (edit.ruleId === "CD006") {
    if (isBunCachePath(edit)) return null; // Whole-document canonical check runs in semanticProblems.
    const index = stepIndexOf(edit, "cache");
    const step = index === undefined ? undefined : job.steps[Number(index)];
    if (!/^actions\/setup-node@v[3-7](?:\.\d+){0,2}$/.test(step?.uses ?? "")) return "EDIT_RESULT_INVALID: unsupported cache action";
    const manager = step?.withEntries.find((e) => e.key === "cache")?.literal;
    const lockfile = step?.withEntries.find((e) => e.key === "cache-dependency-path")?.literal;
    if (!["npm", "pnpm"].includes(manager ?? "") || lockfile === null || lockfile === undefined
      || !/^(?:[A-Za-z0-9_@.-]+\/)*(?:package-lock\.json|pnpm-lock\.yaml)$/.test(lockfile)
      || lockfile.split("/").includes("..") || !(lockfile.endsWith(manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml"))) return "EDIT_RESULT_INVALID: npm cache inputs mismatch";
    return null;
  }
  const index = stepIndexOf(edit, "retention");
  const stepIndex = index === undefined ? -1 : Number(index);
  const step = job.steps.find((candidate) => candidate.index === stepIndex);
  if (step === undefined) return "EDIT_RESULT_INVALID: edited step disappeared";
  const retention = step.withEntries.find((entry) => entry.key === "retention-days");
  if (retention === undefined || retention.kind !== "literal") {
    return "EDIT_RESULT_INVALID: retention-days missing";
  }
  const days = Number(retention.literal);
  if (!Number.isInteger(days) || days < 1 || days > PROPOSED_RETENTION_DAYS) return "EDIT_RESULT_INVALID: retention out of bounds";
  if (expected.days !== undefined && retention.literal !== String(expected.days)) {
    return "EDIT_RESULT_INVALID: retention-days mismatch";
  }
  return null;
}
