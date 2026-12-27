import { usePortfolioReview } from "./review-portfolio.ts";
import { candidateControls, suppressionStatus, useCandidates } from "./review-candidates.ts";
import type { CandidatePage } from "../shared/candidates.ts";
import { USAGE_TTL_MS, isCsvUsage, isMonthlyUsage, type CsvUsage, type MonthlyUsage } from "../shared/monthly-usage.ts";
import { GOALS, parseGoal, type Goal } from "../shared/goals.ts";
import { METRIC_KEYS, candidateGroups, comparison, overviewSections } from "./review-report.ts";
import { convertedUsd, displayCurrency, rateNote, isCurrencyChoice, type CurrencyChoice } from "../shared/currency.ts";
import { emptyQuery, navigation, priorityRows, type Priority, type Screen } from "./review-navigation.ts";
import { approvalsView, resultsView } from "./review-journal.ts";
import { isSampleSuggestion, matchingProposal, selectedRunIds, type SampleSuggestion } from "./measurement.ts";
/** DSH report and approval page for CI Diet.
 *
 * This surface only presents host results and asks for intent. The host owns
 * session identity, digest checks, approval nonces, source checks, and writes.
 */
import * as React from "react";
import { REVIEW_DICTIONARIES, REVIEW_NS } from "./review-i18n.ts";

type ReviewAction = "load" | "prepare" | "approve" | "apply" | "revert" | "measure" | "suggest" | "evaluate";
type MeasureRequest = { beforeRuns: number[]; afterRuns: number[]; proposalId?: string };
type PrepareRequest = { reportId: string; ciOnly?: boolean; replaceSafe?: boolean; consumerMinDays?: number };
const VERDICTS = ["valid", "false_positive", "deferred"] as const;
type ReviewVerdict = typeof VERDICTS[number];
type EvaluateRequest = { reportId: string; verdict: ReviewVerdict; reason: string; suppressDays?: number };
type ReviewResult = { ok: true; value: unknown } | { ok: false; error: { message: string } };
type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface ReviewContext {
  readonly connection: {
    readonly rpc: {
      call(channel: string, endpoint: string, payload: unknown): Promise<ReviewResult>;
    };
  };
  useSessionId(): string | undefined;
  readonly locale?: {
    bind(namespace: string): (key: string) => string;
  };
}

type MetricStatus = "known" | "unknown" | "not_applicable";

export interface ReviewMetric {
  readonly status: MetricStatus;
  readonly value: number | string | null;
  readonly basis: string;
  readonly reason: string | null;
}

interface CoverageDimension {
  readonly status: "complete" | "partial" | "unavailable";
  readonly reasons: readonly string[];
}

interface ReviewCoverage {
  readonly apiVersion: string;
  readonly ghVersion: string;
  readonly requestedFrom: string;
  readonly requestedTo: string;
  readonly history: CoverageDimension;
  readonly workflowDefinitions: CoverageDimension;
  readonly changedFiles: CoverageDimension;
  readonly protectionRules: CoverageDimension;
  readonly retentionPolicy: CoverageDimension;
}

interface FindingDecision {
  readonly id: string;
  readonly verdict: ReviewVerdict;
  readonly reason: string;
  readonly at: string;
  readonly expiresAt: string | null;
}

interface FindingLinks {
  readonly planIds: readonly string[];
  readonly changes: readonly { changeId: string; state: string; measuredAt: string | null }[];
}

interface QualityRule {
  readonly ruleId: string;
  readonly candidates: number;
  readonly decided: number;
  readonly falsePositiveRate: number | null;
  readonly details: readonly string[];
}

export interface ReviewFinding {
  readonly priority: Priority | null;
  readonly id: string;
  readonly ruleId: string;
  readonly title: string;
  readonly renderedText: string;
  readonly workflowPath: string;
  readonly target: { readonly jobKey: string | null; readonly stepIndex: number | null } | null;
  readonly canPrepare: boolean;
  readonly decision: FindingDecision | null;
  readonly suppression: "active" | "expired" | "source-changed" | null;
  readonly lifecycle: FindingLinks | null;
}

export interface ReviewReport {
  readonly page?: CandidatePage;
  readonly mode: "static" | "history" | "quality";
  readonly reportId: string;
  readonly generatedAt: string;
  readonly findings: readonly ReviewFinding[];
  readonly coverage: ReviewCoverage;
  readonly metrics: Readonly<Record<string, ReviewMetric | null>>;
}

interface ReviewDiffLine {
  readonly kind: "context" | "removed" | "added";
  readonly text: string;
}

interface ReviewPlan {
  readonly deferred: boolean;
  readonly id: string;
  readonly digest: string;
  readonly workflowPath: string;
  readonly ruleId: string;
  readonly state: string;
  readonly expiresAt: string;
  readonly approvalExpiresAt: string;
  readonly sourceValid: boolean;
  readonly blockers: readonly string[];
  readonly diff: readonly ReviewDiffLine[];
}

interface ReviewChange {
  readonly deferred: boolean;
  readonly measurement: unknown;
  readonly changeId: string;
  readonly workflowPath: string;
  readonly state: string;
}

type Section = "plans" | "changes" | "history" | "plan" | "change";
type Pages = { plans: string; changes: string; history: string; historyCount: number; planCount: number; changeCount: number };

interface LoadOptions {
  preserveError?: boolean;
  focus?: { section: "plan" | "change"; id: string };
  quality?: boolean;
  dashboard?: boolean;
  taskCursor?: string;
  reliability?: boolean;
  costs?: boolean;
  diagnose?: boolean;
}

interface DashboardTask {
  stage: string;
  id: string;
  file: string;
  command: string;
  reportId: string;
  reason: string;
  timingsPerPhase: number | null;
  degraded: boolean;
  outcome: string;
}

export interface ReviewData {
  readonly retries?: readonly string[];
  readonly tasks?: readonly DashboardTask[];
  readonly taskPage?: { next: string; previous: string; offset: number; total: number };
  readonly costs?: readonly { key: string; text: string; microUsd: number | null }[];
  readonly dashboard?: Record<string, unknown>;
  readonly pages: Pages | null;
  readonly root: string;
  readonly bindingId: string | null;
  readonly localApplyEnabled: boolean;
  readonly networkEnabled: boolean;
  readonly diagnosis?: { status: string; workflows: number; skipped: number; findings: number };
  readonly repository: string;
  readonly priceVersion: string;
  readonly staticPriceVersion: string;
  readonly billingUsage: boolean;
  readonly monthlyUsage?: MonthlyUsage;
  readonly csvUsage?: CsvUsage;
  readonly displayCurrency: CurrencyChoice;
  readonly report: ReviewReport | null;
  readonly staticReport: ReviewReport | null;
  readonly qualityReport: ReviewReport | null;
  readonly qualityRules: readonly QualityRule[];
  readonly reviewHistory: readonly { decision: FindingDecision; workflowPath: string; ruleId: string; lifecycle: FindingLinks | null }[];
  readonly reviewError: string | null;
  readonly plans: readonly ReviewPlan[];
  readonly changes: readonly ReviewChange[];
}

interface ActionFeedback {
  readonly state: string;
  readonly reasons: readonly string[];
  readonly planId?: string;
}

const EN = REVIEW_DICTIONARIES.en as Record<string, string>;
function translateWith(dictionary: Record<string, string>, bound?: (key: string) => string): Translate {
  return (key, params = {}) => {
    const template = bound?.(key) ?? dictionary[key] ?? EN[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ""));
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function metricStatus(value: unknown): MetricStatus {
  return value === "known" || value === "not_applicable" ? value : "unknown";
}

function normalizeMetric(value: unknown): ReviewMetric | null {
  if (!isRecord(value)) return null;
  const raw = value.value;
  return {
    status: metricStatus(value.status),
    value: typeof raw === "number" || typeof raw === "string" || raw === null ? raw : null,
    basis: textOf(value.basis),
    reason: value.reason === null ? null : typeof value.reason === "string" ? value.reason : null,
  };
}

function normalizeDimension(value: unknown): CoverageDimension {
  if (!isRecord(value)) return { status: "unavailable", reasons: [] };
  const status = value.status === "complete" || value.status === "partial" ? value.status : "unavailable";
  return { status, reasons: stringsOf(value.reasons) };
}

function normalizeCoverage(value: unknown): ReviewCoverage {
  const coverage = isRecord(value) ? value : {};
  return {
    apiVersion: textOf(coverage.apiVersion),
    ghVersion: textOf(coverage.ghVersion),
    requestedFrom: textOf(coverage.requestedFrom),
    requestedTo: textOf(coverage.requestedTo),
    history: normalizeDimension(coverage.history),
    workflowDefinitions: normalizeDimension(coverage.workflowDefinitions),
    changedFiles: normalizeDimension(coverage.changedFiles),
    protectionRules: normalizeDimension(coverage.protectionRules),
    retentionPolicy: normalizeDimension(coverage.retentionPolicy),
  };
}

function normalizeDecision(value: unknown): FindingDecision | null {
  if (!isRecord(value) || !isRecord(value.evaluation)) return null;
  const { evaluation } = value;
  const verdict = VERDICTS.find((item) => item === evaluation.verdict);
  if (verdict === undefined || typeof evaluation.evaluationId !== "string") return null;
  return { id: evaluation.evaluationId, verdict, reason: textOf(evaluation.reason), at: textOf(evaluation.at),
    expiresAt: isRecord(value.suppression) ? textOf(value.suppression.expiresAt) : null };
}

function normalizeLinks(value: unknown): FindingLinks | null {
  if (!isRecord(value)) return null;
  return {
    planIds: stringsOf(value.planIds),
    changes: Array.isArray(value.changes) ? value.changes.flatMap((change) =>
      isRecord(change) && typeof change.changeId === "string" ? [{ changeId: change.changeId, state: textOf(change.state),
        measuredAt: typeof change.measuredAt === "string" ? change.measuredAt : null }] : []) : [],
  };
}

function normalizeQuality(value: unknown): QualityRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rule) => {
    if (!isRecord(rule) || typeof rule.ruleId !== "string" || typeof rule.candidates !== "number" || typeof rule.decided !== "number") return [];
    const counts = [rule.samples, rule.reasons].flatMap((bucket) => isRecord(bucket)
      ? Object.entries(bucket).flatMap(([key, count]) => typeof count === "number" ? [key + " · " + count] : []) : []);
    return [{ ruleId: rule.ruleId, candidates: rule.candidates, decided: rule.decided,
      falsePositiveRate: typeof rule.falsePositiveRate === "number" ? rule.falsePositiveRate : null,
      details: [...counts, ...stringsOf(rule.outcomes)] }];
  });
}

function normalizeReport(value: unknown): ReviewReport | null {
  if (!isRecord(value)) return null;
  const findings = Array.isArray(value.findings)
    ? value.findings.flatMap((item): ReviewFinding[] => {
        if (!isRecord(item)) return [];
        const p = isRecord(item.priority) ? item.priority : null;
        const target = isRecord(item.target) ? {
          jobKey: typeof item.target.jobKey === "string" ? item.target.jobKey : null,
          stepIndex: typeof item.target.stepIndex === "number" && Number.isSafeInteger(item.target.stepIndex) ? item.target.stepIndex : null,
        } : null;
        return [{
          priority: p ? {
            modeledMicroUsd: typeof p.modeledMicroUsd === "number" ? p.modeledMicroUsd : null,
            criticalShare: typeof p.criticalShare === "number" ? p.criticalShare : null,
            sharedRuns: Array.isArray(p.sharedRuns) ? p.sharedRuns.filter((v): v is string => typeof v === "string") : [],
            seconds: typeof p.seconds === "number" ? p.seconds : null,
            score: typeof p.score === "number" ? p.score : null,
            runs: typeof p.runs === "number" ? p.runs : null,
            level: textOf(p.level), evidenceLevel: textOf(p.evidenceLevel), risk: textOf(p.risk),
            patchability: textOf(p.patchability), blockers: stringsOf(p.blockers),
          } : null,
          id: textOf(item.id),
          ruleId: textOf(item.ruleId, "?"),
          title: textOf(item.title, textOf(item.ruleId, "?")),
          renderedText: textOf(item.renderedText),
          workflowPath: textOf(item.workflowPath),
          target,
          canPrepare: item.canPrepare === true && target !== null && typeof item.id === "string",
          decision: normalizeDecision(item.record),
          suppression: item.suppression === "active" || item.suppression === "expired" || item.suppression === "source-changed" ? item.suppression : null,
          lifecycle: normalizeLinks(item.lifecycle),
        }];
      })
    : [];
  const page = value.page;
  const rawMetrics = isRecord(value.metrics) ? value.metrics : {};
  const metrics: Record<string, ReviewMetric | null> = {};
  for (const key of METRIC_KEYS) metrics[key] = normalizeMetric(rawMetrics[key]);
  return {
    mode: value.mode === "history" || value.mode === "quality" ? value.mode : "static",
    reportId: textOf(value.reportId),
    generatedAt: textOf(value.generatedAt),
    findings,
    ...(isRecord(page) && isRecord(page.options) ? { page: {
      total: Number(page.total), hidden: Number(page.hidden), offset: Number(page.offset),
      ranked: Number(page.ranked), matched: Number(page.matched), priced: page.priced === true,
      top: textOf(page.top) || null, expires: typeof page.expires === "number" ? page.expires : null,
      next: textOf(page.next) || null, previous: textOf(page.previous) || null,
      options: { rule: stringsOf(page.options.rule), workflow: stringsOf(page.options.workflow), state: stringsOf(page.options.state) },
    } } : {}),
    coverage: normalizeCoverage(value.coverage),
    metrics,
  };
}

function normalizePlan(value: unknown): ReviewPlan | null {
  if (!isRecord(value)) return null;
  const id = textOf(value.id);
  if (id.length === 0) return null;
  const diff = Array.isArray(value.diff)
    ? value.diff.flatMap((line): ReviewDiffLine[] => {
        if (!isRecord(line)) return [];
        const kind = line.kind === "removed" || line.kind === "added" ? line.kind : "context";
        return [{ kind, text: textOf(line.text) }];
      })
    : [];
  return {
    id,
    deferred: value.deferred === true,
    digest: textOf(value.digest),
    workflowPath: textOf(value.workflowPath),
    ruleId: textOf(value.ruleId),
    state: textOf(value.state, "unknown"),
    expiresAt: textOf(value.expiresAt),
    approvalExpiresAt: textOf(value.approvalExpiresAt),
    sourceValid: value.sourceValid === true,
    blockers: stringsOf(value.blockers),
    diff,
  };
}

function normalizeChange(value: unknown): ReviewChange | null {
  if (!isRecord(value)) return null;
  const changeId = textOf(value.changeId);
  if (changeId.length === 0) return null;
  return {
    changeId,
    deferred: value.deferred === true,
    measurement: value.measurement ?? null,
    workflowPath: textOf(value.workflowPath),
    state: textOf(value.state, "unknown"),
  };
}

function normalizeReview(value: unknown): ReviewData | null {
  if (!isRecord(value) || typeof value.root !== "string") return null;
  return {
    pages: isRecord(value.pages) ? {
      plans: textOf(value.pages.plans), changes: textOf(value.pages.changes), history: textOf(value.pages.history),
      historyCount: Number(value.pages.historyCount), planCount: Number(value.pages.planCount), changeCount: Number(value.pages.changeCount),
    } : null,
    root: value.root,
    bindingId: typeof value.bindingId === "string" ? value.bindingId : null,
    localApplyEnabled: value.localApplyEnabled === true,
    networkEnabled: value.networkEnabled === true,
    diagnosis: isRecord(value.diagnosis) ? {
      status: textOf(value.diagnosis.status), workflows: Number(value.diagnosis.workflows),
      skipped: Number(value.diagnosis.skipped), findings: Number(value.diagnosis.findings),
    } : undefined,
    staticPriceVersion: textOf(value.staticPriceVersion),
    repository: textOf(value.repository), priceVersion: textOf(value.priceVersion), billingUsage: value.billingUsage === true,
    csvUsage: value.billingUsage !== false && isCsvUsage(value.csvUsage) ? value.csvUsage : undefined,
    monthlyUsage: value.billingUsage !== false && isMonthlyUsage(value.monthlyUsage) ? value.monthlyUsage : undefined,
    displayCurrency: isCurrencyChoice(value.displayCurrency) ? value.displayCurrency : "auto",
    report: normalizeReport(value.report),
    staticReport: normalizeReport(value.staticReport),
    qualityReport: normalizeReport(value.qualityReport),
    retries: Array.isArray(value.retries) ? value.retries.flatMap(r => isRecord(r)
      ? [[r.path,r.job,String(r.seconds)+"s",String(r.recoveries)+" ↻",r.verdict].join(" · ")] : []) : undefined,
    tasks: Array.isArray(value.tasks) ? value.tasks.flatMap(task => isRecord(task)
      ? [{ stage: textOf(task.stage), id: textOf(task.id), file: textOf(task.file), command: textOf(task.command),
        reportId: textOf(task.reportId), reason: textOf(task.reason), outcome: textOf(task.outcome),
        timingsPerPhase: typeof task.timingsPerPhase === "number" ? task.timingsPerPhase : null,
        degraded: task.degraded === true }] : []) : [],
    costs: Array.isArray(value.costs) ? value.costs.flatMap(row =>
      isRecord(row) && typeof row.key === "string" && typeof row.text === "string"
        ? [{ key: row.key, text: row.text, microUsd: typeof row.microUsd === "number" && Number.isSafeInteger(row.microUsd) ? row.microUsd : null }] : []) : undefined,
    taskPage: isRecord(value.taskPage) ? { next: textOf(value.taskPage.next), previous: textOf(value.taskPage.previous),
      offset: Number(value.taskPage.offset), total: Number(value.taskPage.total) } : undefined,
    dashboard: isRecord(value.dashboard) ? value.dashboard : undefined,
    qualityRules: normalizeQuality(value.qualityRules),
    reviewError: typeof value.reviewError === "string" ? value.reviewError : null,
    reviewHistory: Array.isArray(value.reviewHistory) ? value.reviewHistory.flatMap((item) => {
      if (!isRecord(item)) return [];
      const decision = normalizeDecision(item);
      return decision === null ? [] : [{ decision, workflowPath: textOf(item.workflowPath), ruleId: textOf(item.ruleId),
        lifecycle: normalizeLinks(item.lifecycle) }];
    }) : [],
    plans: Array.isArray(value.plans)
      ? value.plans.flatMap((item): ReviewPlan[] => {
          const plan = normalizePlan(item);
          return plan === null ? [] : [plan];
        })
      : [],
    changes: Array.isArray(value.changes)
      ? value.changes.flatMap((item): ReviewChange[] => {
          const change = normalizeChange(item);
          return change === null ? [] : [change];
        })
      : [],
  };
}

function mergePage(current: ReviewData, next: ReviewData, section: Section, id?: string): ReviewData {
  if (current.bindingId !== next.bindingId || current.root !== next.root || !current.pages || !next.pages) {
    throw new Error("WORKSPACE_CHANGED");
  }
  const merged = { ...current, billingUsage: next.billingUsage,
    ...(!next.billingUsage ? { monthlyUsage: undefined, csvUsage: undefined,
      costs: current.costs?.filter(row => row.key !== "discount") } : {}),
    localApplyEnabled: next.localApplyEnabled, networkEnabled: next.networkEnabled, displayCurrency: next.displayCurrency };
  if (section === "plan" || section === "change") {
    const plan = next.plans[0], change = next.changes[0];
    if (section === "plan" && plan && plan.id === id && !plan.deferred) {
      const plans = current.plans.map(row => row.id === id ? plan : row);
      if (!plans.includes(plan)) plans.unshift(plan);
      return { ...merged, plans };
    }
    if (section === "change" && change && change.changeId === id && !change.deferred) {
      const changes = current.changes.map(row => row.changeId === id ? change : row);
      if (!changes.includes(change)) changes.unshift(change);
      return { ...merged, changes };
    }
    throw new Error("INVALID_REVIEW_DETAIL");
  }
  const pages = { ...current.pages, [section]: next.pages[section] };
  function append<T>(rows: readonly T[], more: readonly T[], key: (item: T) => string) {
    const ids = new Set(rows.map(key));
    return [...rows, ...more.filter(row => !ids.has(key(row)))];
  }
  if (section === "plans") return { ...merged, pages, plans: append(current.plans, next.plans, row => row.id) };
  if (section === "changes") return { ...merged, pages, changes: append(current.changes, next.changes, row => row.changeId) };
  return { ...merged, pages, reviewError: next.reviewError, reviewHistory: append(current.reviewHistory, next.reviewHistory, row => row.decision.id) };
}

function actionFeedback(value: unknown, t: Translate): ActionFeedback {
  if (!isRecord(value)) return { state: t("metric.unknown"), reasons: [t("page.malformed")] };
  const state = textOf(value.state, t("metric.unknown"));
  const reasons = stringsOf(value.reasons);
  if (typeof value.reason === "string" && value.reason.length > 0 && !reasons.includes(value.reason)) {
    reasons.push(value.reason);
  }
  if (reasons.length === 0 && typeof value.message === "string" && value.message.length > 0) reasons.push(value.message);
  const planId = textOf(value.planId);
  return { state, reasons, ...(/^[A-Za-z0-9_-]+$/.test(planId) ? { planId } : {}) };
}

function PrepareFinding({ finding, reportId, busy, t, submit }: {
  finding: ReviewFinding; reportId: string; busy: boolean; t: Translate; submit: (request: PrepareRequest) => void;
}): unknown {
  const [ciOnly, setCiOnly] = React.useState(false);
  const [replaceSafe, setReplaceSafe] = React.useState(false);
  const [temporary, setTemporary] = React.useState(false);
  const [days, setDays] = React.useState("");
  const consumerMinDays = Number(days);
  const checkbox = (key: string, checked: boolean, change: (value: boolean) => void) => React.createElement("label", { className: "ci-diet-rule" },
    React.createElement("input", { type: "checkbox", className: "ci-diet-checkbox", checked, disabled: busy,
      onChange: (event: { currentTarget: { checked: boolean } }) => change(event.currentTarget.checked) }), t(key));
  const ready = finding.ruleId === "CD001" ? ciOnly && replaceSafe
    : finding.ruleId === "CD008" ? temporary && /^\d+$/.test(days) && Number.isSafeInteger(consumerMinDays) && consumerMinDays > 0 : true;
  return React.createElement("section", { className: "ci-diet-review-prepare" },
    React.createElement("h4", { className: "ci-diet-label" }, t("prepare.open")),
    finding.ruleId === "CD001" ? React.createElement("div", { className: "ci-diet-stack-sm" },
      checkbox("prepare.ciOnly", ciOnly, setCiOnly),
      checkbox("prepare.replaceSafe", replaceSafe, setReplaceSafe)) : null,
    finding.ruleId === "CD008" ? React.createElement("div", { className: "ci-diet-stack-sm" },
      checkbox("prepare.temporary", temporary, setTemporary),
      React.createElement("label", { className: "ci-diet-review-prepare-days" }, t("prepare.consumerDays"), React.createElement("input", {
        type: "number", className: "ci-diet-input", min: 1, step: 1, value: days, disabled: busy,
        onChange: (event: { currentTarget: { value: string } }) => setDays(event.currentTarget.value),
      }))) : null,
    React.createElement("button", { type: "button", className: "ci-diet-save", disabled: busy || !ready,
      onClick: () => submit({ reportId, ...(finding.ruleId === "CD001" ? { ciOnly, replaceSafe } : {}),
        ...(finding.ruleId === "CD008" ? { consumerMinDays } : {}) }) }, t("prepare.save")));
}

function DecisionForm({ reportId, busy, t, submit }: {
  reportId: string; busy: boolean; t: Translate; submit: (request: EvaluateRequest) => void;
}): unknown {
  const [verdict, setVerdict] = React.useState<ReviewVerdict | null>(null);
  const [reason, setReason] = React.useState("");
  const [days, setDays] = React.useState("");
  const lengthValid = days === "" || (/^[1-9][0-9]{0,2}$/.test(days) && Number(days) <= 365);
  return React.createElement("section", { className: "ci-diet-decision-editor" },
    React.createElement("div", { className: "ci-diet-verdicts", role: "group", "aria-label": t("review.verdict") },
      React.createElement("span", { className: "ci-diet-label" }, t("review.open")),
      VERDICTS.map(value => React.createElement("button", { type: "button", key: value,
        className: "ci-diet-discard", disabled: busy, "aria-pressed": value === verdict,
        onClick: () => setVerdict(value === verdict ? null : value) }, t("review." + value)))),
    verdict === null ? null : React.createElement("div", { className: "ci-diet-review-decision" },
      React.createElement("label", null, t("review.reason"),
        React.createElement("textarea", { className: "ci-diet-input", rows: 2, maxLength: 1000, value: reason, disabled: busy,
          onChange: (event: { target: { value: string } }) => setReason(event.target.value) })),
      verdict === "valid" ? null : React.createElement("label", null, t("review.days"),
        React.createElement("input", { className: "ci-diet-input", type: "number", min: 1, max: 365, value: days, disabled: busy,
          onChange: (event: { target: { value: string } }) => setDays(event.target.value) })),
      React.createElement("button", { type: "button", className: "ci-diet-discard",
        disabled: busy || reason.trim() === "" || (verdict !== "valid" && !lengthValid),
        onClick: () => submit({ reportId, verdict, reason, ...(verdict === "valid" || days === "" ? {} : { suppressDays: Number(days) }) }),
      }, t("review.save"))));
}

function reviewLinks(links: FindingLinks | null, t: Translate, open: (section: "plan" | "change", id: string) => void): unknown {
  if (links === null) return null;
  return React.createElement("ul", { className: "ci-diet-review-reasons" },
    links.planIds.map((id) => React.createElement("li", { key: id },
      React.createElement("a", { href: "#ci-diet-plan-" + id, onClick: () => open("plan", id) }, t("prepare.view") + " · " + id))),
    links.changes.map(({ changeId, state, measuredAt }) => React.createElement("li", { key: changeId },
      React.createElement("a", { href: "#ci-diet-change-" + changeId, onClick: () => open("change", changeId) }, t("changes.change") + " · " + changeId + " · " + state),
      measuredAt === null ? null : [" · ", React.createElement("a", { key: "effect", href: "#ci-diet-effect-" + changeId, onClick: () => open("change", changeId) }, t("measure.title"))])));
}

function decisionSummary(decision: FindingDecision, t: Translate): string {
  return t("review." + decision.verdict) + " · " + decision.reason + " · " + decision.at +
    (decision.expiresAt === null ? "" : " · " + t("review.expires", { at: decision.expiresAt }));
}

function deniedState(state: string): boolean {
  return /denied|refus|block|fail|error|conflict|recovery/i.test(state);
}

function metaRow(label: string, value: string, key: string): unknown {
  return [
    React.createElement("span", { key: key + "-key", className: "ci-diet-meta-key" }, label),
    React.createElement("span", { key: key + "-value", className: "ci-diet-meta-value" }, value),
  ];
}

function notice(title: string, body: string): unknown {
  return React.createElement(
    "div",
    { className: "ci-diet-notice" },
    React.createElement("h2", { className: "ci-diet-group-title" }, title),
    React.createElement("p", { className: "ci-diet-group-desc" }, body),
  );
}

export function ReviewPage(props: { ctx: ReviewContext }): unknown {
  const { ctx } = props;
  const t = translateWith(REVIEW_DICTIONARIES.en, ctx.locale?.bind(REVIEW_NS));
  const sessionId = ctx.useSessionId();
  const portfolio = usePortfolioReview(ctx, sessionId, t);
  const [phase, setPhase] = React.useState<"loading" | "ready" | "no-session" | "error">(
    sessionId === undefined ? "no-session" : "loading",
  );
  const [data, setData] = React.useState<ReviewData | null>(null);
  const [loadedSessionId, setLoadedSessionId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [feedback, setFeedback] = React.useState<ActionFeedback | null>(null);
  const [confirmations, setConfirmations] = React.useState<Record<string, string>>({});
  const [revertId, setRevertId] = React.useState("");
  const [selections, setSelections] = React.useState<Record<string, { before: string; after: string }>>({});
  const [suggestions, setSuggestions] = React.useState<Record<string, SampleSuggestion>>({});
  const [screen, setScreen] = React.useState<Screen | null>(null);
  const [goal, setGoal] = React.useState<Goal>("cost");
  const [query, setQuery] = React.useState(emptyQuery);
  function navigate(next: Screen) {
    setScreen(next);
    setQuery(emptyQuery);
  }
  const [comparePrice, setComparePrice] = React.useState(false);
  const [showStatic, setShowStatic] = React.useState(false);
  const [showQuality, setShowQuality] = React.useState(false);
  const [showHidden, setShowHidden] = React.useState(false);
  const generationRef = React.useRef(0);
  const [clock, tick] = React.useState(0);
  const renderedAt = Date.now();

  async function requestSection(currentSession: string, current: ReviewData, section: Section, id?: string) {
    const after = section === "plan" || section === "change" ? undefined : current.pages?.[section];
    const response = await ctx.connection.rpc.call("/api", "ci-diet-review", {
      action: "load", compact: true, section, sessionId: currentSession, ...(id ? { id } : {}), ...(after ? { after } : {}),
    });
    if (!response.ok) throw new Error(response.error.message || t("page.loadFailed"));
    const next = normalizeReview(response.value);
    if (!next) throw new Error(t("page.malformed"));
    return mergePage(current, next, section, id);
  }

  async function load(currentSession: string, generation: number, options: LoadOptions = {}): Promise<void> {
    const { preserveError, focus, quality = showQuality, dashboard, reliability = goal === "reliability", costs, diagnose } = options;
    if (generationRef.current !== generation) return;
    setRefreshing(true);
    try {
      const response = await ctx.connection.rpc.call("/api", "ci-diet-review", diagnose
        ? { action: "diagnose", sessionId: currentSession, candidates: true }
        : { action: "load", compact: true, candidates: true,
        sessionId: currentSession,
        ...(quality ? { quality } : {}),
        ...(costs ? { costs } : {}),
        ...(dashboard ? { dashboard, ...(options.taskCursor ? { taskCursor: options.taskCursor } : {}) } : {}),
        ...(reliability ? { reliability } : {}),
      });
      if (generationRef.current !== generation) return;
      if (!response.ok) {
        setData(null);
        setPhase("error");
        setError(response.error.message || t("page.loadFailed"));
        return;
      }
      const next = normalizeReview(response.value);
      if (next === null) {
        setData(null);
        setPhase("error");
        setError(t("page.malformed"));
        return;
      }
      if (diagnose) {
        setShowStatic(next.diagnosis !== undefined && !["synced", "partial", "newer"].includes(next.diagnosis.status)
          && next.staticReport !== null);
        setShowQuality(false);
        if (goal === "reliability") setGoal("cost");
      } else if (next.staticReport === null) {
        setShowStatic(false);
      }
      setData(next);
      setLoadedSessionId(currentSession);
      setPhase("ready");
      if (!preserveError) setError(null);
      if (next.pages && focus) {
        try {
          const expanded = await requestSection(currentSession, next, focus.section, focus.id);
          if (generationRef.current === generation) setData(expanded);
        } catch (cause) {
          if (generationRef.current === generation) setError(cause instanceof Error ? cause.message : t("page.loadFailed"));
        }
      }
    } catch (cause) {
      if (generationRef.current !== generation) return;
      setData(null);
      setPhase("error");
      setError(cause instanceof Error && cause.message.length > 0 ? cause.message : t("page.loadFailed"));
    } finally {
      if (generationRef.current === generation) setRefreshing(false);
    }
  }

  React.useEffect(() => {
    const generation = ++generationRef.current;
    setData(null);
    setLoadedSessionId(null);
    setError(null);
    setBusy(false);
    setRefreshing(false);
    setFeedback(null);
    setConfirmations({});
    setRevertId("");
    setSelections({});
    setSuggestions({});
    setScreen(null);
    setQuery(emptyQuery);
    setShowStatic(false);
    setShowQuality(false);
    setShowHidden(false);
    if (sessionId === undefined) {
      setPhase("no-session");
      return () => {
        if (generationRef.current === generation) generationRef.current += 1;
      };
    }
    setPhase("loading");
    void load(sessionId, generation, { quality: false });
    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [sessionId]);

  async function fetchSection(current: ReviewData, section: Section, id?: string) {
    if (busy || refreshing || !sessionId || !current.pages) return;
    const generation = generationRef.current;
    setBusy(true);
    setError(null);
    try {
      const updated = await requestSection(sessionId, current, section, id);
      if (generationRef.current === generation) {
        setData(updated);
        return updated;
      }
    } catch (cause) {
      if (generationRef.current === generation) setError(cause instanceof Error ? cause.message : t("page.loadFailed"));
    } finally {
      if (generationRef.current === generation) setBusy(false);
    }
  }

  function isGuided(id: string) {
    const draft = selections[id];
    return draft && matchingProposal(suggestions[id], selectedRunIds(draft.before), selectedRunIds(draft.after));
  }

  function discardRecommendation(id: string) {
    if (isGuided(id)) setSelections(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setSuggestions(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  async function perform(action: ReviewAction, id?: string, confirmation?: string, details?: MeasureRequest | PrepareRequest | EvaluateRequest): Promise<void> {
    if (busy || refreshing || sessionId === undefined) return;
    const generation = generationRef.current;
    setBusy(true);
    setError(null);
    setFeedback({ state: "running", reasons: [] });
    let preserveError = false;
    let focus: LoadOptions["focus"];
    try {
      if (action === "suggest" && id) discardRecommendation(id);
      const payload: Record<string, unknown> = { action, sessionId };
      if (id !== undefined) payload.id = id;
      if (confirmation !== undefined) payload.confirmation = confirmation;
      if (details !== undefined) Object.assign(payload, details);
      const response = await ctx.connection.rpc.call("/api", "ci-diet-review", payload);
      if (generationRef.current !== generation) return;
      if (!response.ok) throw new Error(response.error.message || t("page.loadFailed"));
      if (action === "suggest" && id !== undefined) {
        const next = response.value;
        if (!isSampleSuggestion(next)) throw new Error(t("page.malformed"));
        setSuggestions((current) => ({ ...current, [id]: next }));
        if (next.state === "ready") setSelections((current) => ({ ...current, [id]: {
          before: next.before.map((run) => run.id).join(", "), after: next.after.map((run) => run.id).join(", "),
        } }));
        setFeedback(null);
      } else {
        const feedback = actionFeedback(response.value, t);
        setFeedback(feedback);
        if (action === "prepare" && feedback.planId) navigate("approvals");
        if (action === "apply" && feedback.state === "applied") navigate("results");
        if (action === "prepare" && feedback.planId) focus = { section: "plan", id: feedback.planId };
        if (action === "approve" && id) focus = { section: "plan", id };
        if (action === "measure" && id) focus = { section: "change", id };
      }
    } catch (cause) {
      if (generationRef.current !== generation) return;
      preserveError = true;
      const detail = cause instanceof Error && cause.message.length > 0 ? cause.message : t("page.loadFailed");
      const changed = action === "measure" && detail.includes("MEASUREMENT_SUGGESTION_CHANGED");
      if (changed && id) discardRecommendation(id);
      const message = changed ? t("measure.changed") : detail;
      setError(message);
      setFeedback({ state: "error", reasons: [message] });
    }
    if (action !== "suggest" && generationRef.current === generation) await load(sessionId, generation, { preserveError, focus });
    if (generationRef.current === generation) setBusy(false);
  }

  function refresh(): void {
    if (sessionId === undefined || busy) return;
    const generation = ++generationRef.current;
    setError(null);
    setPhase("loading");
    void load(sessionId, generation);
  }

  const bodyChildren: unknown[] = [];
  let headerNav: unknown = null;
  let bodyKey: Screen | undefined;

  if (feedback !== null && loadedSessionId === sessionId) {
    const isDenied = deniedState(feedback.state);
    bodyChildren.push(React.createElement(
      "div",
      {
        key: "feedback",
        className: "ci-diet-review-feedback ci-diet-tonal" + (isDenied ? " is-error" : ""),
        role: isDenied ? "alert" : "status",
        "aria-live": "polite",
      },
      React.createElement(
        "strong",
        null,
        feedback.state === "running"
          ? t("action.running")
          : t(isDenied ? "action.denied" : "action.completed", { state: feedback.state }),
      ),
      feedback.reasons.length > 0
        ? React.createElement(
            "ul",
            { className: "ci-diet-review-reasons" },
            feedback.reasons.map((reason, index) => React.createElement("li", { key: index }, reason)),
          )
        : null,
      feedback.planId === undefined ? null : React.createElement("a", { href: "#ci-diet-plan-" + feedback.planId, onClick: () => {
        navigate("approvals");
        if (data?.pages && feedback.planId) void fetchSection(data, "plan", feedback.planId);
      } }, t("prepare.view")),
    ));
  }

  if (error !== null) {
    bodyChildren.push(React.createElement("div", { key: "error", className: "ci-diet-review-error", role: "alert" }, error));
  }

  const visibleData = data !== null && loadedSessionId === sessionId ? data : null;
  const report = !visibleData || screen === "approvals" || screen === "results" ? null
    : screen === "candidates" && showQuality && visibleData.qualityReport ? visibleData.qualityReport
    : showStatic && visibleData.staticReport ? visibleData.staticReport : visibleData.report;
  const view = useCandidates(ctx, sessionId, visibleData, report, {
    goal: screen !== "candidates" && goal === "reliability" ? "cost" : goal, showHidden: screen === "candidates" && showHidden, query: screen === "candidates" ? query : emptyQuery,
  }, normalizeReport, t);
  const pageExpiry = view?.page?.expires;
  React.useEffect(() => {
    let next = Infinity;
    const consider = (time: number) => { if (time > renderedAt && time < next) next = time; };
    if (pageExpiry != null) consider(pageExpiry);
    for (const plan of visibleData?.plans ?? []) {
      consider(Date.parse(plan.expiresAt));
      consider(Date.parse(plan.approvalExpiresAt));
    }
    for (const finding of report?.findings ?? []) {
      if (finding.suppression === "active" && finding.decision?.expiresAt) consider(Date.parse(finding.decision.expiresAt));
    }
    if (visibleData?.monthlyUsage) {
      const collected = Date.parse(visibleData.monthlyUsage.collectedAt);
      consider(collected);
      consider(collected + USAGE_TTL_MS);
      const now = new Date(renderedAt);
      consider(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    }
    if (!Number.isFinite(next)) return;
    const timer = setInterval(() => {
      if (Date.now() < next) return;
      clearInterval(timer);
      tick(value => value + 1);
    }, Math.min(2147483647, Math.max(1, next - Date.now())));
    return () => clearInterval(timer);
  }, [visibleData, report, pageExpiry, clock]);
  if (sessionId === undefined) {
    bodyChildren.push(React.createElement("div", { key: "no-session" }, notice(t("page.noSessionTitle"), t("page.noSessionBody"))));
  } else if (visibleData === null && (phase === "loading" || data !== null)) {
    bodyChildren.push(React.createElement("div", { key: "loading", className: "ci-diet-notice" }, t("page.loading")));
  } else if (visibleData === null) {
    bodyChildren.push(React.createElement("div", { key: "failed" }, notice(t("page.noReportTitle"), t("page.noReportBody") + " " + t("view.doctor"))));
  } else {
    const review = visibleData;
    const requestButton = (section: Section, label: string, id?: string) => React.createElement("button", {
      type: "button", className: "ci-diet-discard", disabled: busy || refreshing,
      onClick: () => { void fetchSection(review, section, id); },
    }, label);
    const more = (section: "plans" | "changes" | "history") =>
      review.pages?.[section] ? requestButton(section, t("page.more")) : null;
    const openLink = (section: "plan" | "change", id: string) => {
      navigate(section === "plan" ? "approvals" : "results");
      if (review.pages) void fetchSection(review, section, id);
    };
    const active = screen ?? (review.report ? "overview" : review.plans.length ? "approvals" : review.changes.length ? "results" : "overview");
    async function openTask(item: DashboardTask) {
      if (busy || refreshing || !item.id) return;
      const candidate = item.stage === "candidates";
      const plan = item.stage === "approvals";
      navigate(candidate ? "candidates" : plan ? "approvals" : "results");
      setQuery({ ...emptyQuery, search: item.id });
      if (candidate) {
        setGoal("cost");
        setShowQuality(false);
        setShowStatic(review.staticReport?.reportId === item.reportId);
        return;
      }
      const detail = review.pages ? await fetchSection(review, plan ? "plan" : "change", item.id) : review;
      const edited = selections[item.id] && !isGuided(item.id);
      if (!plan && (item.stage === "ready" || item.stage === "remeasure") && !edited
        && detail?.changes.some(change => change.changeId === item.id && change.state === "APPLIED")) {
        await perform("suggest", item.id);
      }
    }
    bodyKey = active;
    headerNav = navigation(active, navigate, t);
    const journal = { review, query, setQuery, t, busy: busy || refreshing, more, requestButton, perform };
    if (active === "approvals") {
      bodyChildren.push(approvalsView({ ...journal, confirmations, setConfirmations }));
    } else if (active === "results") {
      bodyChildren.push(resultsView({ ...journal, selections, suggestions, setSelections, revertId, setRevertId }));
    } else {
      const locale = t("currency.locale");
      const currency = displayCurrency(locale, review.displayCurrency);
      const modeSwitch = report === null
        ? null
        : review.staticReport === null || report.mode === "quality"
          ? React.createElement("span", { className: "ci-diet-inline-meta" }, t("report.mode." + report.mode))
          : React.createElement("div", { className: "ci-diet-report-modes", role: "group", "aria-label": t("report.mode.label") },
              React.createElement("button", { type: "button", className: "ci-diet-discard", "aria-pressed": !showStatic,
                onClick: () => { setQuery(emptyQuery); setShowStatic(false); } }, t("report.mode.history")),
              React.createElement("button", { type: "button", className: "ci-diet-discard", "aria-pressed": showStatic,
                onClick: () => { setQuery(emptyQuery); setShowStatic(true); } }, t("report.mode.static")));

      if (review.reviewError !== null) bodyChildren.push(React.createElement("p", { key: "review-error", className: "ci-diet-error", role: "alert" }, review.reviewError));

      if (active === "overview") {
        // Core purpose: run analysis/sync, switch report source, and jump straight to candidates.
        const d = review.diagnosis;
        const priceVersion = showStatic && review.staticReport ? review.staticPriceVersion : review.priceVersion;
        const parts = report && view
          ? overviewSections(report, view.total - view.hidden, view.pending || view.error ? undefined : view.top,
              () => {
                setShowQuality(false);
                setShowHidden(false);
                if (goal === "reliability") setGoal("cost");
                navigate("candidates");
              }, t, currency, review.networkEnabled, view.ranked > 0,
              report === review.report ? review.monthlyUsage : undefined, report === review.report ? review.csvUsage : undefined)
          : null;

        bodyChildren.push(React.createElement("section", { key: "overview-lead", className: "ci-diet-overview-lead" },
          React.createElement("div", { className: "ci-diet-report-tools" },
            !review.repository && !modeSwitch ? null : React.createElement("div", { className: "ci-diet-source" },
              review.repository ? React.createElement("strong", null, review.repository) : null, modeSwitch),
            React.createElement("button", { type: "button", className: "ci-diet-save", disabled: busy || refreshing,
              onClick: () => void load(sessionId, generationRef.current, { diagnose: true }) },
              t(review.networkEnabled ? "start.sync" : "start.scan"))),
          !review.networkEnabled ? React.createElement("p", { className: "ci-diet-group-desc" }, t("start.enableNetwork")) : null,
          d ? React.createElement("p", { className: "ci-diet-group-desc", role: "status" },
            t("start." + d.status) + " · " + t("start.count", { workflows: d.workflows, skipped: d.skipped, findings: d.findings })) : null,
          report && view && !view.pending && !view.error ? comparison(report, view.visible, comparePrice, setComparePrice, id => {
            setShowHidden(false);
            setShowQuality(false);
            if (goal === "reliability") setGoal("cost");
            navigate("candidates");
            setQuery({ ...emptyQuery, search: id });
          }, t) : null,
          parts?.lead ?? null));

        // Supporting 1: unified metrics table plus monthly actual usage kept visually distinct.
        if (parts) bodyChildren.push(React.createElement("div", {
          key: "metrics-band", className: "ci-diet-stack-md",
        }, parts.metrics));

        // Supporting 2: coverage gaps and single consolidated context metadata grid.
        if (report === null && !review.diagnosis) {
          bodyChildren.push(React.createElement("div", { key: "no-report" }, notice(t("page.noReportTitle"), t("start.firstReport"))));
        }
        bodyChildren.push(React.createElement("section", { key: "context", className: "ci-diet-group" },
          parts?.coverage ?? null,
          parts?.command ?? null,
          React.createElement("div", { className: "ci-diet-meta", style: parts ? { marginTop: "14px" } : undefined },
            metaRow(t("page.workspace"), review.root, "root"),

            metaRow(t("page.binding"), review.bindingId ?? t("plan.none"), "binding"),
            metaRow(t("page.localApply"), review.localApplyEnabled ? t("page.on") : t("page.off"), "apply"),
            metaRow(t("start.usage"), t(review.billingUsage ? "page.on" : "page.off"), "usage"),
            priceVersion ? metaRow(t("start.pricing"), priceVersion, "price") : null,
            report ? metaRow(t("report.generated"), report.generatedAt, "generated") : null,
            report ? metaRow(t("report.id"), report.reportId, "report-id") : null)));

        // Supporting 3: optional on-demand tools grouped in one secondary tonal zone.
        const showCosts = !showStatic && review.bindingId && review.report?.mode === "history";
        if (review.bindingId) {
          bodyChildren.push(React.createElement("section", { key: "tools", className: "ci-diet-tools-zone" },
            showCosts ? React.createElement("div", { key: "costs", className: "ci-diet-stack-md" },
              React.createElement("div", { className: "ci-diet-action-row" },
                React.createElement("button", { type: "button", className: "ci-diet-discard", disabled: busy || refreshing,
                  onClick: () => void load(sessionId, generationRef.current, { costs: true }) }, t("advice.title"))),
              review.costs ? React.createElement("p", { className: "ci-diet-field-help" }, t("advice.note")) : null,
              review.costs ? React.createElement("div", { className: "ci-diet-meta" }, ...review.costs.map((row, i) => {
                const usd = row.microUsd === null ? null : (row.microUsd / 1e6).toFixed(6);
                const local = usd && convertedUsd(usd.replace(/^-/, ""), currency, locale);
                return metaRow(t("advice." + row.key), [row.text, usd && usd + " USD",
                  local && (usd?.startsWith("-") ? "−" : "") + local].filter(Boolean).join(" · "), "advice" + i);
              })) : null,
              review.costs && currency !== "USD" ? React.createElement("p", { className: "ci-diet-field-help" }, rateNote(currency, locale)) : null) : null,
            React.createElement("div", { key: "dashboard", className: "ci-diet-stack-md" },
              React.createElement("div", { className: "ci-diet-action-row" },
                React.createElement("button", { type: "button", className: "ci-diet-discard", disabled: busy || refreshing,
                  onClick: () => void load(sessionId, generationRef.current, { dashboard: true }) }, t("dashboard.title"))),
              review.dashboard && Object.keys(review.dashboard).length > 0
                ? React.createElement("div", { className: "ci-diet-meta" },
                    Object.entries(review.dashboard).map(([key, value]) => metaRow(t("dashboard." + key), String(value), key)))
                : null,
              (review.tasks ?? []).map(item => React.createElement("div", {
                key: item.stage + item.id, className: "ci-diet-task ci-diet-review-wrap" },
                React.createElement("button", { type: "button", className: "ci-diet-discard", disabled: busy || refreshing,
                  onClick: () => void openTask(item) }, t("dashboard." + item.stage) + " · " + item.file),
                React.createElement("span", { className: "ci-diet-field-help" }, [
                  item.degraded ? t("dashboard.drift") : "", item.outcome === "slower" ? t("dashboard.slower") : "",
                  item.reason ? t("measure.hold." + item.reason) : "",
                  item.timingsPerPhase === null ? "" : t("measure.timingSamples") + " ≥ " + item.timingsPerPhase,
                  item.id,
                ].filter(Boolean).join(" · ")),
                React.createElement("code", { className: "ci-diet-next-action" }, item.command))),
              review.taskPage && (review.taskPage.previous || review.taskPage.next)
                ? React.createElement("div", { className: "ci-diet-action-row" },
                    React.createElement("span", { className: "ci-diet-field-help" },
                      (review.taskPage.offset + 1) + "–" + (review.taskPage.offset + (review.tasks?.length ?? 0)) + " / " + review.taskPage.total),
                    ...(["previous", "next"] as const).map(direction => {
                      const taskCursor = review.taskPage?.[direction];
                      return React.createElement("button", { type: "button", key: direction, className: "ci-diet-discard",
                        disabled: !taskCursor || busy || refreshing, onClick: () => taskCursor &&
                          void load(sessionId, generationRef.current, { dashboard: true, taskCursor }) }, t("view." + direction));
                    })) : null)));
        }
        bodyChildren.push(portfolio);
      } else {
        bodyChildren.push(React.createElement("div", { key: "source", className: "ci-diet-source-bar" },
          modeSwitch,
          report ? React.createElement("time", { className: "ci-diet-inline-meta", dateTime: report.generatedAt,
            title: report.generatedAt }, t("report.generated") + " · " + report.generatedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")) : null,
          review.bindingId === null ? null :
            React.createElement("button", { type: "button", className: "ci-diet-discard", disabled: busy || refreshing, "aria-pressed": showQuality,
              onClick: () => {
                setQuery(emptyQuery);
                setShowQuality(!showQuality);
                if (!showQuality) void load(sessionId, generationRef.current, { quality: true });
              } }, t("review.quality"))));
        if (showQuality && review.qualityReport === null && !refreshing) bodyChildren.push(
          React.createElement("p", { key: "missing", className: "ci-diet-field-help" }, t("review.qualityMissing")));
        if (showQuality && review.qualityRules.length > 0) bodyChildren.push(React.createElement("section", { key: "quality-counts", className: "ci-diet-group" },
          ...review.qualityRules.map((rule) => React.createElement("section", { key: rule.ruleId, className: "ci-diet-quality" },
            React.createElement("h3", { className: "ci-diet-label" }, t("review.qualitySummary", { rule: rule.ruleId, candidates: rule.candidates, decided: rule.decided,
              rate: rule.falsePositiveRate === null ? t("status.unavailable") : (rule.falsePositiveRate * 100).toFixed(1) + "%" })),
            React.createElement("ul", { className: "ci-diet-review-reasons" }, rule.details.map((detail, index) =>
              React.createElement("li", { key: index }, detail)))))));

        if (!report || !view) {
          bodyChildren.push(React.createElement("div", { key: "no-report" }, notice(t("page.noReportTitle"), t("page.noReportBody") + " " + t("view.doctor"))));
        } else {
          if (currency !== "USD" && view.priced) {
            bodyChildren.push(React.createElement("p", { key: "currency", className: "ci-diet-field-help" },
              rateNote(currency, locale)));
          }
          const candidates = { visible: view.visible, controls: candidateControls(view, query, setQuery, t),
            unavailable: view.pending || !!view.error };
          const renderFinding = (finding: ReviewFinding, index: number) => React.createElement(
            "article",
            { key: report.reportId + ":" + (finding.id || index), tabIndex: -1, className: "ci-diet-review-finding" },
            React.createElement("div", { className: "ci-diet-stack-sm" },
              React.createElement("h3", { className: "ci-diet-group-title" }, finding.title),
              React.createElement("p", { className: "ci-diet-inline-meta" },
                React.createElement("span", null, finding.ruleId),
                React.createElement("span", null, finding.workflowPath),
                finding.target?.jobKey == null ? null : React.createElement("span", null,
                  t("prepare.job", { job: finding.target.jobKey }) + (finding.target.stepIndex === null ? "" : " · " + t("prepare.step", { step: finding.target.stepIndex + 1 }))))),
            finding.priority ? React.createElement("div", { className: "ci-diet-stack-sm" },
              React.createElement("div", { className: "ci-diet-priority-grid" },
                priorityRows(finding.priority, t, currency).map(([label, value]) =>
                  React.createElement("div", { key: label, className: "ci-diet-priority-item" },
                    React.createElement("span", { className: "ci-diet-priority-key" }, label),
                    React.createElement("span", { className: "ci-diet-priority-val" }, value)))),
              finding.priority.blockers.length > 0
                ? React.createElement("ul", { className: "ci-diet-review-reasons" },
                    finding.priority.blockers.map((blocker, i) => React.createElement("li", { key: i }, blocker)))
                : null) : null,
            React.createElement("p", { className: "ci-diet-review-prose" }, finding.renderedText),
            finding.decision === null ? null : React.createElement("p", { className: "ci-diet-field-help ci-diet-review-wrap" }, decisionSummary(finding.decision, t)),
            suppressionStatus(finding) === null ? null : React.createElement("p", { className: "ci-diet-inline-meta" }, t("review.suppression." + suppressionStatus(finding))),
            reviewLinks(finding.lifecycle, t, openLink),
            review.reviewError !== null ? null : React.createElement(DecisionForm, { key: finding.decision?.id ?? "new", reportId: report.reportId,
              busy: busy || refreshing, t, submit: (details: EvaluateRequest) => { void perform("evaluate", finding.id, undefined, details); } }),
            finding.canPrepare ? React.createElement(PrepareFinding, { finding, reportId: report.reportId, busy: busy || refreshing,
              t, submit: (details: PrepareRequest) => { void perform("prepare", finding.id, undefined, details); } }) : null,
          );

          bodyChildren.push(React.createElement(
            "section",
            { key: "report", className: "ci-diet-group" },
            React.createElement("div", { className: "ci-diet-goal-row" },
              React.createElement("label", { className: "ci-diet-label", htmlFor: "ci-diet-goal-select" }, t("view.goal")),
              React.createElement("select", { id: "ci-diet-goal-select", className: "ci-diet-input", value: goal, disabled: busy || refreshing,
                "aria-label": t("view.goal"), onChange: (e: { target: { value: string } }) => {
                  const chosen = parseGoal(e.target.value);
                  setGoal(chosen);
                  if (chosen === "reliability") void load(sessionId, generationRef.current, { reliability: true });
                } },
                GOALS.map(g => React.createElement("option", { key: g, value: g }, t("goal." + g))))),
            goal === "reliability" ? React.createElement("section", { className: "ci-diet-group" },
              React.createElement("h3", { className: "ci-diet-group-title" }, "CD010 · " + t("goal.reliability")),
              !review.retries
                ? React.createElement("code", { className: "ci-diet-next-action" }, "ci-diet sync --network")
                : React.createElement("p", { className: "ci-diet-field-help" }, "ci-diet report --focus retries"),
              ...(review.retries ?? []).map((row, i) => React.createElement("p", { key: i, className: "ci-diet-group-desc ci-diet-review-wrap" }, row)))
            : candidateGroups(candidates, view.hidden, showHidden, () => setShowHidden(!showHidden),
                view.total, renderFinding, t),
            React.createElement("p", { className: "ci-diet-inline-meta" }, t("report.id") + ": " + report.reportId),
          ));
        }

        if (review.pages && review.pages.historyCount > 0 && review.reviewHistory.length === 0) {
          bodyChildren.push(React.createElement("section", { key: "show-history", className: "ci-diet-group" },
            requestButton("history", t("review.history") + " (" + review.pages.historyCount + ")")));
        }
        if (review.reviewHistory.length > 0) bodyChildren.push(React.createElement("section", { key: "review-history", className: "ci-diet-group" },
          React.createElement("h2", { className: "ci-diet-group-title" }, t("review.history")),
          review.reviewHistory.map(({ decision, workflowPath, ruleId, lifecycle }) => React.createElement("article",
            { key: decision.id, tabIndex: -1, className: "ci-diet-review-finding" },
            React.createElement("p", { className: "ci-diet-label" }, ruleId + " · " + workflowPath),
            React.createElement("p", { className: "ci-diet-group-desc ci-diet-review-wrap" }, decisionSummary(decision, t)),
            reviewLinks(lifecycle, t, openLink))), more("history")));
      }
    }
  }

  return React.createElement(
    "div",
    { className: "ci-diet-page ci-diet-review-page" },
    React.createElement("header", { className: "ci-diet-review-header" },
      React.createElement("div", { className: "ci-diet-heading-row" },
        React.createElement("h1", { className: "ci-diet-title" }, t("page.title")),
        React.createElement("span", { className: "ci-diet-status", role: "status" },
          busy ? t("action.running") : refreshing ? t("page.refreshing") : ""),
        React.createElement("button", { type: "button", className: "ci-diet-help",
          disabled: busy || refreshing || sessionId === undefined, onClick: refresh }, t("page.refresh"))),
      React.createElement("p", { className: "ci-diet-intro" }, t("page.intro")),
      headerNav,
    ),
    React.createElement("div", { key: bodyKey, className: "ci-diet-body ci-diet-review-body" }, bodyChildren),
  );
}

