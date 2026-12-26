import { usageScope as repositoryScope } from "./usage-cache.ts";
import { historyIdentity, matchesHistoryIdentity } from "../analysis/report-id.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { loadPricingSnapshot } from "../data/index.ts";
import type { HistoryJob } from "../history/model.ts";
import { parseHistoryInstant } from "../history/window.ts";
import type { HistoryEvidence } from "../report/store.ts";
import { jobScenario } from "../savings/intervals.ts";
import { ENGINE_VERSION } from "../version.ts";
import { costAtRate, usageDecimal, wholeMinutes } from "./decimal.ts";
import { billingDayOf, repositorySlug, type BillingAccount, type GithubUsage, type UsageRow } from "./github-usage.ts";

const DAY = 86_400_000;
const SKU_NAMES = new Map([
  ["actions_linux", "actions_linux"],
  ["actions_linux_arm", "actions_linux_arm"],
  ["actions_linux_slim", "actions_linux_slim"],
  ["actions_macos", "actions_macos"],
  ["actions_windows", "actions_windows"],
  ["actions_windows_arm", "actions_windows_arm"],
]);

interface BillingScope {
  readonly account: BillingAccount;
  readonly repository: string;
  readonly from: string;
  readonly to: string;
}

interface Amounts {
  rows: number;
  gross: bigint;
  discount: bigint;
  net: bigint;
}

interface ScopeKey {
  readonly date: string;
  readonly sku: string;
}

interface ObservedUsage extends ScopeKey {
  readonly amounts: Amounts;
  quantity: bigint;
}

interface ModeledUsage extends ScopeKey {
  jobs: number;
  baselineMinutes: number;
  scenarioMinutes: number;
}

function utcStart(day: string): number {
  return Date.parse(day + "T00:00:00Z");
}

function emptyAmounts(): Amounts {
  return { rows: 0, gross: 0n, discount: 0n, net: 0n };
}

function addAmounts(total: Amounts, amounts: Omit<Amounts, "rows">, rows = 1): void {
  total.rows += rows;
  total.gross += amounts.gross;
  total.discount += amounts.discount;
  total.net += amounts.net;
}

function displayAmounts(amounts: Amounts) {
  return { rows: amounts.rows, grossUsd: usageDecimal(amounts.gross),
    discountUsd: usageDecimal(amounts.discount), netUsd: usageDecimal(amounts.net) };
}

function normalizedName(value: string): string {
  return value.toLowerCase().replace(/[-\s]+/g, "_");
}

function runnerSku(value: string): string | undefined {
  return SKU_NAMES.get(normalizedName(value).replace(/_runners?$/, ""));
}

/** A repo slug or its organization must corroborate the declared account scope. */
export function usageRepository(row: UsageRow, scope: Omit<BillingScope, "repository">): { slug: string } | string {
  if (!["actions", "github_actions"].includes(normalizedName(row.product))) return "OTHER_PRODUCT";
  if (row.date < scope.from || row.date > scope.to) return "OUTSIDE_DATE_RANGE";
  if (row.repository === "") return "REPOSITORY_MISSING";
  const organization = row.organization.toLowerCase();
  const fallbackOwner = scope.account.kind !== "enterprise" ? scope.account.name : "";
  const slug = repositorySlug(row.repository.includes("/") ? row.repository : (organization || fallbackOwner) + "/" + row.repository);
  if (slug === null) return "REPOSITORY_UNRESOLVED";
  const owner = slug.split("/")[0]!;
  if (organization !== "" && organization !== owner) return "REPOSITORY_OWNER_MISMATCH";
  if (scope.account.kind === "enterprise" ? organization === "" : owner !== scope.account.name) return "ACCOUNT_SCOPE_UNVERIFIED";
  return { slug };
}

function usageScope(row: UsageRow, scope: BillingScope): ScopeKey | string {
  const target = usageRepository(row, scope);
  if (typeof target === "string") return target;
  if (target.slug !== scope.repository) return "OTHER_REPOSITORY";
  if (!["minute", "minutes", "machine_minute", "machine_minutes"].includes(normalizedName(row.unit))) return "UNIT_UNSUPPORTED";
  const sku = runnerSku(row.sku);
  if (sku === undefined) return "SKU_UNSUPPORTED";
  return { date: row.date, sku };
}

function daySku({ date, sku }: ScopeKey): string {
  return date + "/" + sku;
}

function modelEvidence(evidence: HistoryEvidence | null, repository: string) {
  if (evidence === null) return null;
  const { binding, report, history } = evidence;
  const identity = historyIdentity(history);
  if (report.provenance !== "observed" || binding.bindingId !== report.bindingId
    || binding.repositoryFullName.toLowerCase() !== repository || history.repositoryFullName.toLowerCase() !== repository
    || !matchesHistoryIdentity(report, identity)
    || Date.parse(report.coverage.requestedFrom) !== Date.parse(history.requestedFrom)
    || Date.parse(report.coverage.requestedTo) !== Date.parse(history.requestedTo)) throw new Error("BILLING_MODEL_SCOPE_MISMATCH");
  const pricing = loadPricingSnapshot(JSON.stringify(report.pricingSnapshot));
  const collection = history.collectionScope;
  const complete = history.coverage.history.status === "complete" && report.coverage.history.status === "complete"
    && !history.missingScopes.some((scope) => scope.family === "jobs")
    && collection?.source === "github-actions" && collection.runTimeField === "created_at"
    && collection.workflows === "all" && collection.events === "all" && collection.attempts === "all";
  return { report, history, complete, rates: new Map<string, number>(pricing.rows.map(({ sku, usdPerMinuteMicro }) => [sku, usdPerMinuteMicro])) };
}

function modelUsage(model: ReturnType<typeof modelEvidence>, scope: BillingScope) {
  const modeled = new Map<string, ModeledUsage>();
  const blockedDays = new Set<string>();
  const excluded = new Map<string, number>();
  const exclude = (reason: string) => excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
  const dayStatus = (date: string): string | null => {
    if (model === null) return "MODEL_EVIDENCE_UNAVAILABLE";
    if (!model.complete) return "MODEL_COLLECTION_UNVERIFIED";
    const start = utcStart(date);
    if (start < Date.parse(model.history.requestedFrom) || start + DAY - 1000 > Date.parse(model.history.requestedTo)) return "MODEL_DAY_NOT_FULLY_COVERED";
    return null;
  };
  if (model === null || !model.complete) return { modeled, blockedDays, excluded, dayStatus };
  const observations = new Map<string, HistoryJob | null>();
  for (const run of model.history.runs) for (const job of run.jobs) {
    if (observations.has(job.jobId)) observations.set(job.jobId, null);
    else observations.set(job.jobId, job);
  }
  for (const job of model.report.normalizedInputs.jobs) {
    if (job.durationMillis === 0) continue;
    const observation = observations.get(job.jobId);
    if (observation == null || observation.durationMillis !== job.durationMillis) {
      exclude("MODEL_JOB_UNVERIFIED");
      continue;
    }
    const sku = job.sku.status === "known" ? job.sku.value : null;
    if (typeof sku !== "string" || sku !== observation.sku || !SKU_NAMES.has(sku)) {
      exclude("MODEL_SKU_UNVERIFIED");
      continue;
    }
    const start = parseHistoryInstant(observation.startedAt);
    const end = observation.completedAt === null ? null : parseHistoryInstant(observation.completedAt);
    if (start === null || end === null || Date.parse(end) - Date.parse(start) !== job.durationMillis) {
      exclude("MODEL_JOB_TIMESTAMPS_UNVERIFIED");
      continue;
    }
    // The completion instant is excluded from the job's elapsed time.
    const date = start.slice(0, 10), endDay = new Date(Date.parse(end) - 1).toISOString().slice(0, 10);
    if (endDay < scope.from || date > scope.to) continue;
    if (date !== endDay) {
      exclude("MODEL_JOB_CROSSES_UTC_DAY");
      // A single uninterrupted job can span several days. Block only its SKU
      // and the requested days it touches, without allocating it across them.
      for (let cursor = Math.max(utcStart(date), utcStart(scope.from));
        cursor <= Math.min(utcStart(endDay), utcStart(scope.to)); cursor += DAY) {
        blockedDays.add(daySku({ date: new Date(cursor).toISOString().slice(0, 10), sku }));
      }
      continue;
    }
    if (dayStatus(date) !== null) {
      exclude("MODEL_DAY_NOT_FULLY_COVERED");
      continue;
    }
    const key = daySku({ date, sku });
    const group = modeled.get(key) ?? { date, sku, jobs: 0, baselineMinutes: 0, scenarioMinutes: 0 };
    const scenario = jobScenario(job.durationMillis, job.removals);
    group.jobs++;
    group.baselineMinutes += scenario.baselineMinutes;
    group.scenarioMinutes += scenario.scenarioMinutes;
    if (!Number.isSafeInteger(group.baselineMinutes) || !Number.isSafeInteger(group.scenarioMinutes)) throw new Error("BILLING_MODEL_MINUTES_OUT_OF_RANGE");
    modeled.set(key, group);
  }
  return { modeled, blockedDays, excluded, dayStatus };
}

function displayModel(group: ModeledUsage, rate: number | undefined) {
  return { jobs: group.jobs, baselineMinutes: group.baselineMinutes, scenarioMinutes: group.scenarioMinutes,
    baselineListUsd: rate === undefined ? null : costAtRate(group.baselineMinutes, rate),
    estimatedListSavingsUsd: rate === undefined ? null : costAtRate(group.baselineMinutes - group.scenarioMinutes, rate) };
}

export function billingReconciliationId(value: object): string {
  return "billing_" + digestOf(value).slice("sha256:".length);
}

export function reconcileGithubUsage(usage: GithubUsage, scope: BillingScope, evidence: HistoryEvidence | null) {
  const from = billingDayOf(scope.from), to = billingDayOf(scope.to);
  if (from === null || to === null || from > to || utcStart(to) - utcStart(from) >= 366 * DAY) throw new Error("BILLING_DATE_RANGE");
  const repository = repositorySlug(scope.repository);
  if (repository === null || repository !== scope.repository) throw new Error("BILLING_REPOSITORY");
  if (scope.account.kind !== "enterprise" && repository.split("/")[0] !== scope.account.name) throw new Error("BILLING_ACCOUNT_REPOSITORY_MISMATCH");
  const model = modelEvidence(evidence, repository);
  const { modeled, blockedDays, excluded: modelExclusions, dayStatus } = modelUsage(model, scope);
  const total = emptyAmounts(), matched = emptyAmounts(), unmatched = emptyAmounts(), inScope = emptyAmounts();
  const excluded = new Map<string, { amounts: Amounts; sourceLines: number[] }>();
  const observed = new Map<string, ObservedUsage>();
  const amountMismatchLines: number[] = [];
  for (const row of usage.rows) {
    addAmounts(total, row);
    if (row.gross - row.discount !== row.net) amountMismatchLines.push(row.line);
    const outcome = usageScope(row, scope);
    if (typeof outcome === "string") {
      const group = excluded.get(outcome) ?? { amounts: emptyAmounts(), sourceLines: [] };
      addAmounts(group.amounts, row);
      group.sourceLines.push(row.line);
      excluded.set(outcome, group);
      continue;
    }
    const key = daySku(outcome);
    const group = observed.get(key) ?? { ...outcome, amounts: emptyAmounts(), quantity: 0n };
    addAmounts(group.amounts, row);
    addAmounts(inScope, row);
    group.quantity += row.quantity;
    observed.set(key, group);
  }
  const buckets = [...new Set([...observed.keys(), ...modeled.keys()])].sort().map((key) => {
    const source = observed.get(key), modeledRow = modeled.get(key);
    const { date, sku } = (source ?? modeledRow)!;
    const reason = source === undefined ? "NO_SOURCE_USAGE"
      : dayStatus(date) ?? (blockedDays.has(key) ? "MODEL_JOB_CROSSES_UTC_DAY" : modeledRow === undefined ? "NO_OBSERVED_MODEL_USAGE" : null);
    const comparable = reason === null;
    if (source !== undefined) addAmounts(comparable ? matched : unmatched, source.amounts, source.amounts.rows);
    return { account: scope.account, repository, date, sku, unit: "minutes" as const,
      status: comparable ? "compared" as const : source === undefined ? "model-only" as const : "source-only" as const, reason,
      source: source === undefined ? null : { quantityMinutes: usageDecimal(source.quantity), ...displayAmounts(source.amounts) },
      model: modeledRow === undefined ? null : displayModel(modeledRow, model?.rates.get(sku)),
      reportedMinusModeledMinutes: comparable ? usageDecimal(source!.quantity - wholeMinutes(modeledRow!.baselineMinutes)) : null };
  });
  const identity = model?.history.repositoryOwnerId ? repositoryScope(model.history) : null;
  const result = {
    schemaVersion: 1 as const, engineVersion: ENGINE_VERSION,
    scope: { ...scope, dateTimezone: "UTC" as const },
    source: {
      kind: "github-metered-usage-csv" as const, sha256: usage.sha256, currency: "USD" as const,
      accountEvidence: "declared-by-importer" as const,
      total: displayAmounts(total), inScope: displayAmounts(inScope), matched: displayAmounts(matched), unmatched: displayAmounts(unmatched),
      excluded: [...excluded].sort(([left], [right]) => left.localeCompare(right)).map(([reason, group]) =>
        ({ reason, ...displayAmounts(group.amounts), sourceLines: group.sourceLines })),
      amountMismatchLines,
    },
    model: model === null ? null : {
      ...(identity ? { repositoryScopeId: digestOf(identity) } : {}),
      reportId: model.report.reportId, historyWindow: { from: model.history.requestedFrom, to: model.history.requestedTo },
      pricingSnapshotId: model.report.pricingSnapshot.pricingSnapshotId, pricingSnapshotHash: model.report.pricingSnapshot.contentHash,
      scopeBasis: "jobs from runs selected by creation time" as const,
      reportListSavingsUsd: model.report.metrics.listPriceUsd,
      excluded: [...modelExclusions].sort(([left], [right]) => left.localeCompare(right)).map(([reason, jobs]) => ({ reason, jobs })),
    },
    buckets,
  };
  return { ...result, reconciliationId: billingReconciliationId(result) };
}

export type BillingReconciliation = ReturnType<typeof reconcileGithubUsage>;
