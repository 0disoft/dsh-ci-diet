import { sha256Hex } from "../../shared/cdj1.ts";
import { PAGE_SIZE, matches, orderCandidates, type CandidateFilter, type CandidatePage } from "../../shared/candidates.ts";
import { prioritize } from "../../core/analysis/priorities.ts";
import type { AnalysisReport } from "../../core/contracts/schema.ts";
import { localizedFinding } from "../../core/report/localize.ts";
import { resolveRequestedLocale } from "../../shared/i18n/host.ts";
import { findingTarget } from "../../core/patch/target.ts";
import { isPatchRule } from "../../core/patch/eligibility.ts";
import { findingReview, type latestEvaluations, type workflowSourceReader, type findingLifecycle } from "../../core/review/findings.ts";

type Report = Pick<AnalysisReport, "reportId" | "generatedAt" | "coverage" | "metrics" | "findings">;
type Mode = "static" | "history" | "quality";
type Locale = ReturnType<typeof resolveRequestedLocale>;

function indexReport(report: Report, locale: Locale) {
  const rows = prioritize(report).map(({ finding, priority }) => ({ finding, ruleId: finding.ruleId, priority }));
  type Row = typeof rows[number];
  const details = new Map<Row, { title: string; text: string; target: ReturnType<typeof findingTarget>; search?: string }>();
  function detail(row: Row) {
    let value = details.get(row);
    if (!value) {
      value = { ...localizedFinding(row.finding, locale), target: isPatchRule(row.ruleId) ? findingTarget(row.finding) : null };
      details.set(row, value);
    }
    return value;
  }
  function keywords(row: Row) {
    const value = detail(row);
    return value.search ??= [value.title, row.finding.findingId, value.text, value.target?.jobKey].join(" ").toLowerCase();
  }
  const orders = new Map<CandidateFilter["goal"], typeof rows>();
  function ordered(goal: CandidateFilter["goal"]) {
    const cached = orders.get(goal);
    if (cached) return cached;
    // prioritize already supplies the cost order. Only separate the two display groups.
    const sorted = goal === "cost"
      ? rows.filter(row => row.priority.score !== null).concat(rows.filter(row => row.priority.score === null))
      : orderCandidates(rows, goal);
    orders.set(goal, sorted);
    return sorted;
  }
  return { rows, ordered, detail, keywords };
}

// Cache only immutable report-derived fields. Recheck decisions, source hashes and links on each read.
export class CandidateReader {
  private readonly indexes = new Map<string, ReturnType<typeof indexReport>>();

  read(report: Report | null, mode: Mode, latest: ReturnType<typeof latestEvaluations>, now: Date,
    readSource: ReturnType<typeof workflowSourceReader>, links: ReturnType<typeof findingLifecycle>,
    filter?: CandidateFilter, after?: string) {
    if (!report) return null;
    const locale = resolveRequestedLocale(null, process.env);
    const paged = filter && report.findings.length > PAGE_SIZE;
    const key = JSON.stringify([report.reportId, mode, locale]);
    let index = paged ? this.indexes.get(key) : undefined;
    if (!index) {
      index = indexReport(report, locale);
      if (paged) {
        if (this.indexes.size >= 3) this.indexes.delete(this.indexes.keys().next().value!);
        this.indexes.set(key, index);
      }
    }
    const { detail, keywords } = index;
    const render = (row: typeof index.rows[number]) => {
      const { finding, priority } = row;
      const { target, title, text } = detail(row);
      const reviewed = findingReview(finding, latest, now, readSource);
      return { ...reviewed, priority, lifecycle: links.get(finding.fingerprint) ?? null, id: finding.findingId, ruleId: finding.ruleId,
        workflowPath: finding.workflowPath, title, renderedText: text, target,
        canPrepare: mode !== "quality" && target !== null && finding.patchability !== "blocked" && (mode === "history" || finding.ruleId === "CD006") };
    };
    const base = { mode, reportId: report.reportId, generatedAt: report.generatedAt, coverage: report.coverage, metrics: report.metrics };
    if (!filter || !paged) return { ...base, findings: index.rows.map(render) };
    const { query, goal, showHidden } = filter;
    const search = query.search.trim().toLowerCase();
    let hidden = 0, ranked = 0, expires: number | null = null, top: string | null = null;
    const revisions: string[] = [];
    const rules = new Set<string>(), workflows = new Set<string>(), states = new Set<string>();
    const selected = [];
    const filtering = !!(search || query.rule || query.workflow || query.state);
    for (const row of index.ordered(goal)) {
      const { finding, priority } = row;
      const reviewed = latest.size ? findingReview(finding, latest, now, readSource) : null;
      const record = reviewed?.record, suppression = reviewed?.suppression;
      if (record) revisions.push(record.evaluation.evaluationId + ":" + suppression);
      if (suppression === "active") {
        hidden++;
        if (record?.suppression) expires = Math.min(expires ?? Infinity, Date.parse(record.suppression.expiresAt));
        if (!showHidden) continue;
      } else if (top === null && priority.score !== null) top = detail(row).title;
      const state = record?.evaluation.verdict ?? priority.patchability;
      rules.add(row.ruleId);
      workflows.add(finding.workflowPath);
      states.add(state);
      if (filtering && !matches({ rule: row.ruleId, workflow: finding.workflowPath, state }, query, search, () =>
        [row.ruleId, finding.workflowPath, state, keywords(row), record?.evaluation.reason].join(" ").toLowerCase())) continue;
      if (priority.score !== null) ranked++;
      selected.push(row);
    }
    const stamp = sha256Hex(JSON.stringify([key, goal, showHidden, query.rule, query.workflow, query.state, search, revisions])).slice(0, 24);
    const [position, revision] = after?.split(":") ?? [];
    const offset = revision === stamp && Number(position) < selected.length ? Number(position) : 0;
    const cursor = (start: number) => start + ":" + stamp;
    const page: CandidatePage = { total: index.rows.length, hidden, matched: selected.length, ranked, offset, top, expires,
      priced: index.rows.some(row => row.priority.modeledMicroUsd !== null), options: { rule: [...rules].sort(), workflow: [...workflows].sort(), state: [...states].sort() },
      next: offset + PAGE_SIZE < selected.length ? cursor(offset + PAGE_SIZE) : null,
      previous: offset > 0 ? cursor(offset - PAGE_SIZE) : null };
    return { ...base, page, findings: selected.slice(offset, offset + PAGE_SIZE).map(render) };
  }
}
