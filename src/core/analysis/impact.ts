import { auditChanges } from "./regression.ts";
import type { PatchStore } from "../patch/store.ts";
import type { ChangeEffect } from "./change-effect.ts";
import type { AppliedChange } from "../contracts/schema.ts";
import type { simulateJobs } from "./simulate.ts";
import { scenarioJobs } from "./simulate.ts";
import { jobKeyOf } from "../workflow/edit-path.ts";
import { timingTopologyKey } from "./critical-work.ts";
import { parseUsageTotal, usageDecimal } from "../billing/decimal.ts";
import type { BillingReconciliation } from "../billing/reconcile.ts";

export type Forecast = ReturnType<typeof simulateJobs> & {
  version: 1;
  bindingId: string;
  generatedAt: string;
  through: string;
};

export function compareForecast(
  f: Forecast,
  change: AppliedChange,
  effect: ChangeEffect,
  targets: string[],
) {
  const selection = effect.verified;
  const scope = selection?.transition.scope;
  const generated = Date.parse(f.generatedAt);
  const keys = scenarioJobs({ jobs: f.changes }).map((c) => c.caller?.split("/")[0] ?? c.job);
  if (
    f.version !== 1 ||
    f.bindingId !== change.bindingId ||
    f.workflow !== change.workflowPath ||
    !(Date.parse(f.through) <= generated && generated < Date.parse(change.updatedAt)) ||
    !targets.length ||
    keys.some((k) => !targets.includes(k)) ||
    targets.some((k) => !keys.includes(k)) ||
    !selection ||
    !scope ||
    effect.changeId !== change.changeId ||
    selection.transition.planDigest !== change.planDigest ||
    effect.comparisonStatus !== "verified-transition" ||
    effect.confidence.reason ||
    effect.confidence.environmentMatchRate !== 1 ||
    effect.observedMedianReductionSeconds === null
  )
    throw new Error("FORECAST_SCOPE_OR_EVIDENCE_MISMATCH");
  const graphs = effect.before.runs
    .filter((r) => effect.before.timingRunIds.includes(r.id))
    .map((r) => r.observation?.timing?.graph);
  const matches = f.scenarios.filter(
    (s) =>
      s.workflowHash === change.before.hash &&
      s.jobDigest === selection.jobDigest &&
      s.branch === scope.branch &&
      s.event === scope.event &&
      s.pullRequest === scope.pullRequest &&
      s.baseBranch === scope.baseBranch &&
      graphs.length &&
      graphs.every((g) => g && timingTopologyKey(g) === s.topology),
  );
  const predicted = matches[0]?.runnerReductionSeconds;
  if (
    matches.length !== 1 ||
    typeof predicted !== "number" ||
    !Number.isFinite(predicted) ||
    predicted < 0
  )
    throw new Error("FORECAST_ENVIRONMENT_MISMATCH");
  return {
    changeId: change.changeId,
    predictedRunnerSeconds: predicted,
    observedRunnerSeconds: effect.observedMedianReductionSeconds,
    errorSeconds: effect.observedMedianReductionSeconds - predicted,
    source: "user-provided forecast",
  };
}

export function billingBreakdown(record: BillingReconciliation) {
  const skus = new Map<string, { minutes: bigint; net: bigint; discount: bigint }>();
  for (const bucket of record.buckets) {
    if (bucket.status !== "compared" || !bucket.source) continue;
    const group = skus.get(bucket.sku) ?? { minutes: 0n, net: 0n, discount: 0n };
    group.minutes += parseUsageTotal(bucket.source.quantityMinutes);
    group.net += parseUsageTotal(bucket.source.netUsd);
    group.discount += parseUsageTotal(bucket.source.discountUsd);
    skus.set(bucket.sku, group);
  }
  return {
    scope: record.scope,
    matched: record.source.matched,
    unmatched: record.source.unmatched,
    inconsistentRows: record.source.amountMismatchLines.length,
    modeledListSavings: record.model?.reportListSavingsUsd ?? null,
    skus: [...skus].map(([sku, g]) => ({
      sku,
      minutes: usageDecimal(g.minutes),
      netUsd: usageDecimal(g.net),
      discountUsd: usageDecimal(g.discount),
    })),
  };
}

export function impact(
  store: PatchStore,
  paths: readonly string[],
  maxBytes: number,
  now: Date,
  period: "monthly" | "quarterly",
  options: { reconciliation?: string; forecast?: Forecast; changeId?: string } = {},
) {
  const start = now.getTime() - (period === "monthly" ? 30 : 90) * 86400000;
  const seen = new Set<string>(),
    gaps: string[] = [];
  const repositories = paths.flatMap((path) => {
    const binding = store.reports.findReportBindingByRoot(path);
    if (!binding) {
      gaps.push("MISSING_BINDING");
      return [];
    }
    const id = binding.bindingId;
    const name = binding.repositoryFullName;
    const key = /^[1-9]\d*$/.test(binding.repositoryId)
      ? binding.repositoryId
      : /^[^/]+\/[^/]+$/.test(name) && !name.startsWith("local/")
        ? name.toLowerCase()
        : id;
    if (seen.has(key)) {
      gaps.push("DUPLICATE_CHECKOUT");
      return [];
    }
    seen.add(key);
    const changes = auditChanges(store, id, path, maxBytes, true)
      .filter((c) => Date.parse(c.appliedAt) >= start && Date.parse(c.appliedAt) <= now.getTime())
      .map((c) => {
        const measurement = store.readMeasurement(c.changeId);
        return {
          ...c,
          observedMedianSeconds:
            measurement?.effect.comparisonStatus === "verified-transition"
              ? measurement.effect.observedMedianReductionSeconds
              : null,
        };
      });
    return [{ repository: name, bindingId: id, changes }];
  });
  const rows = repositories.flatMap((r) => r.changes);
  const count = (match: (row: (typeof rows)[number]) => boolean) => rows.filter(match).length;
  const rate = (n: number) => (rows.length ? n / rows.length : null);
  const maintained = count((c) => c.state === "maintained"),
    measured = count((c) => !!c.measuredAt);
  const regressions = count((c) => c.outcome === "slower" || c.timing?.degraded === true);
  let forecast = null;
  if (options.forecast || options.changeId) {
    if (
      !options.forecast ||
      !options.changeId ||
      !rows.some((r) => r.changeId === options.changeId)
    )
      throw new Error("FORECAST_AND_IN_PERIOD_CHANGE_REQUIRED");
    const change = store.readChange(options.changeId);
    const effect = change && store.readMeasurement(change.changeId, change)?.effect;
    const plan = change && store.readPlan(change.planId)?.plan;
    if (!change || !effect || !plan || plan.planDigest !== change.planDigest)
      throw new Error("MEASURED_PLAN_REQUIRED");
    forecast = compareForecast(
      options.forecast,
      change,
      effect,
      plan.payload.edits.map(jobKeyOf).filter((k): k is string => !!k),
    );
  }
  let billing = null;
  if (options.reconciliation) {
    const record = store.billing.read(options.reconciliation);
    if (!record) throw new Error("BILLING_RECORD_REQUIRED");
    const names = repositories.map((r) => r.repository.toLowerCase()).sort();
    if ("model" in record) {
      if (names.length !== 1 || record.scope.repository !== names[0])
        throw new Error("BILLING_SCOPE_MISMATCH");
      billing = billingBreakdown(record);
    } else {
      if (
        JSON.stringify(names) !==
        JSON.stringify(record.after.repositories.map((r) => r.repository).sort())
      )
        throw new Error("BILLING_SCOPE_MISMATCH");
      billing = {
        after: record.after.billed,
        before: record.before?.billed,
        comparison: record.comparison,
        from: record.after.from,
        to: record.after.to,
        modeled: record.after.comparedModel,
      };
    }
  }
  return {
    version: 1,
    period,
    from: new Date(start).toISOString(),
    through: now.toISOString(),
    gaps,
    repositories,
    counts: {
      applied: rows.length,
      maintained,
      measured,
      regressions,
      improved: count((c) => c.state === "maintained" && c.outcome === "improved" && !c.review),
    },
    rates: {
      maintained: rate(maintained),
      measured: rate(measured),
      regressions: rate(regressions),
    },
    forecast,
    billing,
    verifiedCausalSavings: false,
  };
}
