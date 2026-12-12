import type { PrCheckReport } from "../analysis/pr-check.ts";
import { escapeHtml } from "./html.ts";

function clean(text: string): string {
  // File names can include terminal controls, so replace these in plain-text output.
  // oxlint-disable-next-line eslint/no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, " ");
}

function escapeData(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replaceAll(",", "%2C").replaceAll(":", "%3A");
}

function counts(report: PrCheckReport): string {
  return (report.introduced.length - report.tracking.recurrentCount) + " new · " + report.unchangedCount + " unchanged · "
    + report.unverified.length + " unverified · " + report.gaps.length + " evidence gaps";
}

/** GitHub Actions workflow commands, written only in the explicit github format. */
export function prCheckAnnotations(report: PrCheckReport): string {
  const order = { error: 0, warning: 1, notice: 2, off: 3 };
  const lines = [...report.introduced].sort((a, b) => order[a.severity] - order[b.severity]).slice(0, 10).map(({ file, line, title, ruleId, severity }) =>
    "::" + severity + " file=" + escapeProperty(file) + ",line=" + line + ",title=CI Diet " + escapeProperty(ruleId) + "::" + escapeData(title));
  if (report.introduced.length > lines.length) lines.push("Additional candidates are available in the job summary or JSON report.");
  for (const { side, resource, hint } of report.gaps) {
    if (hint !== undefined) lines.push("::warning title=CI Diet missing " + side + " commit::" + escapeData(resource + " · " + hint));
  }
  lines.push("CI Diet · " + counts(report));
  return lines.join("\n") + "\n";
}

export function prCheckSummary(report: PrCheckReport, markdown = false): string {
  const cell = (value: string) => markdown
    ? escapeHtml(clean(value)).replaceAll(/[\\`*_[\]~|]/g, char => "&#" + char.charCodeAt(0) + ";")
    : clean(value);
  const title = "CI Diet PR check";
  const base = cell(report.base.commit ?? report.base.ref), head = cell(report.head.commit ?? report.head.ref);
  const lines = [markdown ? "### " + title : title, "", base + " → " + head, "", counts(report)];
  const { resolved, expired, stale, exempted, recurrentCount } = { ...report.tracking, ...report.policy };
  lines.push("Resolved " + resolved.reduce((n, item) => n + item.count, 0) + " · recurrent " + recurrentCount
    + " · exempt " + exempted.length + " · expired exceptions " + expired.length + " · stale baseline entries " + stale.length);
  for (const item of resolved) lines.push("- Resolved " + item.ruleId + " × " + item.count + " " + cell(item.file));
  for (const item of expired) lines.push("- Expired " + item.ruleId + " " + cell(item.file) + " " + item.expires);
  const candidates = [
    ...report.introduced.map((candidate) => ({ ...candidate, state: candidate.state === "recurrent" ? "Recurrent" : "New" })),
    ...exempted.map(candidate => ({ ...candidate, state: "Exempt" })),
    ...report.unverified.map((candidate) => ({ ...candidate, state: "Unverified" })),
  ];
  if (candidates.length > 0) {
    lines.push("");
    if (markdown) lines.push("| State | Location | Rule | Candidate |", "| --- | --- | --- | --- |");
    for (const { file, line, title, ruleId, state, severity, exception } of candidates) {
      const values = [state, cell(file) + ":" + line, ruleId, severity + " · " + cell(title) + (exception ? " · " + cell(exception.reason) + " (" + exception.expires + ")" : "")];
      lines.push(markdown ? "| " + values.join(" | ") + " |" : values.join("\t"));
    }
  }
  if (report.gaps.length > 0) {
    lines.push("", markdown ? "#### Evidence gaps" : "Evidence gaps", "");
    for (const { side, workflowPath, resource, reason, hint } of report.gaps) {
      const source = workflowPath === null || workflowPath === resource ? resource : workflowPath + " · " + resource;
      lines.push("- " + side + " · " + cell(source) + " · " + reason + (hint === undefined ? "" : " · " + cell(hint)));
    }
  }
  return lines.join("\n") + "\n";
}
