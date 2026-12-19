import { allocateCredit } from "./allocation.ts";
import type { PatchStore } from "../patch/store.ts";
import type { PortfolioCollection, PortfolioRow } from "../portfolio/store.ts";
import { sameHistoryWindow } from "../history/window.ts";
import { ENGINE_VERSION } from "../version.ts";
import { parseUsageTotal, usageDecimal } from "./decimal.ts";
import type { BillingAccount, GithubUsage, UsageRow } from "./github-usage.ts";
import { billingReconciliationId, reconcileGithubUsage, usageRepository } from "./reconcile.ts";

const DAY = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
type Reader = Pick<PatchStore, "readRetainedHistoryEvidence" | "changesForBinding" | "readMeasurement">;

function period(reader: Reader, usage: GithubUsage, account: BillingAccount, collection: PortfolioCollection, included?: bigint) {
  const start = Math.ceil(Date.parse(collection.window.from) / DAY) * DAY;
  const end = Math.floor((Date.parse(collection.window.to) + 1000) / DAY) * DAY;
  if (start >= end) throw new Error("BILLING_FULL_UTC_DAY_REQUIRED");
  const scope = { account, from: day(start), to: day(end - DAY) };
  const targets = new Map<string, PortfolioRow>();
  let unidentified = 0;
  for (const row of collection.rows) {
    if (row.state === "duplicate") continue;
    if (!row.repository) { unidentified++; continue; }
    const name = row.repository.toLowerCase();
    if (account.kind !== "enterprise" && name.split("/")[0] !== account.name) throw new Error("BILLING_ACCOUNT_REPOSITORY_MISMATCH");
    if (!targets.has(name) || row.state === "complete") targets.set(name, row);
  }
  const groups = new Map<string, UsageRow[]>();
  const exclusions = new Map<string, { rows: number; net: bigint }>();
  function exclude(reason: string, rows: number, net: bigint) {
    const group = exclusions.get(reason) ?? { rows: 0, net: 0n };
    group.rows += rows;
    group.net += net;
    exclusions.set(reason, group);
  }
  for (const row of usage.rows) {
    const target = usageRepository(row, scope);
    if (typeof target === "string" || !targets.has(target.slug)) {
      exclude(typeof target === "string" ? target : "OTHER_REPOSITORY", 1, row.net);
      continue;
    }
    const group = groups.get(target.slug) ?? [];
    group.push(row);
    groups.set(target.slug, group);
  }
  let net = 0n, discount = 0n, gross = 0n, matched = 0n, sourceRows = 0, modeled = 0n, savings = 0n, priced = 0;
  const repositories = [...targets].sort(([a], [b]) => a.localeCompare(b)).map(([repository, row]) => {
    const evidence = row.bindingId && row.candidate && sameHistoryWindow(row.candidate.window, collection.window)
      ? reader.readRetainedHistoryEvidence(row.bindingId, row.candidate) : null;
    const rows = groups.get(repository) ?? [];
    const { source, model, buckets } = reconcileGithubUsage({ sha256: usage.sha256, rows }, { ...scope, repository }, evidence);
    for (const item of source.excluded) exclude(item.reason, item.rows, parseUsageTotal(item.netUsd));
    for (const bucket of buckets) {
      if (bucket.status !== "compared" || bucket.model?.baselineListUsd == null || bucket.model.estimatedListSavingsUsd === null) continue;
      priced++;
      modeled += parseUsageTotal(bucket.model.baselineListUsd);
      savings += parseUsageTotal(bucket.model.estimatedListSavingsUsd);
    }
    sourceRows += source.inScope.rows;
    net += parseUsageTotal(source.inScope.netUsd);
    gross += parseUsageTotal(source.inScope.grossUsd);
    discount += parseUsageTotal(source.inScope.discountUsd);
    matched += parseUsageTotal(source.matched.netUsd);
    const measurements = !evidence ? [] : reader.changesForBinding(evidence.binding.bindingId).flatMap(change => {
      const saved = reader.readMeasurement(change.changeId, change);
      if (!saved || Date.parse(saved.measuredAt) < start || Date.parse(saved.measuredAt) >= end) return [];
      const { effect } = saved;
      // Billing IDs use canonical integer-only JSON. Keep fractional seconds as decimals.
      const bounds = effect.confidence.medianReductionInterval;
      const interval = bounds === null ? null : { confidencePercent: 95,
        lowerSeconds: String(bounds.lowerSeconds), upperSeconds: String(bounds.upperSeconds) };
      return [{ changeId: change.changeId, measuredAt: saved.measuredAt, evidence: effect.comparisonStatus,
        observedMedianReductionSeconds: effect.observedMedianReductionSeconds?.toString() ?? null,
        interval, intervalReason: effect.confidence.reason, attributableNetUsd: null }];
    });
    return { repository, repositoryId: evidence?.history.repositoryId ?? null, state: row.state,
      billed: source.inScope, matched: source.matched, unmatched: source.unmatched, amountMismatchLines: source.amountMismatchLines,
      excluded: source.excluded, model, buckets, measurements };
  });
  const allocation = !sourceRows || unidentified || repositories.some(r => !r.billed.rows || r.amountMismatchLines.length)
    ? null : allocateCredit(repositories.map(r => ({ repository: r.repository, grossUsd: r.billed.grossUsd, netUsd: r.billed.netUsd })),
      gross, included ?? discount);
  return { allocation: allocation && { ...allocation, basis: included === undefined ? "reported-discounts" : "scenario-included-usd" },
    collectionId: collection.id, from: scope.from, to: scope.to, days: (end - start) / DAY, unidentified,
    billed: { rows: sourceRows, grossUsd: usageDecimal(gross), discountUsd: usageDecimal(discount), netUsd: usageDecimal(net),
      matchedNetUsd: usageDecimal(matched), unmatchedNetUsd: usageDecimal(net - matched) },
    comparedModel: { pricedBuckets: priced, baselineListUsd: priced ? usageDecimal(modeled) : null,
      estimatedListSavingsUsd: priced ? usageDecimal(savings) : null },
    excluded: [...exclusions].map(([reason, group]) => ({ reason, rows: group.rows, netUsd: usageDecimal(group.net) })),
    repositories };
}

export function reconcilePortfolio(reader: Reader, usage: GithubUsage, account: BillingAccount,
  current: PortfolioCollection, previous?: PortfolioCollection, included?: bigint) {
  const after = period(reader, usage, account, current, included);
  const before = previous ? period(reader, usage, account, previous) : null;
  const blockers = new Set<string>();
  if (before) {
    if (before.days !== after.days || before.to >= after.from) blockers.add("PERIOD_MISMATCH");
    if (before.unidentified || after.unidentified || !after.repositories.length
      || before.repositories.length !== after.repositories.length) blockers.add("REPOSITORY_SCOPE_MISMATCH");
    for (const [i, row] of after.repositories.entries()) {
      const prior = before.repositories[i];
      if (!prior || prior.repository !== row.repository || !row.repositoryId || prior.repositoryId !== row.repositoryId) {
        blockers.add("REPOSITORY_SCOPE_MISMATCH");
        continue;
      }
      for (const entry of [prior, row]) {
        if (!entry.billed.rows) blockers.add("SOURCE_USAGE_MISSING");
        if (entry.amountMismatchLines.length) blockers.add("SOURCE_AMOUNT_MISMATCH");
        if (entry.excluded.length) blockers.add("UNSUPPORTED_USAGE");
      }
    }
  }
  const difference = (key: "netUsd" | "discountUsd") => !before || blockers.size ? null
    : usageDecimal(parseUsageTotal(after.billed[key]) - parseUsageTotal(before.billed[key]));
  const result = { schemaVersion: 1 as const, kind: "portfolio" as const, engineVersion: ENGINE_VERSION,
    account, sha256: usage.sha256, currency: "USD", evidence: "github-metered-usage-csv",
    verifiedCausalSavings: false, before, after, comparison: before ? {
      blockers: [...blockers], netChangeUsd: difference("netUsd"), discountChangeUsd: difference("discountUsd"),
    } : null };
  return { ...result, reconciliationId: billingReconciliationId(result) };
}
