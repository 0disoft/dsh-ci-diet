import { digestOf, type CanonicalJsonValue } from "../../shared/cdj1.ts";
import { expandMatrix, normalizeName, renderMatrixTemplate } from "./matrix.ts";
import type { WorkflowJob } from "./model.ts";

/** How a job row was tied back to a YAML job key. */
export type JobKeyMatchLevel = "single-job" | "key-equals-name" | "name-literal" | "matrix-expanded";

export interface JobKeyMatch {
  readonly key: string;
  readonly level: JobKeyMatchLevel;
  /** Matrix values that produced the display name, when level is matrix-expanded. */
  readonly matrix: Readonly<Record<string, CanonicalJsonValue>> | null;
}

const MATRIX_EXPRESSION_ALL = /\$\{\{\s*matrix(?:\.([A-Za-z0-9_.-]+)|\['([A-Za-z0-9_-]+)'\])\s*\}\}/;

/**
 * GitHub renders a nameless matrix job as `key (v1, v2)` in matrix order, so
 * replay that default name after the literal `name:` template.
 */
function defaultMatrixName(
  key: string,
  values: Readonly<Record<string, CanonicalJsonValue>>,
): string | null {
  const parts: string[] = [];
  for (const value of Object.values(values)) {
    if (typeof value === "object" && value !== null) return null;
    parts.push(String(value));
  }
  return normalizeName(key + " (" + parts.join(", ") + ")");
}

/** Render the job name that an Actions row can prove from this declaration. */
export function observedJobName(job: WorkflowJob, matrix: JobKeyMatch["matrix"]): string | null {
  const name = job.displayName === null
    ? matrix === null ? normalizeName(job.key) : defaultMatrixName(job.key, matrix)
    : matrix === null ? normalizeName(job.displayName) : renderMatrixTemplate(job.displayName, matrix);
  return name === null || name === "" || name.includes("${{") ? null : name;
}

/** A job-wide edit must have a determinate set of distinguishable legs. */
export function unresolvedMatrix(job: WorkflowJob): boolean {
  if (job.matrix === null) return false;
  const rows = expandMatrix(job.matrix);
  if (!rows?.length) return true;
  const names = new Set(rows.map(row => observedJobName(job, row)));
  return names.has(null) || names.size !== rows.length;
}

interface JobKeyIndex {
  /** Present only for a single job without a matrix. */
  readonly singleJob: JobKeyMatch | null;
  // A null value records that two different jobs, or two matrix legs of one
  // job, render the same display name; the match is then unknowable.
  readonly byKey: ReadonlyMap<string, JobKeyMatch | null>;
  readonly byName: ReadonlyMap<string, JobKeyMatch | null>;
  readonly byMatrixName: ReadonlyMap<string, JobKeyMatch | null>;
}

/** Workflow job arrays are immutable after parsing, so each array is indexed once. */
const JOB_KEY_INDEX = new WeakMap<readonly WorkflowJob[], JobKeyIndex>();

function matrixSignature(matrix: Readonly<Record<string, CanonicalJsonValue>> | null): string {
  if (matrix === null) return "";
  return Object.keys(matrix).sort().map((name) => name + "=" + JSON.stringify(matrix[name])).join("&");
}

/** First match wins only when it is the same match; anything else becomes ambiguous. */
function remember(
  map: Map<string, JobKeyMatch | null>,
  name: string,
  match: JobKeyMatch,
): void {
  const current = map.get(name);
  if (current === undefined) {
    map.set(name, match);
    return;
  }
  if (current === null) return;
  if (current.key !== match.key || matrixSignature(current.matrix) !== matrixSignature(match.matrix)) {
    map.set(name, null);
  }
}

function buildJobKeyIndex(jobs: readonly WorkflowJob[]): JobKeyIndex {
  const first = jobs[0];
  // A single job without a matrix has exactly one possible key. A single job
  // with a matrix must still prove the leg, so its distinct values never merge
  // into one cohort (rules.md: samples share the matrix).
  const singleJob =
    jobs.length === 1 && first !== undefined && first.matrix === null
      ? { key: first.key, level: "single-job" as const, matrix: null }
      : null;
  const byKey = new Map<string, JobKeyMatch | null>();
  const byName = new Map<string, JobKeyMatch | null>();
  const byMatrixName = new Map<string, JobKeyMatch | null>();
  for (const job of jobs) {
    remember(byKey, normalizeName(job.key), { key: job.key, level: "key-equals-name", matrix: null });
    // All name indexes share one expansion, including the include/exclude work.
    const combinations = job.matrix === null ? null : expandMatrix(job.matrix);
    if (job.displayName !== null) {
      const name = normalizeName(job.displayName);
      if (job.matrix === null || combinations === null || MATRIX_EXPRESSION_ALL.test(job.displayName)) {
        // Matrix templates expand to per-leg names below. A literal name on a
        // matrix job is one name shared by every leg, so each combination is a
        // distinct candidate until the leg itself is known.
        remember(byName, name, { key: job.key, level: "name-literal", matrix: null });
      } else {
        for (const values of combinations) {
          remember(byName, name, { key: job.key, level: "name-literal", matrix: values });
        }
      }
    }
    if (combinations === null) continue;
    if (job.displayName !== null && MATRIX_EXPRESSION_ALL.test(job.displayName)) {
      for (const values of combinations) {
        const rendered = renderMatrixTemplate(job.displayName, values);
        if (rendered === null) continue;
        remember(byMatrixName, rendered, { key: job.key, level: "matrix-expanded", matrix: values });
      }
    }
    for (const values of combinations) {
      const rendered = defaultMatrixName(job.key, values);
      if (rendered === null) continue;
      remember(byMatrixName, rendered, { key: job.key, level: "matrix-expanded", matrix: values });
    }
  }
  return { singleJob, byKey, byName, byMatrixName };
}

/**
 * Recover the YAML job key behind a job row's display name.
 *
 * The GitHub jobs API exposes the rendered `name:` (or the job key when the
 * job has no name), so attribution has to replay GitHub's name rendering for
 * literal matrix expansions. Computed matrices are never guessed.
 */
export function recoverJobKey(displayName: string, jobs: readonly WorkflowJob[]): JobKeyMatch | null {
  if (jobs.length === 0) return null;
  let index = JOB_KEY_INDEX.get(jobs);
  if (index === undefined) {
    index = buildJobKeyIndex(jobs);
    JOB_KEY_INDEX.set(jobs, index);
  }
  if (index.singleJob !== null) return index.singleJob;
  const name = normalizeName(displayName);
  const candidates: JobKeyMatch[] = [];
  for (const map of [index.byKey, index.byName, index.byMatrixName]) {
    const candidate = map.get(name);
    if (candidate === undefined) continue;
    // Any level that cannot name a single job or leg makes the whole row
    // unknowable: the levels are alternative renderings of one run name.
    if (candidate === null) return null;
    if (candidates.some((known) => known.key === candidate.key && matrixSignature(known.matrix) === matrixSignature(candidate.matrix))) continue;
    candidates.push(candidate);
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

export function jobInstanceKey(jobKey: string, matrix: JobKeyMatch["matrix"]): string {
  return matrix === null ? jobKey : jobKey + ":" + digestOf(matrix);
}
