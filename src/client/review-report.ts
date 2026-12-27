import { usageLine, type CsvUsage, type MonthlyUsage } from "../shared/monthly-usage.ts";
import { convertedUsageUsd, convertedUsd, rateNote, type Currency } from "../shared/currency.ts";
import { costPresentation } from "../shared/runner-cost.ts";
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

function metricRow(metricKey: string, metric: ReviewMetric | null | undefined, t: Translate, currency: Currency, note?: string, values?: Record<string, string>): unknown {
  const statusKey = metricStatusKey(metric);
  const local = metricKey.endsWith("Usd") && metric?.status === "known"
    ? convertedUsd(String(metric.value), currency, t("currency.locale")) : "";
  return React.createElement(
    "tr",
    { key: metricKey },
    React.createElement("th", { scope: "row" }, t("metric." + metricKey)),
    React.createElement(
      "td",
      null,
      React.createElement("span", { className: "ci-diet-metric-val" }, metricValue(metric, metricKey, t)),
      local ? React.createElement("span", { className: "ci-diet-metric-local" }, local) : null,
    ),
    React.createElement(
      "td",
      null,
      React.createElement(
        "div",
        { className: "ci-diet-metric-note" },
        React.createElement("span", { className: "ci-diet-review-status status-" + (metric?.status ?? "unknown") }, t(statusKey)),
        React.createElement("span", null, note ? t(note, values) : metric?.basis || metric?.reason || t("metric.none")),
        !note && metric?.reason && metric.basis && !metricKey.endsWith("Usd")
          ? React.createElement("span", null, t("metric.reason") + ": " + metric.reason) : null,
      ),
    ),
  );
}

export function comparison(report: ReviewReport, findings: readonly ReviewFinding[], price: boolean,
  select: (price: boolean) => void, open: (id: string) => void, t: Translate) {
  const h = React.createElement;
  const { observedRunnerSeconds: observed, candidateRemovableSeconds: saved, listPriceUsd: list } = report.metrics;
  if (report.mode !== "history") return null;
  const total = observed?.status === "known" ? Number(observed.value) : 0;
  const seconds = saved?.status === "known" && saved.value !== null ? Number(saved.value) : NaN;
  const ratio = total > 0 && seconds >= 0 && seconds <= total ? seconds / total : null;
  const choices = findings.slice(0, 5);
  const canPrice = list?.status === "known" || choices.some(f => f.priority?.modeledMicroUsd != null);
  const usd = canPrice && price;
  const values = choices.map(({ priority: p }) => usd
    ? p?.modeledMicroUsd == null ? null : p.modeledMicroUsd / 1e6 : p?.seconds ?? null);
  const max = Math.max(0, ...values.map(n => n ?? 0));
  if (ratio === null && !canPrice && !max) return null;
  const bar = (fraction: number) => h("span", { className: "ci-diet-bar", "aria-hidden": true },
    h("span", { style: { width: fraction * 100 + "%" } }));
  const unit = usd ? "listPriceUsd" : "candidateRemovableSeconds";
  return h("section", { className: "ci-diet-summary", key: "comparison" },
    h("div", { className: "ci-diet-report-tools" },
      h("h2", { className: "ci-diet-group-title" }, t("metric." + unit)),
      canPrice ? h("div", { className: "ci-diet-report-modes", role: "group", "aria-label": t("metrics.title") },
        [false, true].map(value => h("button", { key: String(value), type: "button", className: "ci-diet-discard",
          "aria-pressed": usd === value, onClick: () => select(value) }, value ? "USD" : t("view.seconds")))) : null),
    h("div", { className: "ci-diet-report-tools", "aria-live": "polite" },
      h("strong", null, metricValue(report.metrics[unit], unit, t)),
      !usd && ratio !== null ? h("span", null, t("metric.observedRunnerSeconds") + " " +
        metricValue(observed, "observedRunnerSeconds", t) + " · " + (ratio * 100).toLocaleString(t("currency.locale"), { maximumFractionDigits: 2 }) + "%") : null),
    !usd && ratio !== null ? bar(ratio) : null,
    usd ? h("p", { className: "ci-diet-field-help" }, t("compare.price")) : null,
    choices.length ? h("p", { className: "ci-diet-field-help" }, t("compare.caption")) : null,
    choices.map((f, i) => {
      const value = values[i];
      return h("button", { type: "button", className: "ci-diet-contribution", key: f.id || i,
        onClick: () => open(f.id), title: f.title },
        h("span", null, f.ruleId + " · " + f.workflowPath.replace(/^\.github\/workflows\//, ""),
          f.target?.jobKey ? " · " + f.target.jobKey : ""),
        value == null || !max ? h("span", null) : bar(value / max),
        h("b", null, value == null ? t("metric.noValue") : usd ? value.toFixed(6) + " USD" : value.toLocaleString(t("currency.locale"), { maximumFractionDigits: 6 }) + " " + t("unit.seconds")));
    }));
}

export function overviewSections(
  report: ReviewReport,
  count: number,
  top: string | undefined,
  onCandidates: () => void,
  t: Translate,
  currency: Currency,
  network: boolean,
  ranked: boolean,
  monthly?: MonthlyUsage,
  imported?: CsvUsage,
) {
  const { notes, allowance, usage, csv, stale } = costPresentation(report.metrics, monthly, imported, new Date());
  const locale = t("currency.locale");
  const convertedCsv = csv ? convertedUsageUsd(csv.netUsd, currency, locale) : "";
  const gaps = COVERAGE_KEYS
    .map((key) => ({ key, dimension: report.coverage[key] }))
    .filter((entry) => entry.dimension.status !== "complete");
  const orderedKeys = report.mode === "history"
    ? [...SUMMARY_METRICS, ...METRIC_KEYS.filter((key) => !SUMMARY_METRICS.includes(key))]
    : [...METRIC_KEYS];
  const hasConverted = currency !== "USD"
    && (convertedCsv !== "" || usage?.status === "available" || METRIC_KEYS.some((key) => key.endsWith("Usd") && report.metrics[key]?.status === "known"));

  const h = React.createElement;
  const lead = h("div", { className: "ci-diet-review-lead", key: "report-lead" },
    top ? h("strong", null, t(ranked ? "view.ranked" : "view.other") + " · " + top) : null,
    h("button", { type: "button", className: "ci-diet-discard", onClick: onCandidates },
      t("view.candidates") + " · " + count));
  const command = h("code", { className: "ci-diet-next-action" }, "→ " +
    nextAction({ coverage: report.coverage, mode: report.mode, network, findings: count }));

  // Group missing observations by cause, keeping every total and every distinct condition.
  const missing = new Map<string, string[]>();
  const available = orderedKeys.filter(key => {
    const metric = report.metrics[key];
    if (metric?.status !== "unknown") return true;
    const reason = metric.reason === "NO_HISTORY" ? t("cost.needHistory")
      : notes[key] ? t(notes[key]!) : [metric.basis, metric.reason].filter(Boolean).join(" · ");
    if (!reason) return true;
    const group = missing.get(reason) ?? [];
    group.push(t("metric." + key));
    missing.set(reason, group);
    return false;
  });
  const metrics = React.createElement(
    "section",
    { className: "ci-diet-group", key: "metrics" },
    React.createElement("h2", { className: "ci-diet-group-title" }, t("metrics.title")),
    hasConverted ? React.createElement("p", { className: "ci-diet-field-help" }, rateNote(currency, t("currency.locale"))) : null,
    available.length === 0 ? null : React.createElement(
      "table",
      { className: "ci-diet-comparison ci-diet-metrics-table" },
      React.createElement(
        "thead",
        null,
        React.createElement(
          "tr",
          null,
          React.createElement("th", { scope: "col", "aria-label": t("metrics.title") }, ""),
          React.createElement("th", { scope: "col" }, t("report.mode." + report.mode)),
          React.createElement("th", { scope: "col" }, t("metric.basis")),
        ),
      ),
      React.createElement("tbody", null, available.map((key) => metricRow(key, report.metrics[key], t, currency, notes[key], key === "estimatedMarginalUsd" ? allowance : undefined))),
    ),
    missing.size ? h("dl", { className: "ci-diet-missing" }, ...[...missing].flatMap(([reason, names]) => [
      h("dt", { key: "name-" + reason }, names.map(name => h("span", { key: name }, name))),
      h("dd", { key: "reason-" + reason }, t("metric.unknown") + " · " + reason),
    ])) : null,
    usage ? React.createElement("p", { className: "ci-diet-group-desc" },
      ["GitHub API", stale ? t("cost.stale") : "", usageLine(usage, locale, currency)].filter(Boolean).join(" · ")) : null,
    csv ? React.createElement("p", { className: "ci-diet-group-desc" },
      [t("cost.csv"), csv.from + " – " + csv.to + " UTC", csv.netUsd + " USD", convertedCsv,
        t("cost.saved") + " " + csv.savedAt.slice(0, 16).replace("T", " ") + " UTC"].filter(Boolean).join(" · ")) : null,
  );

  const gapGroups = new Map<string, { names: string[]; status: string; reasons: readonly string[] }>();
  for (const { key, dimension } of gaps) {
    const id = JSON.stringify([dimension.status, dimension.reasons]);
    const group = gapGroups.get(id) ?? { names: [], status: dimension.status, reasons: dimension.reasons };
    group.names.push(t("coverage." + key));
    gapGroups.set(id, group);
  }
  const coverage = h("section", { className: "ci-diet-stack-sm", key: "coverage" },
    h("h2", { className: "ci-diet-group-title" }, t("coverage.title")),
    !gaps.length ? h("p", { className: "ci-diet-group-desc" }, t("coverage.complete")) : null,
    ...[...gapGroups].map(([id, group]) => h("div", { key: id, className: "ci-diet-review-gap" },
      h("div", { className: "ci-diet-review-gap-head" },
        h("span", { className: "ci-diet-label" }, group.names.map(name => h("span", { key: name }, name))),
        h("span", { className: "ci-diet-review-status status-" + group.status }, t(coverageStatusKey(group.status)))),
      h("p", { className: "ci-diet-field-help", title: group.reasons.join(" · ") },
        group.reasons.length ? group.reasons.map(reason => reason === "NETWORK_DISABLED" && report.mode === "static"
          ? t("priority.offline") : reason).join(" · ") : t("coverage.noReason")))));

  return { lead, metrics, coverage, command };
}

export function candidateGroups(candidates: { controls: unknown; visible: readonly ReviewFinding[]; unavailable: boolean }, hiddenCount: number,
  showHidden: boolean, toggle: () => void, total: number, render: (finding: ReviewFinding, index: number) => unknown, t: Translate) {
  const ranked = candidates.visible.filter(f => f.priority?.score != null);
  const other = candidates.visible.filter(f => f.priority?.score == null);
  return React.createElement("div", { className: "ci-diet-candidates" },
    candidates.controls,
    hiddenCount === 0 ? null : React.createElement("button", { type: "button", className: "ci-diet-discard",
      onClick: toggle, "aria-pressed": showHidden }, t("review.showHidden", { count: hiddenCount })),
    !candidates.unavailable && candidates.visible.length === 0 ? React.createElement("p", { className: "ci-diet-group-desc" }, t(total ? "view.empty" : "findings.empty")) : null,
    candidates.visible.length < 2 ? null : React.createElement("nav", {
      className: "ci-diet-index", "aria-label": t("findings.title"),
    }, [...ranked, ...other].map((item, index) => React.createElement("button", {
      key: item.id || index, type: "button", title: item.title,
      onClick: (event: { currentTarget: { parentElement: { parentElement: {
        querySelectorAll(selector: string): ArrayLike<{ focus(): void; scrollIntoView(): void }>;
      } | null } | null } }) => {
        const article = event.currentTarget.parentElement?.parentElement?.querySelectorAll(".ci-diet-review-finding")[index];
        article?.focus();
        article?.scrollIntoView();
      },
    }, React.createElement("strong", null, item.ruleId),
      React.createElement("span", null, item.workflowPath.replace(/^\.github\/workflows\//, "") + " · " + item.title)))),
    ranked.length ? React.createElement("h3", { className: "ci-diet-review-subhead" }, t("view.ranked")) : null,
    ranked.map(render),
    other.length ? React.createElement("h3", { className: "ci-diet-review-subhead" }, t("view.other")) : null,
    other.map(render),
  );
}
