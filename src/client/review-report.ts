import type { MonthlyUsage } from "../shared/monthly-usage.ts";
import { convertedUsd, rateNote, type Currency } from "../shared/currency.ts";
import { RUNNER_COST } from "../shared/runner-cost.ts";
import { nextAction } from "../shared/next-action.ts";
import * as React from "react";
import type { ReviewFinding, ReviewMetric, ReviewReport } from "./review.ts";

type Translate = (key: string, params?: Record<string, string | number>) => string;
export const SUMMARY_METRICS: readonly string[] = ["observedRunnerSeconds", "candidateRemovableSeconds", "listPriceUsd", "estimatedMarginalUsd"];
export const METRIC_KEYS = [
  "observedRunnerSeconds",
  "candidateRemovableSeconds",
  "modeledRoundedMinutes",
  "listPriceUsd",
  "estimatedMarginalUsd",
  "actualBilledUsd",
  "queueSeconds",
  "executionSpanSeconds",
  "criticalPathWorkSeconds",
  "estimatedUserWaitReductionSeconds",
] as const;
const COVERAGE_KEYS = [
  "history",
  "workflowDefinitions",
  "changedFiles",
  "protectionRules",
  "retentionPolicy",
] as const;

function metricValue(metric: ReviewMetric | null | undefined, key: string, t: Translate): string {
  if (key === "estimatedMarginalUsd" && metric?.status === "unknown" && metric.reason === "BILLING_ESTIMATE_UNCONFIGURED") {
    return t("metric.allowanceUnknown");
  }
  if (metric === undefined || metric === null || metric.status !== "known" || metric.value === null) {
    return t("metric.noValue");
  }
  const unit = key === "modeledRoundedMinutes"
    ? t("unit.minutes")
    : key === "listPriceUsd" || key === "estimatedMarginalUsd" || key === "actualBilledUsd"
      ? t("unit.usd")
      : t("unit.seconds");
  return String(metric.value) + " " + unit;
}

function metricStatusKey(metric: ReviewMetric | null | undefined): "metric.known" | "metric.unknown" | "metric.notApplicable" {
  if (metric?.status === "known") return "metric.known";
  if (metric?.status === "not_applicable") return "metric.notApplicable";
  return "metric.unknown";
}

function coverageStatusKey(status: string): "status.complete" | "status.partial" | "status.unavailable" {
  if (status === "complete") return "status.complete";
  if (status === "partial") return "status.partial";
  return "status.unavailable";
}

export function metricCard(metricKey: string, metric: ReviewMetric | null | undefined, t: Translate, currency: Currency): unknown {
  const statusKey = metricStatusKey(metric);
  const local = metricKey.endsWith("Usd") && metric?.status === "known"
    ? convertedUsd(String(metric.value), currency, t("currency.locale")) : "";
  const category = Object.entries(RUNNER_COST).find(([, basis]) => basis === metric?.basis)?.[0];
  return React.createElement(
    "div",
    { key: metricKey, className: "ci-diet-review-metric" },
    React.createElement(
      "div",
      { className: "ci-diet-review-metric-head" },
      React.createElement("span", { className: "ci-diet-label" }, t("metric." + metricKey)),
      React.createElement("span", { className: "ci-diet-review-badge status-" + (metric?.status ?? "unknown") }, t(statusKey)),
    ),
    React.createElement("div", { className: "ci-diet-review-metric-value" }, metricValue(metric, metricKey, t)),
    local ? React.createElement("div", { className: "ci-diet-label" }, local) : null,
    React.createElement(
      "div",
      { className: "ci-diet-review-metric-detail" },
      React.createElement("span", null, t("metric.basis") + ": " + (category ? t("cost." + category) : metric?.basis || t("metric.none"))),
      category || metric?.reason === "BILLING_ESTIMATE_UNCONFIGURED" ? null : React.createElement("span", null, t("metric.reason") + ": " + (metric?.reason || t("metric.none"))),
    ),
  );
}

export function overview(report: ReviewReport, count: number, top: string | undefined, onCandidates: () => void, t: Translate, currency: Currency, usage?: MonthlyUsage) {
  const gaps = COVERAGE_KEYS
    .map((key) => ({ key, dimension: report.coverage[key] }))
    .filter((entry) => entry.dimension.status !== "complete");
  const coverage = gaps.length === 0
    ? React.createElement("p", { className: "ci-diet-group-desc" }, t("coverage.complete"))
    : gaps.map(({ key, dimension }) => React.createElement(
        "div",
        { key, className: "ci-diet-review-gap" },
        React.createElement(
          "div",
          { className: "ci-diet-review-gap-head" },
          React.createElement("span", { className: "ci-diet-label" }, t("coverage." + key)),
          React.createElement("span", { className: "ci-diet-review-badge" }, t(coverageStatusKey(dimension.status))),
        ),
        dimension.reasons.length === 0
          ? React.createElement("span", { className: "ci-diet-group-desc" }, t("coverage.noReason"))
          : React.createElement(
              "ul",
              { className: "ci-diet-review-reasons" },
              dimension.reasons.map((reason, index) => React.createElement("li", { key: index }, reason)),
            ),
      ));
  return React.createElement("div", { className: "ci-diet-overview" },
    React.createElement("button", { type: "button", className: "ci-diet-discard", onClick: onCandidates },
      t("view.candidates") + " · " + count),
    top ? React.createElement("p", { className: "ci-diet-group-desc" }, t("view.ranked") + " · " + top) : null,
    React.createElement("h3", { className: "ci-diet-review-subhead" }, t("coverage.title")),
    coverage,
    React.createElement("code", null, "→ " + nextAction(report.coverage, report.mode !== "static", count)),
    React.createElement("h3", { className: "ci-diet-review-subhead" }, t("metrics.title")),
    currency !== "USD" && (usage?.status === "available" || METRIC_KEYS.some(key => key.endsWith("Usd") && report.metrics[key]?.status === "known"))
      ? React.createElement("p", { className: "ci-diet-group-desc" }, rateNote(currency, t("currency.locale"))) : null,
    React.createElement(
      "div",
      { className: "ci-diet-review-metrics" },
      METRIC_KEYS.filter(key => report.mode !== "history" || !SUMMARY_METRICS.includes(key)).map((key) => metricCard(key, report.metrics[key], t, currency)),
    ),
  );
}

export function candidateGroups(candidates: { controls: unknown; visible: ReviewFinding[] }, hiddenCount: number,
  showHidden: boolean, toggle: () => void, total: number, render: (finding: ReviewFinding, index: number) => unknown, t: Translate) {
  const ranked = candidates.visible.filter(f => f.priority?.score != null);
  const other = candidates.visible.filter(f => f.priority?.score == null);
  return React.createElement("div", { className: "ci-diet-candidates" },
    candidates.controls,
    hiddenCount === 0 ? null : React.createElement("button", { type: "button", className: "ci-diet-discard",
      onClick: toggle, "aria-pressed": showHidden }, t("review.showHidden", { count: hiddenCount })),
    candidates.visible.length === 0 ? React.createElement("p", null, t(total ? "view.empty" : "findings.empty")) : null,
    ranked.length ? React.createElement("h3", { className: "ci-diet-review-subhead" }, t("view.ranked")) : null,
    ranked.map(render),
    other.length ? React.createElement("h3", { className: "ci-diet-review-subhead" }, t("view.other")) : null,
    other.map(render),
  );
}
