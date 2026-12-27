import type { RunComparison } from "../analysis/run-comparison.ts";
import { escapeHtml, renderHtmlDocument } from "./html.ts";
import { createTranslator, type Locale } from "../../shared/i18n/index.ts";

/** Standalone, script-free evidence view. Property names stay identical to JSON. */
export function renderRunComparison(report: RunComparison, locale: Locale): string {
  const e = escapeHtml;
  const t = createTranslator(locale);
  const unknown = e(t("ui.cost.unknown"));
  const rows = report.jobs.flatMap((job) => [
    `<tr><th>${e(job.name)}</th><td>${job.beforeSeconds}</td><td>${job.afterSeconds ?? unknown}</td></tr>`,
    ...job.steps.map((step) => `<tr><td>${e(step.name)}</td><td>${step.beforeSeconds}</td><td>${step.afterSeconds ?? unknown}</td></tr>`),
    ...job.addedSteps.map((step) => `<tr><td>+ ${e(step.name)}</td><td>—</td><td>${step.seconds}</td></tr>`),
  ]).join("\n");
  const runLink = (phase: "before" | "after") => {
    const run = report[phase];
    return `<a href="https://github.com/${encodeURIComponent(run.repository.split("/")[0]!)}/${encodeURIComponent(run.repository.split("/")[1]!)}/actions/runs/${run.id}/attempts/${run.attempt}">${phase}: ${run.id} / ${e(run.sha.slice(0, 12))}</a>`;
  };
  return renderHtmlDocument(t("report.title") + " — compare", [
    `<h1>CI Diet · compare</h1><nav>${runLink("before")}${runLink("after")}</nav>
${report.comparable ? "" : "<p><strong>Not comparable</strong></p>"}
<h2>${e(t("ui.cost.observedRunnerSeconds"))}: ${report.beforeRunnerSeconds} → ${report.afterRunnerSeconds}</h2>
<p>observedReductionSeconds: ${report.observedReductionSeconds ?? unknown}<br>actualBilledUsd: ${unknown}<br>verifiedCausalSavings: false</p>
<ul>${[...report.blockers, ...report.warnings].map((warning) => "<li>" + e(warning) + "</li>").join("")}</ul>
<table class="jobs"><thead><tr><th>job / step</th><th>beforeSeconds</th><th>afterSeconds</th></tr></thead><tbody>${rows}</tbody></table>
<details><summary>JSON</summary><pre>${e(JSON.stringify(report, null, 2))}</pre></details>`,
  ], locale);
}
