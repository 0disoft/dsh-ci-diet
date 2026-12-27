import { convertedUsd, displayCurrency, rateNote } from "../shared/currency.ts";
import { retries } from "../core/rules/cd010.ts";
import { escapeHtml, renderHtmlDocument, reportTable } from "../core/report/html.ts";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createLocalBinding } from "../core/scan/binding.ts";
import { reportMode } from "../core/analysis/report.ts";
import { buildDiagnostics, diagnosticsIncomplete } from "../core/analysis/diagnostics.ts";
import { renderHtmlReport } from "../core/report/html.ts";
import { localizedFinding } from "../core/report/localize.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import type { Locale } from "../shared/i18n/index.ts";
import { EXIT_OK, EXIT_USAGE, EXIT_INCOMPLETE } from "./exit.ts";
import { outputJson } from "./output.ts";
import type { Options } from "./options.ts";
import { type CliRuntime, isIncomplete } from "./context.ts";

export function reportCommand(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const stateDir = io.stateDirOf(options);
  if (!existsSync(stateDir)) {
    io.writeErr(t("cli.report.none") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(stateDir, locale, options.config.storage);
  const root = realpathSync.native(options.cwd);
  if (options.focusRetries) {
    const binding = store.reports.findReportBindingByRoot(root);
    const history = binding && store.readLatestHistory(binding.bindingId);
    if (!history) { io.writeErr("HISTORY_REQUIRED: ci-diet sync --network\n"); return EXIT_USAGE; }
    const result = retries(history);
    const lines = ["Observed retry work (not projected savings): " + result.observedRetrySeconds + "s",
      "Unverified: " + result.unverifiedSeconds + "s · partial: " + result.partial,
      ...result.rows.map(r => [r.workflowPath,r.job,r.attempts+" retries",r.retrySeconds+"s",r.recoveredRuns.length+" recovered runs"].join(" · "))];
    const text = lines.join("\n").replace(/[\p{Cf}\p{Cc}]/gu,c => c === "\n" ? c : " ");
    const body = options.json || options.format === "json" ? JSON.stringify(result,null,2) : options.format === "html"
      ? renderHtmlDocument("Retry work", [
        "<h1>CI Diet · Retry work</h1>",
        "<h2>" + escapeHtml(lines[0]!) + "</h2>",
        "<p>" + escapeHtml(lines[1]!) + "</p>",
        result.rows.length ? reportTable(["Job", "Workflow", "Retries", "Retry time (s)", "Recovered runs"],
          result.rows.map(row => [row.job, row.workflowPath, String(row.attempts), String(row.retrySeconds), String(row.recoveredRuns.length)]
            .map(value => value.replace(/[\p{Cf}\p{Cc}]/gu, " ")))) : "<p>No retry rows in this history.</p>",
      ], "en") : text;
    if (options.out) io.writeAtomically(options.out,body+"\n"); else io.writeOut(body+"\n");
    return options.requireComplete && result.partial ? EXIT_INCOMPLETE : EXIT_OK;
  }
  let report;
  if (options.report === null || options.report === "history" || options.report === "static") {
    const binding = store.reports.findReportBindingByRoot(root);
    report = binding === null ? null
      : options.report === "history" ? store.reports.currentHistoryReportForBinding(binding.bindingId)
        : options.report === "static" ? store.latestStaticReportForBinding(binding.bindingId) : store.latestReportForBinding(binding.bindingId);
  } else {
    report = store.readReport(options.report);
  }
  if (report === null) {
    io.writeErr(t("cli.report.none") + "\n");
    return EXIT_USAGE;
  }

  const format = options.json ? "json" : options.format;
  if (format === "html") {
    const html = renderHtmlReport(report, { locale });
    if (options.out === null) io.writeOut(html);
    else {
      io.writeAtomically(options.out, html);
      io.writeOut(t("cli.report.written", { path: resolve(io.context.cwd, options.out) }) + "\n");
    }
    return EXIT_OK;
  }
  if (format === "json") {
    const json = outputJson("report", report, options.contract);
    if (options.out === null) io.writeOut(json);
    else {
      io.writeAtomically(options.out, json);
      if (options.contract === null) io.writeOut(t("cli.report.written", { path: resolve(io.context.cwd, options.out) }) + "\n");
    }
    return EXIT_OK;
  }

  const binding = store.readBinding(report.bindingId);
  const observed = report.metrics.observedRunnerSeconds;
  const modeled = report.metrics.modeledRoundedMinutes;
  const price = report.metrics.listPriceUsd;
  const lines: string[] = [];
  lines.push(t("cli.report.summary", {
    report: report.reportId,
    name: binding?.repositoryFullName ?? report.bindingId,
    at: report.generatedAt,
  }));
  lines.push(t("report.mode.label") + " · " + t(reportMode(report) === "history" ? "report.mode.history" : "report.mode.static"));
  const currency = displayCurrency(locale);
  const local = price.status === "known" ? convertedUsd(String(price.value), currency, locale) : "";
  lines.push(t("cli.report.metrics", {
    observed: observed.status === "known" ? String(observed.value) + "s" : observed.status,
    modeled: modeled.status === "known" ? String(modeled.value) + " min" : modeled.status,
    price: price.status === "known" ? String(price.value) : price.status,
  }) + (local ? " · " + local : ""));
  if (reportMode(report) === "history") {
    const marginal = report.metrics.estimatedMarginalUsd;
    const avoided = marginal.status === "known" ? convertedUsd(String(marginal.value), currency, locale) : "";
    if (avoided) lines.push(t("metric.estimatedMarginalUsd") + " · " + marginal.value + " USD · " + avoided);
    if (local || avoided) lines.push(rateNote(currency, locale));
    for (const key of ["queueSeconds", "executionSpanSeconds", "criticalPathWorkSeconds"] as const) {
      const metric = report.metrics[key];
      lines.push(t(`metric.${key}` as const) + " · " + (metric.value === null ? t("metric.unknown") : metric.value + " s")
        + " · " + metric.basis + (metric.reason === null ? "" : " · " + metric.reason));
    }
  }
  if (report.findings.length === 0) lines.push(t("cli.scan.noFindings"));
  else {
    for (const finding of report.findings) lines.push(t("cli.scan.finding", { rule: finding.ruleId, title: localizedFinding(finding, locale).title }));
    lines.push(t("cli.scan.summary", { findings: report.findings.length }));
  }
  if (isIncomplete(report.coverage)) lines.push(t("cli.scan.incomplete"));
  if (options.out !== null) {
    io.writeAtomically(options.out, lines.join("\n") + "\n");
    lines.push(t("cli.report.written", { path: resolve(io.context.cwd, options.out) }));
  }
  io.writeOut(lines.join("\n") + "\n");
  return EXIT_OK;
}

export function diagnoseCommand(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  if (options.format === "html") {
    io.writeErr(t("cli.invalidValue", { flag: "--format" }) + "\n");
    return EXIT_USAGE;
  }
  const stateDir = io.stateDirOf(options);
  if (!existsSync(stateDir)) {
    io.writeErr(t("cli.diagnose.syncRequired") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(stateDir, locale, options.config.storage);
  const root = realpathSync.native(options.cwd);
  const binding = store.findBindingByRoot(root) ?? createLocalBinding(root, io.now().toISOString()).binding;
  const history = store.readLatestHistory(binding.bindingId);
  if (history === null) {
    io.writeErr(t("cli.diagnose.syncRequired") + "\n");
    return EXIT_USAGE;
  }

  const diagnostics = buildDiagnostics(history);
  const payload = {
    repository: binding.repositoryFullName,
    workspaceRoot: binding.workspaceRoot,
    bindingId: binding.bindingId,
    ...diagnostics,
  };
  const lines: string[] = [];
  lines.push(t("cli.diagnose.summary", {
    name: binding.repositoryFullName ?? history.repositoryFullName,
    runs: diagnostics.runs,
    jobs: diagnostics.jobs,
    workflows: diagnostics.workflows.length,
  }));
  lines.push(t("cli.diagnose.match", {
    matched: diagnostics.matchedJobs,
    jobs: diagnostics.jobs,
    percent: diagnostics.matchPercent === null ? "n/a" : diagnostics.matchPercent.toFixed(1),
  }));
  const incomplete = diagnostics.coverage.filter((axis) => axis.status !== "complete");
  if (incomplete.length === 0) lines.push(t("cli.diagnose.axisComplete"));
  for (const axis of incomplete) {
    lines.push(t("cli.diagnose.axis", { axis: axis.axis, status: axis.status, reasons: axis.reasons.join(", ") }));
  }
  if (diagnostics.unresolvedRuns > 0) lines.push(t("cli.diagnose.unresolved", { count: diagnostics.unresolvedRuns }));
  if (diagnostics.missingScopes.length > 0) lines.push(t("cli.diagnose.scopes", { count: diagnostics.missingScopes.length }));
  for (const workflow of diagnostics.workflows) {
    lines.push(t("cli.diagnose.workflow", {
      path: workflow.path,
      runs: workflow.analyzableRuns,
      matched: workflow.matched,
      unmatched: workflow.unmatched,
    }));
    for (const matrix of workflow.matrixJobs) {
      lines.push(t("cli.diagnose.matrix", { job: matrix.template ?? matrix.key, legs: matrix.legs === null ? "unknown" : matrix.legs }));
      if (matrix.observedNames) lines.push(t("cli.diagnose.observed", { names: matrix.observedNames.join(", ") }));
    }
    for (const miss of workflow.misses.slice(0, 5)) {
      lines.push(t("cli.diagnose.miss", { name: miss.jobName, count: miss.occurrences }));
    }
  }
  if (diagnostics.workflows.every((workflow) => workflow.misses.length === 0)) lines.push(t("cli.diagnose.none"));
  if (diagnostics.cacheHints.length > 0) {
    lines.push(t("cli.diagnose.cache.header", { count: diagnostics.cacheHints.length }));
    for (const hint of diagnostics.cacheHints) {
      lines.push(t(hint.code === "CACHE_MISSING" ? "cli.diagnose.cache.missing" : "cli.diagnose.cache.unpinned", {
        path: hint.workflowPath,
        jobs: hint.jobs.join(", "),
        steps: hint.steps.join(", "),
      }));
    }
  }

  io.reportText(JSON.stringify(payload, null, 2) + "\n", options, lines);
  if (options.requireComplete && diagnosticsIncomplete(diagnostics)) {
    io.writeErr(t("cli.scan.incomplete") + "\n");
    return EXIT_INCOMPLETE;
  }
  return EXIT_OK;
}
