import { retries } from "../rules/cd010.ts";
import { continuityKey } from "../analysis/fingerprint.ts";
import { followUp } from "../review/dashboard.ts";
import { auditChanges } from "../analysis/regression.ts";
import type { PatchStore } from "../patch/store.ts";
import { retained, type readPortfolioCollection } from "../portfolio/collect.ts";
import { comparePortfolioPeriods } from "../portfolio/comparison.ts";
import { collectionId, previousPortfolioWindow } from "../portfolio/profile.ts";
import { ENGINE_VERSION } from "../version.ts";
import { escapeHtml, renderHtmlDocument, reportTable } from "./html.ts";

type Period = ReturnType<typeof readPortfolioCollection>;

export function digestEvidence(store: PatchStore, current: Period, previous: Period | null) {
  const { profile, window } = current.collection;
  const prior = previousPortfolioWindow(window);
  const comparison = comparePortfolioPeriods(current.report, previous?.report ?? null, prior, collectionId(profile, prior));
  const retryWork: { repository:string; seconds:number; partial:boolean }[] = [];
  const gaps: string[] = [];
  const recurring: { repository:string; ruleId:string; file:string; fingerprint:string }[] = [];
  const newFindings: { repository: string; ruleId: string; file: string; title: string; fingerprint: string }[] = [];
  type HistoryIndex = Map<string, { scope: string | null; related: Set<string | null>; fingerprints: Set<string> }>;
  const sameScope = JSON.stringify(current.report.comparison.collectionScope) === JSON.stringify(previous?.report.comparison.collectionScope);
  function inventory(source: Period, label: string, old?: HistoryIndex) {
    const entries: HistoryIndex = new Map();
    const results = new Map(source.report.repositories.filter(row => row.collectionState !== "duplicate").map(row => [row.checkout, row]));
    for (const row of source.collection.rows) {
      if (row.state === "duplicate") continue;
      const result = results.get(row.checkout)!;
      const snapshot = retained(store, row, source.collection.window);
      if (!snapshot || row.state !== "complete" || result.comparisonBlockers.length || result.coverageGaps.length) {
        gaps.push([label, result.repository, row.error ?? row.state, ...result.comparisonBlockers, ...result.coverageGaps, ...result.warnings].join(" "));
        continue;
      }
      if (label === "current") {
        const stats = retries(snapshot.history);
        retryWork.push({repository:result.repository, seconds:stats.observedRetrySeconds, partial:stats.partial});
      }
      const id = result.repositoryId!;
      if (!old) {
        entries.set(id, { scope: result.analysisScope, related: new Set(snapshot.report.findings.map(continuityKey)), fingerprints: new Set(snapshot.report.findings.map(item => item.fingerprint)) });
        continue;
      }
      const before = old.get(id);
      if (!before || before.scope !== result.analysisScope || !sameScope) {
        gaps.push(result.repository + " FINDINGS_NOT_COMPARABLE");
        continue;
      }
      const seen = new Set(before.fingerprints);
      for (const item of snapshot.report.findings) {
        const { fingerprint, ruleId, workflowPath, title } = item;
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        const key = continuityKey(item);
        if (key && before.related.has(key)) {
          recurring.push({repository: result.repository, ruleId, file:workflowPath, fingerprint});
          continue;
        }
        newFindings.push({ repository: result.repository, ruleId, file: workflowPath, title, fingerprint });
      }
    }
    return entries;
  }
  const old = previous ? inventory(previous, "previous") : undefined;
  if (!old) gaps.push("PREVIOUS_COLLECTION_UNAVAILABLE");
  inventory(current, "current", old);
  return { comparison, gaps, newFindings, recurring, retryWork };
}

export function buildDigest(store: PatchStore, period: "weekly" | "monthly", current: Period, previous: Period | null) {
  const { profile, window } = current.collection;
  const { comparison, gaps, newFindings, recurring, retryWork } = digestEvidence(store, current, previous);
  const changes = current.collection.rows.flatMap(row => {
    if (row.state === "duplicate" || !row.bindingId) return [];
    const repository = row.repository ?? row.checkout;
    try {
      return auditChanges(store, row.bindingId, row.checkout, profile.config.storage.workflowMaxBytes, true).map(change => {
        if (change.state === "unknown") gaps.push(repository + " UNVERIFIED_TARGET " + change.changeId);
        const applied = Date.parse(change.appliedAt);
        return { repository, ...change, ...followUp(change), completed: change.state === "maintained" &&
          applied >= Date.parse(window.from) && applied < Date.parse(window.to) + 1000 };
      });
    } catch {
      gaps.push(repository + " CHANGE_AUDIT_UNAVAILABLE");
      return [];
    }
  });
  return { schemaVersion: 1, engineVersion: ENGINE_VERSION, period, window, collectionId: current.collection.id,
    complete: current.report.complete && comparison.previousComplete && !gaps.length, comparison, gaps, newFindings, recurring, retryWork, changes };
}

export function renderDigest(report: ReturnType<typeof buildDigest>, html: boolean) {
  const lines: string[] = [];
  function line(text: string, level = 0) {
    const tag = level ? "h" + level : "p";
    const clean = text.replaceAll(/\p{Cc}/gu, " ");
    lines.push(html ? "<" + tag + ">" + escapeHtml(clean) + "</" + tag + ">"
      : (level ? "#".repeat(level) + " " : "- ") + escapeHtml(clean).replaceAll(/([\\`*_[\]~|])/g, "\\$1"));
  }
  line("CI Diet · " + report.period + (report.complete ? "" : " · incomplete"), 1);
  line(report.window.from + " → " + report.window.to);
  const { metrics } = report.comparison;
  const trends = [["Runner seconds", metrics.observedRunnerSeconds],
    ["Candidate removable seconds", metrics.candidateRemovableSeconds], ["List price USD (modeled)", metrics.listPriceUsd]] as const;
  if (html) lines.push(reportTable(["Metric", "Previous", "Current", "Change"], trends.map(([name, m]) =>
    [name, String(m.previous ?? "n/a"), String(m.current ?? "n/a"), String(m.change ?? m.reason)])));
  else for (const [name, metric] of trends) {
    line(name + " · " + (metric.previous ?? "n/a") + " → " + (metric.current ?? "n/a") + " · Δ " + (metric.change ?? metric.reason));
  }
  const summaryEnd = lines.length;
  line("New finding fingerprints in comparable repositories (" + report.newFindings.length + ")", 2);
  for (const row of report.newFindings) line([row.repository, row.file, row.ruleId, row.title].join(" · "));
  line("Related candidates requiring fresh review (" + report.recurring.length + ")", 2);
  for (const row of report.recurring) line([row.repository,row.file,row.ruleId].join(" · "));
  line("Applied this period and still maintained (" + report.changes.filter(row => row.completed).length + ")", 2);
  for (const row of report.changes.filter(item => item.completed)) line([row.repository, row.file, row.changeId].join(" · "));
  line("Current checkout audit (" + report.changes.length + ")", 2);
  for (const row of report.changes) {
    const drift = row.timing;
    line([row.review ? "Review" : "Status", row.repository, row.file, row.changeId, row.state, drift
      ? "Verified sample medians (s) " + [drift.before, drift.initial, drift.recent].join(" → ") + " at " + row.measuredAt
        + (drift.degraded ? " · possible degradation" : "") : "Insufficient verified timing"].join(" · "));
  }
  line("Observed retry work" + (html ? " (" + report.retryWork.length + ")" : ""), 2);
  for (const r of report.retryWork) line(r.repository + " · " + r.seconds + "s" + (r.partial ? " · partial" : ""));
  const actionsStart = lines.length;
  line("Next actions", 2);
  for (const row of report.changes.filter(r => r.stage !== "monitor")) line([row.repository, row.file, row.changeId, row.stage, row.command].join(" · "));
  for (const repo of new Set(report.newFindings.map(r => r.repository))) line(repo + " · ci-diet review list");
  if (html && lines.length === actionsStart + 1) line("No pending actions.");
  line("Evidence gaps (" + report.gaps.length + ")", 2);
  for (const gap of report.gaps) line(gap);
  if (html) return renderHtmlDocument("CI Diet digest", [
    ...lines.slice(0, summaryEnd), ...lines.slice(actionsStart), ...lines.slice(summaryEnd, actionsStart),
  ], "en");
  return lines.join("\n") + "\n";
}
