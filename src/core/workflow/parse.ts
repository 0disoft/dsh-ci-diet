import { Buffer } from "node:buffer";
import { Document, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml";
import type { Node, YAMLMap } from "yaml";
import { sha256Hex } from "../../shared/cdj1.ts";
import type { CanonicalJsonValue } from "../../shared/cdj1.ts";
import type {
  ByteRange,
  MatrixAxis,
  MatrixPlan,
  StepWithEntry,
  UnsupportedFeature,
  WorkflowConcurrency,
  WorkflowDefinition,
  WorkflowJob,
  WorkflowStep,
} from "./model.ts";
import { createByteRangeReader } from "./byte-ranges.ts";
import type { ByteRangeReader } from "./byte-ranges.ts";

const MATRIX_EXPRESSION = /\$\{\{/;

/** Convert a yaml node range (UTF-16 code-unit offsets) into UTF-8 byte offsets. */
export function byteRangeOf(text: string, node: Node | null | undefined): ByteRange | null {
  const range = node?.range;
  if (!range) return null;
  const [start, valueEnd] = range;
  return {
    startByte: Buffer.byteLength(text.slice(0, start), "utf8"),
    endByte: Buffer.byteLength(text.slice(0, valueEnd), "utf8"),
  };
}

function errorLine(text: string, error: unknown): number | null {
  const candidate = error as {
    pos?: readonly [number, number];
    linePos?: readonly { line: number }[];
  };
  const firstLinePos = candidate.linePos?.[0];
  if (firstLinePos && typeof firstLinePos.line === "number") return firstLinePos.line;
  const start = candidate.pos?.[0];
  if (typeof start === "number") return text.slice(0, start).split("\n").length;
  return null;
}

function walk(node: Node | null | undefined, visit: (node: Node) => void): void {
  if (!node) return;
  visit(node);
  if (isMap(node)) {
    for (const pair of node.items) {
      walk(pair.key as Node, visit);
      walk(pair.value as Node | null, visit);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) walk(item as Node | null, visit);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toCanonical(value: unknown): CanonicalJsonValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: CanonicalJsonValue[] = [];
    for (const item of value) {
      const converted = toCanonical(item);
      if (converted === undefined) return undefined;
      out.push(converted);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, CanonicalJsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      const converted = toCanonical(item);
      if (converted === undefined) return undefined;
      // YAML keys are JSON data, including __proto__; never invoke its setter.
      Object.defineProperty(out, key, { value: converted, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return undefined;
}

function containsExpression(value: CanonicalJsonValue | undefined): boolean {
  if (typeof value === "string") return MATRIX_EXPRESSION.test(value);
  if (Array.isArray(value)) return value.some((item) => containsExpression(item));
  if (value && typeof value === "object") return Object.values(value).some((item) => containsExpression(item));
  return false;
}

function jsonOf(value: unknown): unknown {
  if (value && typeof value === "object" && "toJSON" in value) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return (toJSON as () => unknown).call(value);
  }
  return undefined;
}

function scalarText(node: Node | null | undefined): string | null {
  if (!node || !isScalar(node)) return null;
  const value = node.value;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/** Only fold a single quoted JSON literal. Never evaluate a context or a nested expression. */
function matrixLiteral(node: Node | null | undefined): Node | null | undefined {
  if (!isScalar(node) || typeof node.value !== "string" || node.value.length > 65536) return node;
  const match = /^\$\{\{\s*fromJSON\(\s*'((?:[^']|'')*)'\s*\)\s*\}\}$/i.exec(node.value);
  if (!match) return node;
  try {
    const value: unknown = JSON.parse(match[1]!.replaceAll("''", "'"));
    if (!Array.isArray(value) && !isPlainObject(value)) return node;
    return new Document().createNode(value);
  } catch {
    return node;
  }
}

function readMatrix(matrixNode: Node | null | undefined): MatrixPlan | null {
  if (matrixNode === null || matrixNode === undefined) return null;
  const yamlMapping = isMap(matrixNode);
  matrixNode = matrixLiteral(matrixNode);
  if (!isMap(matrixNode)) return { axes: [], include: [], exclude: [], dynamic: true };
  const axes: MatrixAxis[] = [];
  const include: Record<string, CanonicalJsonValue>[] = [];
  const exclude: Record<string, CanonicalJsonValue>[] = [];
  let dynamic = false;
  for (const pair of matrixNode.items) {
    const name = scalarText(pair.key as Node);
    if (name === null) {
      dynamic = true;
      continue;
    }
    const entry = pair.value as Node | null;
    const value = yamlMapping ? matrixLiteral(entry) : entry;
    if (name === "include" || name === "exclude") {
      if (!isSeq(value)) {
        dynamic = true;
        continue;
      }
      for (const item of value.items) {
        const converted = item && isMap(item) ? toCanonical(jsonOf(item)) : undefined;
        if (!converted || typeof converted !== "object" || Array.isArray(converted)) {
          dynamic = true;
          continue;
        }
        if (containsExpression(converted)) {
          dynamic = true;
          continue;
        }
        const entry = converted as Record<string, CanonicalJsonValue>;
        if (name === "include") include.push(entry);
        else exclude.push(entry);
      }
      continue;
    }
    if (!isSeq(value)) {
      dynamic = true;
      continue;
    }
    const values: CanonicalJsonValue[] = [];
    let axisDynamic = false;
    for (const item of value.items) {
      const converted = item ? toCanonical(jsonOf(item)) : undefined;
      if (converted === undefined) {
        axisDynamic = true;
        break;
      }
      if (containsExpression(converted)) {
        axisDynamic = true;
        break;
      }
      values.push(converted);
    }
    if (axisDynamic) {
      dynamic = true;
      continue;
    }
    axes.push({ name, values });
  }
  return { axes, include, exclude, dynamic };
}

function readStringList(node: Node | null | undefined): string[] {
  if (!node) return [];
  if (isScalar(node)) {
    const text = scalarText(node);
    return text === null ? [] : [text];
  }
  if (!isSeq(node)) return [];
  const out: string[] = [];
  for (const item of node.items) {
    const text = scalarText(item as Node);
    if (text !== null) out.push(text);
  }
  return out;
}

function readEntry(rangeOf: ByteRangeReader, key: string, keyNode: Node, valueNode: Node | null): StepWithEntry {
  const keyRange = rangeOf(keyNode) ?? { startByte: 0, endByte: 0 };
  const valueRange = rangeOf(valueNode);
  if (valueNode !== null && isScalar(valueNode)) {
    const raw = (valueNode as { value?: unknown }).value;
    if (typeof raw === "string") {
      if (MATRIX_EXPRESSION.test(raw)) return { key, keyRange, kind: "expression", literal: null, valueRange };
      return { key, keyRange, kind: "literal", literal: raw, valueRange };
    }
    if (typeof raw === "number" || typeof raw === "boolean") {
      return { key, keyRange, kind: "literal", literal: String(raw), valueRange };
    }
  }
  return { key, keyRange, kind: "non-scalar", literal: null, valueRange };
}

function readSteps(rangeOf: ByteRangeReader, stepsNode: Node | null | undefined): WorkflowStep[] {
  if (!stepsNode || !isSeq(stepsNode)) return [];
  const steps: WorkflowStep[] = [];
  for (const [index, item] of stepsNode.items.entries()) {
    const stepNode = item as Node | null;
    if (!stepNode || !isMap(stepNode)) {
      steps.push({
        index,
        name: null,
        uses: null,
        usesRange: null,
        run: null,
        withPresent: false,
        withEntries: [],
        otherEntries: [],
        withRange: null,
        withFlow: false,
        flow: false,
        range: rangeOf(stepNode),
      });
      continue;
    }
    const usesNode = stepNode.get("uses", true) as Node | null;
    const usesText = scalarText(usesNode);
    const condition = scalarText(stepNode.get("if", true) as Node | null);
    const withNode = stepNode.get("with", true) as Node | null;
    const otherEntries: StepWithEntry[] = [];
    for (const pair of stepNode.items) {
      const key = scalarText(pair.key as Node);
      if (key === null || key === "uses" || key === "run" || key === "name" || key === "with") continue;
      otherEntries.push(readEntry(rangeOf, key, pair.key as Node, pair.value as Node | null));
    }
    const withEntries: StepWithEntry[] = [];
    let withPresent = false;
    let withFlow = false;
    if (withNode) {
      withPresent = true;
      if (isMap(withNode)) {
        withFlow = (withNode as { flow?: boolean }).flow === true;
        for (const pair of withNode.items) {
          const key = scalarText(pair.key as Node);
          if (key === null) continue;
          withEntries.push(readEntry(rangeOf, key, pair.key as Node, pair.value as Node | null));
        }
      }
    }
    steps.push({
      index,
      name: scalarText(stepNode.get("name", true) as Node | null),
      uses: usesText !== null && !MATRIX_EXPRESSION.test(usesText) ? usesText : null,
      usesRange: rangeOf(usesNode),
      run: scalarText(stepNode.get("run", true) as Node | null),
      ...(condition === null ? {} : { condition }),
      withPresent,
      withEntries,
      otherEntries,
      withRange: rangeOf(withNode),
      withFlow,
      flow: (stepNode as { flow?: boolean }).flow === true,
      range: rangeOf(stepNode),
    });
  }
  return steps;
}

function readEnvironment(rangeOf: ByteRangeReader, node: Node | null | undefined): { name: string | null; range: ByteRange | null } {
  if (!node) return { name: null, range: null };
  if (isScalar(node)) return { name: scalarText(node), range: rangeOf(node) };
  if (isMap(node)) {
    const nameNode = node.get("name", true) as Node | null;
    return { name: scalarText(nameNode), range: rangeOf(node) };
  }
  return { name: null, range: rangeOf(node) };
}

interface JobsReadResult {
  readonly jobs: WorkflowJob[];
  readonly unsupported: UnsupportedFeature[];
}

function readJobs(rangeOf: ByteRangeReader, jobsNode: Node | null | undefined): JobsReadResult {
  if (jobsNode === null || jobsNode === undefined) return { jobs: [], unsupported: [] };
  if (!isMap(jobsNode)) {
    return {
      jobs: [],
      unsupported: [{
        code: "jobs-not-a-mapping",
        detail: "jobs must be a mapping of job keys",
        range: null,
      }],
    };
  }
  const jobs: WorkflowJob[] = [];
  for (const pair of jobsNode.items) {
    const key = scalarText(pair.key as Node);
    if (key === null) continue;
    jobs.push(readJob(rangeOf, key, pair.key as Node, pair.value as Node | null));
  }
  return { jobs, unsupported: [] };
}

function readRunWorkingDirectory(node: Node | null | undefined): string | null {
  if (!node || !isMap(node)) return null;
  const run = node.get("run", true) as Node | null;
  if (!run || !isMap(run)) return null;
  return scalarText(run.get("working-directory", true) as Node | null);
}

function readJob(rangeOf: ByteRangeReader, key: string, keyNode: Node, jobNode: Node | null | undefined): WorkflowJob {
  const job = jobNode && isMap(jobNode) ? jobNode : null;
  const nameNode = (job ? job.get("name", true) : null) as Node | null;
  const timeoutNode = (job ? job.get("timeout-minutes", true) : null) as Node | null;
  const strategyNode = (job ? job.get("strategy", true) : null) as Node | null;
  const matrixNode = strategyNode && isMap(strategyNode) ? (strategyNode.get("matrix", true) as Node | null) : null;
  const runsOnNode = (job ? job.get("runs-on", true) : null) as Node | null;
  const environment = readEnvironment(rangeOf, job ? (job.get("environment", true) as Node | null) : null);
  const reusableNode = (job ? job.get("uses", true) : null) as Node | null;
  const needsNode = (job ? job.get("needs", true) : null) as Node | null;
  const needs = readStringList(needsNode);
  const literalNeeds = job !== null && (!job.has("needs") || (
    needsNode !== null && (isScalar(needsNode) && needs.length === 1 || isSeq(needsNode) && needs.length === needsNode.items.length)
    && needs.every((id) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id))));
  const timeoutValue = timeoutNode && isScalar(timeoutNode) ? timeoutNode.value : null;
  const runsOnText = runsOnNode && isScalar(runsOnNode) ? scalarText(runsOnNode) : null;
  return {
    key,
    keyRange: rangeOf(keyNode) ?? { startByte: 0, endByte: 0 },
    displayName: scalarText(nameNode),
    displayNameRange: rangeOf(nameNode),
    timeoutMinutes: typeof timeoutValue === "number" && Number.isSafeInteger(timeoutValue) ? timeoutValue : null,
    timeoutRange: rangeOf(timeoutNode),
    matrix: readMatrix(matrixNode as Node | null),
    matrixRange: rangeOf(matrixNode),
    needs,
    graphBlocker: job?.has("if") ? "CONDITIONAL_JOB" : !literalNeeds ? "UNVERIFIED_NEEDS" : job?.has("uses") ? "REUSABLE_JOB" : null,
    runsOn: runsOnText,
    runsOnRange: rangeOf(runsOnNode),
    environment: environment.name,
    environmentRange: environment.range,
    reusableWorkflow: scalarText(reusableNode),
    defaultWorkingDirectory: readRunWorkingDirectory(job ? (job.get("defaults", true) as Node | null) : null),
    steps: readSteps(rangeOf, job ? (job.get("steps", true) as Node | null) : null),
  };
}

function readTriggers(value: Node | null | undefined): string[] {
  if (!value) return [];
  if (isScalar(value)) {
    const text = scalarText(value);
    return text === null ? [] : [text];
  }
  if (isSeq(value)) {
    const out: string[] = [];
    for (const item of value.items) {
      const text = scalarText(item as Node);
      if (text !== null) out.push(text);
    }
    return out;
  }
  if (isMap(value)) {
    const out: string[] = [];
    for (const pair of value.items) {
      const text = scalarText(pair.key as Node);
      if (text !== null) out.push(text);
    }
    return out;
  }
  return [];
}

function readPullRequestTypes(onNode: Node | null | undefined): string[] | null {
  if (!onNode || !isMap(onNode)) return null;
  const prNode = onNode.get("pull_request", true) as Node | null;
  if (!prNode || !isMap(prNode)) return null;
  const typesNode = prNode.get("types", true) as Node | null;
  if (!typesNode) return null;
  return readStringList(typesNode);
}

function readConcurrency(rangeOf: ByteRangeReader, value: Node | null | undefined): WorkflowConcurrency | null {
  if (!value) return null;
  const range = rangeOf(value);
  if (!range) return null;
  if (isScalar(value)) return { group: scalarText(value), cancelInProgress: null, queue: null, range };
  if (!isMap(value)) return null;
  const groupNode = value.get("group", true) as Node | null;
  const cancelNode = value.get("cancel-in-progress", true) as Node | null;
  const queueNode = value.get("queue", true) as Node | null;
  const cancel = cancelNode && isScalar(cancelNode) ? cancelNode.value : null;
  return {
    group: scalarText(groupNode),
    cancelInProgress: typeof cancel === "boolean" ? cancel : null,
    queue: scalarText(queueNode),
    range,
  };
}

export function parseWorkflow(path: string, text: string): WorkflowDefinition {
  const bytes = Buffer.from(text, "utf8");
  const sha256 = "sha256:" + sha256Hex(text);
  const documents = parseAllDocuments(text, { uniqueKeys: true, prettyErrors: false });
  const unsupported: UnsupportedFeature[] = [];
  const doc: Document | undefined = documents[0];
  if (!doc) {
    return {
      path,
      sha256,
      bytes: bytes.byteLength,
      name: null,
      triggers: [],
      pullRequestTypes: null,
      defaultWorkingDirectory: null,
      concurrency: null,
      jobs: [],
      unsupported,
      parseError: { message: "empty document", line: null },
    };
  }
  if (documents.length > 1) {
    unsupported.push({ code: "multiple-documents", detail: documents.length + " documents", range: null });
  }
  const rangeOf = createByteRangeReader(text, bytes.byteLength);
  let parseError: { message: string; line: number | null } | null = null;
  for (const error of doc.errors) {
    if (error.code === "DUPLICATE_KEY") {
      unsupported.push({ code: "duplicate-key", detail: error.message, range: null });
    } else if (!parseError) {
      parseError = { message: error.message, line: errorLine(text, error) };
    }
  }
  walk(doc.contents as Node | null, (node) => {
    if (isAlias(node)) {
      unsupported.push({ code: "alias", detail: "yaml alias", range: rangeOf(node) });
    } else {
      const anchor = (node as { anchor?: string }).anchor;
      if (typeof anchor === "string" && anchor.length > 0) {
        unsupported.push({ code: "anchor", detail: "yaml anchor &" + anchor, range: rangeOf(node) });
      }
    }
    const tag = (node as { tag?: string }).tag;
    if (typeof tag === "string" && tag.length > 0 && !tag.startsWith("tag:yaml.org,2002:")) {
      unsupported.push({ code: "custom-tag", detail: "tag " + tag, range: rangeOf(node) });
    }
  });
  const root = doc.contents;
  if (!root || !isMap(root)) {
    if (!parseError) parseError = { message: "workflow root must be a mapping", line: null };
    return {
      path,
      sha256,
      bytes: bytes.byteLength,
      name: null,
      triggers: [],
      pullRequestTypes: null,
      defaultWorkingDirectory: null,
      concurrency: null,
      jobs: [],
      unsupported,
      parseError,
    };
  }
  const rootMap = root as YAMLMap;
  const onNode = rootMap.get("on", true) as Node | null;
  const jobsRead = readJobs(rangeOf, rootMap.get("jobs", true) as Node | null);
  return {
    path,
    sha256,
    bytes: bytes.byteLength,
    name: scalarText(rootMap.get("name", true)),
    triggers: readTriggers(onNode),
    pullRequestTypes: readPullRequestTypes(onNode),
    defaultWorkingDirectory: readRunWorkingDirectory(rootMap.get("defaults", true) as Node | null),
    concurrency: readConcurrency(rangeOf, rootMap.get("concurrency", true) as Node | null),
    jobs: jobsRead.jobs,
    unsupported: [...unsupported, ...jobsRead.unsupported],
    parseError,
  };
}
