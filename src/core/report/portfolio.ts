import type { PortfolioReport } from "../analysis/portfolio.ts";
import type { comparePortfolioPeriods } from "../portfolio/comparison.ts";
import type { PortfolioCollectionReport } from "../portfolio/collect.ts";
import { sameHistoryWindow } from "../history/window.ts";
import { escapeHtml, renderHtmlDocument, reportTable as table } from "./html.ts";

const TOTAL_LABELS = ["Runner work (s)", "Candidate removable work (s)", "Modeled scenario (min)", "List-price delta (USD)"];
const TIMING_LABELS = ["Median queue (s)", "Median execution span (s)", "Median critical-path work (s)"];

function exclusionText(excluded: PortfolioReport["totals"]["observedRunnerSeconds"]["excluded"]): string {
  return excluded.map(({ repository, reasons }) => repository + " (" + reasons.join(", ") + ")").join("; ");
}

function summaryRows(report: PortfolioReport): string[][] {
  const sum = Object.values(report.totals).map((metric, index) => [
    TOTAL_LABELS[index]!, String(metric.value ?? "—"), metric.included.length + "/" + report.repositories.length,
    exclusionText(metric.excluded),
  ]);
  const timing = Object.values(report.timings).map((metric, index) => [
    TIMING_LABELS[index]!, String(metric.value ?? "—"), metric.included.length + "/" + report.repositories.length,
    metric.observedRuns + "/" + metric.comparedRuns + " runs"
      + (metric.excluded.length === 0 ? "" : " · " + exclusionText(metric.excluded)),
  ]);
  return [...sum, ...timing];
}

function repositoryRows(report: PortfolioReport): string[][] {
  return report.repositories.map((row) => [
    row.repository,
    row.checkout,
    row.reportId ?? "—",
    row.collectionState ?? "—",
    row.window === null || sameHistoryWindow(report.window, row.window) ? "—" : row.window.from + " → " + row.window.to,
    (row.requestBudget === null ? "—" : row.requestBudget.dispatchAttempts + "/" + row.requestBudget.limit),
    String(row.metrics?.observedRunnerSeconds.value ?? "—"),
    String(row.metrics?.candidateRemovableSeconds.value ?? "—"),
    String(row.metrics?.listPriceUsd.value ?? "—"),
    (["queueSeconds", "executionSpanSeconds", "criticalPathWorkSeconds"] as const)
      .map((key) => String(row.metrics?.[key].value ?? "—")).join(" / "),
    row.collectionScope === null ? "—" : row.collectionScope.apiVersion + " · " + row.collectionScope.scopeEvidence,
    row.analysisScope ?? "—",
    row.pricingSnapshotId ?? "—",
    row.reviews === undefined ? "—" : [row.reviews.valid, row.reviews.false_positive, row.reviews.deferred, row.reviews.unreviewed].join(" / "),
    Object.entries(row.findings ?? {}).filter(([, count]) => count > 0).map(([rule, count]) => rule + " " + count).join(", ") || "—",
    [...row.comparisonBlockers, ...row.coverageGaps, ...row.warnings].join(", ") || "—",
  ]);
}

const SUMMARY_HEADER = ["Metric", "Value", "Repositories included", "Evidence and exclusions"];
const REPOSITORY_HEADER = ["Repository", "Checkout", "History report", "Collection status", "Different window", "Requests used / limit", "Runner (s)", "Candidate (s)", "List price (USD)", "Queue / span / path (s)", "Collection API", "Rules", "Pricing snapshot", "Valid / false positive / deferred / unreviewed", "Findings", "Coverage and issues"];

function selectionSummary(report: PortfolioReport): string {
  const selection = report.windowSelection;
  const freshness = selection.fresh === true ? "fresh" : selection.fresh === false ? "outside the freshness threshold" : "no recorded evidence";
  return selection.mode + " · " + selection.completeRepositories + "/" + selection.repositories + " recorded repositories with complete history · "
    + freshness + " (" + selection.maxAgeHours + " h)";
}

type PortfolioPresentation = PortfolioReport & {
  readonly accountUsage?: PortfolioCollectionReport["accountUsage"];
  readonly quality?: PortfolioCollectionReport["quality"];
  readonly collection?: PortfolioCollectionReport["collection"];
  readonly periodComparison?: ReturnType<typeof comparePortfolioPeriods>;
};

export function renderPortfolio(report: PortfolioPresentation, format: "text" | "html"): string {
  const title = "CI Diet repository portfolio";
  const accounts = report.accountUsage?.map(({ account, usage }) => [account, usage.month, usage.collectedAt,
    usage.status === "available" ? usage.minutes : usage.status,
    usage.status === "available" ? usage.netUsd : "—"]);
  const shares = report.accountUsage?.flatMap(({ allocation }) => allocation?.repositories.map(r =>
    [r.repository, r.directNetUsd, r.allocatedCreditUsd, r.estimatedNetUsd]) ?? []) ?? [];
  const shareHeader = ["Repository", "Direct net USD", "Allocated discount USD", "Estimated net USD"];
  const accountTitle = "Account-wide Actions runner usage (includes repositories outside this portfolio)";
  const accountHeader = ["Account", "UTC month", "Collected", "Minutes", "Net USD"];
  const window = report.window === null ? "No history window available" : report.window.from + " → " + report.window.to;
  const alternatives = report.windowSelection.alternatives.map(({ window, completeRepositories, repositories, fresh }) => [
    window.from, window.to, completeRepositories + "/" + repositories, fresh ? "Fresh" : "Stale",
  ]);
  const alternativesHeader = ["From", "To", "Complete repositories", "Freshness"];
  const { collection, periodComparison, quality } = report;
  const qualityHeader = ["Rule", "Version", "Decided repos", "Decided", "False positive rate", "Unreviewed", "Deferred",
    "Duplicates", "Other versions", "Largest repo share", "Wilson 95%", "Undecided", "Recommendation", "Reasons"];
  const percent = (rate: number | null) => rate === null ? "—" : (100 * rate).toFixed(1) + "%";
  const qualityRows = quality?.rules.map(row => [row.ruleId, row.ruleVersion, String(row.decidedRepositories), String(row.decided),
    percent(row.falsePositiveRate), String(row.verdicts.unreviewed), String(row.verdicts.deferred), String(row.duplicates),
    String(row.differentVersion), percent(row.largestShare), row.interval95 ? percent(row.interval95.lower) + " – " + percent(row.interval95.upper) : "—", percent(row.undecidedShare), row.recommendation, row.blockers.join(", ")]) ?? [];
  const progress = collection === undefined ? null : [
    "Collection " + collection.id,
    collection.completed + " complete, " + collection.remaining + " remaining, " + collection.reusedRepositories + " reused",
    ...(collection.requests === null ? [] : [collection.requests.dispatchAttempts + "/" + collection.requests.limit + " requests used"]),
  ].join(" · ");
  const period = periodComparison === undefined ? null : periodComparison.previousWindow.from + " → " + periodComparison.previousWindow.to
    + " · " + periodComparison.previousCollectionId;
  const periodHeader = ["Metric", "Current", "Previous", "Change", "Evidence"];
  const periodRows = Object.values(periodComparison?.metrics ?? {}).map((metric, index) => [
    [...TOTAL_LABELS, ...TIMING_LABELS][index]!, String(metric.current ?? "—"), String(metric.previous ?? "—"),
    String(metric.change ?? "—"), metric.reason ?? metric.repositories.join(", "),
  ]);
  if (format === "text") return [title, window,
    ...(accounts ? [accountTitle, accountHeader.join("\t"), ...accounts.map(row => row.join("\t"))] : []),
    ...(shares.length ? [shareHeader.join("\t"), ...shares.map(row => row.join("\t"))] : []), selectionSummary(report), ...(progress === null ? [] : [progress]), "", SUMMARY_HEADER.join("\t"),
    ...summaryRows(report).map((row) => row.join("\t")),
    ...(period === null ? [] : ["", "Previous period", period, periodHeader.join("\t"), ...periodRows.map((row) => row.join("\t"))]),
    ...(quality ? ["", "Rule quality", qualityHeader.join("\t"), ...qualityRows.map(row => row.join("\t"))] : []),
    "", REPOSITORY_HEADER.join("\t"),
    ...repositoryRows(report).map((row) => row.join("\t")),
    ...(alternatives.length === 0 ? [] : ["", "Other recorded windows", alternativesHeader.join("\t"), ...alternatives.map((row) => row.join("\t"))]),
    ""].join("\n");
  const repositories = repositoryRows(report);
  const columns = [0, 3, 6, 7, 8, 15];
  const primary = (row: string[]) => columns.map(index => row[index]!);
  return renderHtmlDocument(title, [
    "<h1>" + escapeHtml(title) + "</h1>", '<p class="muted">' + escapeHtml(window) + "</p>",
    '<p class="muted">' + escapeHtml(selectionSummary(report)) + "</p>",
    ...(progress === null ? [] : ["<p>" + escapeHtml(progress) + "</p>"]),
    ...(accounts ? ["<h2>" + escapeHtml(accountTitle) + "</h2>", table(accountHeader, accounts)] : []),
    ...(shares.length ? [table(shareHeader, shares)] : []),
    "<h2>Comparable observations</h2>", table(SUMMARY_HEADER, summaryRows(report)),
    ...(period === null ? [] : ["<h2>Previous period</h2>", "<p>" + escapeHtml(period) + "</p>", table(periodHeader, periodRows)]),
    ...(quality ? ["<h2>Rule quality</h2>", table(qualityHeader, qualityRows)] : []),
    '<h2 id="repositories">Repositories</h2>', table(primary(REPOSITORY_HEADER), repositories.map(primary), "repo-"),
    ...repositories.map((row, index) => '<h3 id="repo-' + index + '">' + escapeHtml(row[0]!) + "</h3><dl>" +
      REPOSITORY_HEADER.map((label, i) => columns.includes(i) ? "" :
        "<dt>" + escapeHtml(label) + "</dt><dd>" + escapeHtml(row[i]!) + "</dd>").join("") + '</dl><a href="#repositories">Repositories</a>'),
    ...(alternatives.length === 0 ? [] : ["<h2>Other recorded windows</h2>", table(alternativesHeader, alternatives)]),
  ], "en");
}
