import { displayCurrency, convertedUsd, rateNote } from "../../shared/currency.ts";
import type { AnalysisReport, Finding, Metric } from "../contracts/schema.ts";
import { t, type Locale } from "../../shared/i18n/index.ts";
import { ENGINE_VERSION } from "../version.ts";
import { localizedFinding } from "./localize.ts";
import { reportMode } from "../analysis/report.ts";

export interface HtmlReportOptions {
  readonly title?: string;
  readonly generatedBy?: string;
  readonly locale?: Locale;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);
}

function text(value: string | null | undefined): string {
  return value === null || value === undefined ? "—" : escapeHtml(value);
}

function metricCell(metric: Metric): string {
  if (metric.status === "known") return escapeHtml(String(metric.value));
  return "<span class=unknown>" + escapeHtml(metric.status) + "</span>";
}

function metricReason(metric: Metric): string {
  return metric.reason === null ? "" : escapeHtml(metric.reason);
}

function findingRows(findings: readonly Finding[], locale: Locale): string {
  if (findings.length === 0) return "<p class=empty>" + escapeHtml(t("report.noFindings", undefined, locale)) + "</p>";
  const rows = findings.map((finding) => {
    const blockers = finding.blockers.length === 0 ? "" : finding.blockers.map((blocker) => "<code>" + escapeHtml(blocker) + "</code>").join(" ");
    return [
      "<tr>",
      "<td><code>" + escapeHtml(finding.ruleId) + "</code></td>",
      "<td>" + text(finding.workflowPath) + "</td>",
      "<td>" + text(localizedFinding(finding, locale).title) + "</td>",
      "<td>" + escapeHtml(finding.evidenceLevel) + "</td>",
      "<td>" + escapeHtml(finding.patchability) + "</td>",
      "<td>" + (blockers === "" ? "—" : blockers) + "</td>",
      "</tr>",
    ].join("");
  });
  const headers = [
    t("report.rule", undefined, locale),
    t("report.workflow", undefined, locale),
    t("report.finding", undefined, locale),
    t("report.evidence", undefined, locale),
    t("report.patch", undefined, locale),
    t("report.blockers", undefined, locale),
  ].map((label) => "<th>" + escapeHtml(label) + "</th>").join("");
  return ["<table class=findings><thead><tr>" + headers + "</tr></thead><tbody>", ...rows, "</tbody></table>"].join("\n");
}

function coverageRow(name: string, dimension: { status: string; fetched: number | null; expected: number | null; reasons: readonly string[] }): string {
  const counts = dimension.expected === null ? "" : " (" + String(dimension.fetched ?? 0) + "/" + String(dimension.expected) + ")";
  return (
    "<tr><td>" + escapeHtml(name) + "</td><td>" + escapeHtml(dimension.status + counts) + "</td><td>" + escapeHtml(dimension.reasons.join(", ")) + "</td></tr>"
  );
}

function ruleRows(report: AnalysisReport, locale: Locale): string {
  if (report.ruleResults.length === 0) return "<p class=empty>" + escapeHtml(t("report.noRuleResults", undefined, locale)) + "</p>";
  return [
    "<table><thead><tr><th>" + escapeHtml(t("report.rule", undefined, locale)) + "</th><th>" + escapeHtml(t("report.outcome", undefined, locale)) + "</th><th>" + escapeHtml(t("report.reasons", undefined, locale)) + "</th></tr></thead><tbody>",
    ...report.ruleResults.map((result) =>
      "<tr><td><code>" + escapeHtml(result.ruleId) + "</code></td><td>" + escapeHtml(result.outcome) + "</td><td>" + escapeHtml(result.reasons.join(", ")) + "</td></tr>",
    ),
    "</tbody></table>",
  ].join("\n");
}

export function renderHtmlReport(report: AnalysisReport, options: HtmlReportOptions = {}): string {
  const locale = options.locale ?? "en";
  const title = options.title ?? t("report.title", undefined, locale);
  const mode = t(reportMode(report) === "history" ? "report.mode.history" : "report.mode.static", undefined, locale);
  const metrics = report.metrics;
  const currency = displayCurrency(locale);
  const local = (metric: Metric) => metric.status === "known" ? convertedUsd(String(metric.value), currency, locale) : "";
  const metricRows: readonly (readonly [string, Metric, string?])[] = [
    [t("metric.observedRunnerSeconds", undefined, locale), metrics.observedRunnerSeconds],
    [t("metric.candidateRemovableSeconds", undefined, locale), metrics.candidateRemovableSeconds],
    [t("metric.modeledRoundedMinutes", undefined, locale), metrics.modeledRoundedMinutes],
    [t("metric.listPriceUsd", undefined, locale), metrics.listPriceUsd, local(metrics.listPriceUsd)],
    [t("metric.estimatedMarginalUsd", undefined, locale), metrics.estimatedMarginalUsd, local(metrics.estimatedMarginalUsd)],
    [t("metric.actualBilledUsd", undefined, locale), metrics.actualBilledUsd, local(metrics.actualBilledUsd)],
    [t("metric.queueSeconds", undefined, locale), metrics.queueSeconds],
    [t("metric.executionSpanSeconds", undefined, locale), metrics.executionSpanSeconds],
    [t("metric.criticalPathWorkSeconds", undefined, locale), metrics.criticalPathWorkSeconds],
  ];
  const provenance = t("report.provenance", {
    provenance: report.provenance,
    generatedAt: report.generatedAt,
    engine: report.engineVersion,
    reportId: report.reportId,
  }, locale);

  return renderHtmlDocument(title, [
    "<h1>" + escapeHtml(title) + "</h1>",
    '<p class="muted">' + escapeHtml(mode + " · " + provenance) + "</p>",
    '<nav>' + (["coverage", "costMetrics", "ruleResults"] as const).map(key =>
      '<a href="#' + key + '">' + escapeHtml(t(`report.${key}`, undefined, locale)) + '</a>').join("") + '</nav>',
    "<h2>" + escapeHtml(t("report.findings", { count: report.findings.length }, locale)) + "</h2>",
    findingRows(report.findings, locale),
    '<h2 id="coverage">' + escapeHtml(t("report.coverage", undefined, locale)) + "</h2>",
    "<table><thead><tr><th>" + escapeHtml(t("report.axis", undefined, locale)) + "</th><th>" + escapeHtml(t("report.status", undefined, locale)) + "</th><th>" + escapeHtml(t("report.reasons", undefined, locale)) + "</th></tr></thead><tbody>",
    coverageRow(t("report.axis.history", undefined, locale), report.coverage.history),
    coverageRow(t("report.axis.workflowDefinitions", undefined, locale), report.coverage.workflowDefinitions),
    coverageRow(t("report.axis.changedFiles", undefined, locale), report.coverage.changedFiles),
    coverageRow(t("report.axis.protectionRules", undefined, locale), report.coverage.protectionRules),
    coverageRow(t("report.axis.retentionPolicy", undefined, locale), report.coverage.retentionPolicy),
    "</tbody></table>",
    '<h2 id="costMetrics">' + escapeHtml(t("report.costMetrics", undefined, locale)) + "</h2>",
    "<table><thead><tr><th>" + escapeHtml(t("report.metric", undefined, locale)) + "</th><th>" + escapeHtml(t("report.value", undefined, locale)) + "</th><th>" + escapeHtml(t("report.basis", undefined, locale)) + "</th><th>" + escapeHtml(t("report.reason", undefined, locale)) + "</th></tr></thead><tbody>",
    ...metricRows.map(([label, metric, amount]) => "<tr><td>" + escapeHtml(label) + "</td><td>" + metricCell(metric) + (amount ? "<br>" + escapeHtml(amount) : "") + "</td><td>" + escapeHtml(metric.basis) + "</td><td>" + metricReason(metric) + "</td></tr>"),
    "</tbody></table>",
    metricRows.some(([, , amount]) => amount) ? "<p>" + escapeHtml(rateNote(currency, locale)) + "</p>" : "",
    '<h2 id="ruleResults">' + escapeHtml(t("report.ruleResults", undefined, locale)) + "</h2>",
    ruleRows(report, locale),
    '<p class="note">',
    escapeHtml(t("report.note", {
      snapshot: report.pricingSnapshot.pricingSnapshotId,
      hash: report.pricingSnapshot.contentHash,
      generator: options.generatedBy ?? "dsh-ci-diet " + ENGINE_VERSION,
    }, locale)),
    "</p>",
  ], locale);
}

export function reportTable(headers: readonly string[], rows: readonly (readonly string[])[], links?: string): string {
  const head = headers.map(label => '<th scope="col">' + escapeHtml(label) + "</th>").join("");
  const body = rows.map(([label, ...values], index) => {
    const name = escapeHtml(label ?? "");
    const key = links ? '<a href="#' + links + index + '">' + name + '</a>' : name;
    return '<tr><th scope="row">' + key + '</th>' + values.map(value => '<td>' + escapeHtml(value) + '</td>').join("") + '</tr>';
  });
  return ['<table><thead><tr>', head, '</tr></thead><tbody>', ...body, '</tbody></table>'].join("");
}

export function renderHtmlDocument(title: string, body: readonly string[], locale: Locale): string {
  return [
    "<!doctype html>",
    '<html lang="' + escapeHtml(locale) + '">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>" + escapeHtml(title) + "</title>",
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    "<style>",
    ":root{color-scheme:light dark;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--bg:#ffffff;--accent:#0969da}",
    "@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--bg:#0d1117;--accent:#4493f8}}",
    `body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:68rem;margin:auto;padding:clamp(16px,4vw,52px)}
h1{font-size:1.55rem;margin:0 0 .3rem}h2{font-size:1.12rem;margin:2rem 0 .5rem}p{margin:.3rem 0;max-width:75ch}
.muted,.unknown,.empty,.note{color:var(--muted)}.note,details{margin-top:2rem;font-size:.88rem}
a{color:var(--accent);text-underline-offset:4px}nav{display:flex;gap:.6rem 1.4rem;flex-wrap:wrap;margin:1.4rem 0}
:focus-visible,:target{outline:2px solid var(--accent);outline-offset:2px}*{scroll-margin-top:1rem}
.scroll{overflow:auto;margin:.6rem 0 1.2rem}table{border-collapse:collapse;width:100%;font-size:.9rem}
th,td{text-align:left;vertical-align:top;padding:.65rem;min-width:6rem;border-bottom:1px solid var(--line)}
thead,tbody tr:hover,.jobs tbody tr:has(th){background:color-mix(in srgb,var(--accent) 7%,transparent)}
thead th{font-size:.82rem;color:var(--muted)}tbody th{font-weight:600}
td:first-child,th:first-child{min-width:9rem}td:not(:first-child){max-width:24rem}
pre{white-space:pre-wrap;overflow-wrap:anywhere}summary{cursor:pointer}
dl{display:grid;grid-template-columns:minmax(7rem,30%) 1fr;gap:.45rem 1rem}dt{color:var(--muted)}dd{margin:0}
meter{width:100%;height:1.1rem;accent-color:var(--accent)}.jobs td:first-child{padding-left:2rem}
.jobs td+td,.jobs th+td,.jobs thead th+th{text-align:right}
@media print{main{padding:0}.scroll{overflow:visible}th,td,td:first-child,th:first-child{min-width:0;padding:3px;font-size:9pt}tr{break-inside:avoid}h2{break-after:avoid}}`,
    "</style>",
    "</head>",
    "<body><main>",
    ...body.map(fragment => fragment.replaceAll("<table", '<div class="scroll" tabindex="0" role="region" aria-label="' + escapeHtml(title) + '"><table').replaceAll("</table>", "</table></div>")),
    "</main></body></html>",
    "",
  ].join("\n");
}
