import { isSampleSuggestion, measurementView, type SampleSuggestion } from "./measurement.ts";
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

interface ReviewFinding {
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

interface ReviewReport {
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

export interface ReviewData {
  readonly pages: Pages | null;
  readonly root: string;
  readonly bindingId: string | null;
  readonly localApplyEnabled: boolean;
  readonly networkEnabled: boolean;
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
const METRIC_KEYS = [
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
        const target = isRecord(item.target) ? {
          jobKey: typeof item.target.jobKey === "string" ? item.target.jobKey : null,
          stepIndex: typeof item.target.stepIndex === "number" && Number.isSafeInteger(item.target.stepIndex) ? item.target.stepIndex : null,
        } : null;
        return [{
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
  const rawMetrics = isRecord(value.metrics) ? value.metrics : {};
  const metrics: Record<string, ReviewMetric | null> = {};
  for (const key of METRIC_KEYS) metrics[key] = normalizeMetric(rawMetrics[key]);
  return {
    mode: value.mode === "history" || value.mode === "quality" ? value.mode : "static",
    reportId: textOf(value.reportId),
    generatedAt: textOf(value.generatedAt),
    findings,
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
    report: normalizeReport(value.report),
    staticReport: normalizeReport(value.staticReport),
    qualityReport: normalizeReport(value.qualityReport),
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
  const merged = { ...current, localApplyEnabled: next.localApplyEnabled, networkEnabled: next.networkEnabled };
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
  const checkbox = (key: string, checked: boolean, change: (value: boolean) => void) => React.createElement("label", null,
    React.createElement("input", { type: "checkbox", checked, disabled: busy,
      onChange: (event: { currentTarget: { checked: boolean } }) => change(event.currentTarget.checked) }), " " + t(key));
  const ready = finding.ruleId === "CD001" ? ciOnly && replaceSafe
    : finding.ruleId === "CD008" ? temporary && /^\d+$/.test(days) && Number.isSafeInteger(consumerMinDays) && consumerMinDays > 0 : true;
  return React.createElement("details", { className: "ci-diet-review-prepare" },
    React.createElement("summary", null, t("prepare.open")),
    finding.ruleId === "CD001" ? React.createElement("div", null,
      React.createElement("div", null, checkbox("prepare.ciOnly", ciOnly, setCiOnly)),
      React.createElement("div", null, checkbox("prepare.replaceSafe", replaceSafe, setReplaceSafe))) : null,
    finding.ruleId === "CD008" ? React.createElement("div", null,
      React.createElement("div", null, checkbox("prepare.temporary", temporary, setTemporary)),
      React.createElement("label", null, t("prepare.consumerDays") + " ", React.createElement("input", {
        type: "number", min: 1, step: 1, value: days, disabled: busy,
        onChange: (event: { currentTarget: { value: string } }) => setDays(event.currentTarget.value),
      }))) : null,
    React.createElement("button", { type: "button", className: "ci-diet-save", disabled: busy || !ready,
      onClick: () => submit({ reportId, ...(finding.ruleId === "CD001" ? { ciOnly, replaceSafe } : {}),
        ...(finding.ruleId === "CD008" ? { consumerMinDays } : {}) }) }, t("prepare.save")));
}

function DecisionForm({ reportId, busy, t, submit }: {
  reportId: string; busy: boolean; t: Translate; submit: (request: EvaluateRequest) => void;
}): unknown {
  const [verdict, setVerdict] = React.useState<ReviewVerdict>("valid");
  const [reason, setReason] = React.useState("");
  const [days, setDays] = React.useState("");
  const lengthValid = days === "" || (/^[1-9][0-9]{0,2}$/.test(days) && Number(days) <= 365);
  return React.createElement("details", null,
    React.createElement("summary", { className: "ci-diet-label" }, t("review.open")),
    React.createElement("div", { className: "ci-diet-review-decision" },
      React.createElement("label", null, t("review.verdict"),
        React.createElement("select", { className: "ci-diet-input", value: verdict, disabled: busy,
          onChange: (event: { target: { value: ReviewVerdict } }) => setVerdict(event.target.value) },
        VERDICTS.map((value) => React.createElement("option", { key: value, value }, t("review." + value))))),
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
      measuredAt === null ? null : [" · ", React.createElement("a", { key: "effect", href: "#ci-diet-effect-" + changeId }, t("measure.title"))])));
}

function suppressionStatus(finding: ReviewFinding): ReviewFinding["suppression"] {
  const expiresAt = finding.decision?.expiresAt;
  return finding.suppression === "active" && expiresAt != null && Date.parse(expiresAt) <= Date.now() ? "expired" : finding.suppression;
}

function decisionSummary(decision: FindingDecision, t: Translate): string {
  return t("review." + decision.verdict) + " · " + decision.reason + " · " + decision.at +
    (decision.expiresAt === null ? "" : " · " + t("review.expires", { at: decision.expiresAt }));
}

function deniedState(state: string): boolean {
  return /denied|refus|block|fail|error|conflict|recovery/i.test(state);
}

function digestSuffix(digest: string): string {
  return digest.slice(-12);
}

function planExpired(expiresAt: string): boolean {
  const timestamp = Date.parse(expiresAt);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

function metricValue(metric: ReviewMetric | null | undefined, key: string, t: Translate): string {
  if (key === "estimatedMarginalUsd" && metric?.status === "unknown" && metric.reason === "BILLING_ESTIMATE_UNCONFIGURED") {
    return t("metric.accountRequired");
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

function metaRow(label: string, value: string, key: string): unknown {
  return [
    React.createElement("span", { key: key + "-key", className: "ci-diet-meta-key" }, label),
    React.createElement("span", { key: key + "-value", className: "ci-diet-review-wrap" }, value),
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

function metricCard(metricKey: string, metric: ReviewMetric | null | undefined, t: Translate): unknown {
  const statusKey = metricStatusKey(metric);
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
    React.createElement(
      "div",
      { className: "ci-diet-review-metric-detail" },
      React.createElement("span", null, t("metric.basis") + ": " + (metric?.basis || t("metric.none"))),
      React.createElement("span", null, t("metric.reason") + ": " + (metric?.reason || t("metric.none"))),
    ),
  );
}

export function ReviewPage(props: { ctx: ReviewContext }): unknown {
  const { ctx } = props;
  const t = translateWith(REVIEW_DICTIONARIES.en, ctx.locale?.bind(REVIEW_NS));
  const sessionId = ctx.useSessionId();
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
  const [showStatic, setShowStatic] = React.useState(false);
  const [showQuality, setShowQuality] = React.useState(false);
  const [showHidden, setShowHidden] = React.useState(false);
  const generationRef = React.useRef(0);
  const [, tick] = React.useState(0);
  React.useEffect(() => {
    const timer = setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);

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

  async function load(currentSession: string, generation: number, preserveError = false, quality = showQuality,
    focus?: { section: "plan" | "change"; id: string }): Promise<void> {
    if (generationRef.current !== generation) return;
    setRefreshing(true);
    try {
      const response = await ctx.connection.rpc.call("/api", "ci-diet-review", {
        action: "load", compact: true,
        sessionId: currentSession,
        ...(quality ? { quality } : {}),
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
    void load(sessionId, generation, false, false);
    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [sessionId]);

  async function fetchSection(current: ReviewData, section: Section, id?: string): Promise<void> {
    if (busy || refreshing || !sessionId || !current.pages) return;
    const generation = generationRef.current;
    setBusy(true);
    setError(null);
    try {
      const updated = await requestSection(sessionId, current, section, id);
      if (generationRef.current === generation) setData(updated);
    } catch (cause) {
      if (generationRef.current === generation) setError(cause instanceof Error ? cause.message : t("page.loadFailed"));
    } finally {
      if (generationRef.current === generation) setBusy(false);
    }
  }

  async function perform(action: ReviewAction, id?: string, confirmation?: string, details?: MeasureRequest | PrepareRequest | EvaluateRequest): Promise<void> {
    if (busy || sessionId === undefined) return;
    const generation = generationRef.current;
    setBusy(true);
    setError(null);
    setFeedback({ state: "running", reasons: [] });
    let preserveError = false;
    let focus: { section: "plan" | "change"; id: string } | undefined;
    try {
      const payload: Record<string, unknown> = { action, sessionId };
      if (id !== undefined) payload.id = id;
      if (confirmation !== undefined) payload.confirmation = confirmation;
      if (details !== undefined) Object.assign(payload, details);
      const response = await ctx.connection.rpc.call("/api", "ci-diet-review", payload);
      if (generationRef.current !== generation) return;
      if (!response.ok) {
        preserveError = true;
        const message = response.error.message || t("page.loadFailed");
        setError(message);
        setFeedback({ state: "error", reasons: [message] });
      } else if (action === "suggest" && id !== undefined) {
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
        if (action === "prepare" && feedback.planId) focus = { section: "plan", id: feedback.planId };
        if (action === "approve" && id) focus = { section: "plan", id };
        if (action === "measure" && id) focus = { section: "change", id };
      }
    } catch (cause) {
      if (generationRef.current !== generation) return;
      preserveError = true;
      const message = cause instanceof Error && cause.message.length > 0 ? cause.message : t("page.loadFailed");
      setError(message);
      setFeedback({ state: "error", reasons: [message] });
    }
    if (action !== "suggest" && generationRef.current === generation) await load(sessionId, generation, preserveError, showQuality, focus);
    if (generationRef.current === generation) setBusy(false);
  }

  function refresh(): void {
    if (sessionId === undefined || busy) return;
    const generation = ++generationRef.current;
    setError(null);
    setPhase("loading");
    void load(sessionId, generation);
  }

  const bodyChildren: unknown[] = [
    React.createElement("h1", { key: "title", className: "ci-diet-title" }, t("page.title")),
    React.createElement("p", { key: "intro", className: "ci-diet-intro" }, t("page.intro")),
  ];

  if (feedback !== null && loadedSessionId === sessionId) {
    const isDenied = deniedState(feedback.state);
    bodyChildren.push(React.createElement(
      "div",
      {
        key: "feedback",
        className: "ci-diet-review-feedback" + (isDenied ? " is-error" : ""),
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
      feedback.planId === undefined ? null : React.createElement("a", { href: "#ci-diet-plan-" + feedback.planId }, t("prepare.view")),
    ));
  }

  if (error !== null) {
    bodyChildren.push(React.createElement("div", { key: "error", className: "ci-diet-review-error", role: "alert" }, error));
  }

  const visibleData = data !== null && loadedSessionId === sessionId ? data : null;
  if (sessionId === undefined) {
    bodyChildren.push(React.createElement("div", { key: "no-session" }, notice(t("page.noSessionTitle"), t("page.noSessionBody"))));
  } else if (visibleData === null && (phase === "loading" || data !== null)) {
    bodyChildren.push(React.createElement("div", { key: "loading", className: "ci-diet-notice" }, t("page.loading")));
  } else if (visibleData === null) {
    bodyChildren.push(React.createElement("div", { key: "failed" }, notice(t("page.noReportTitle"), t("page.noReportBody"))));
  } else {
    const review = visibleData;
    const requestButton = (section: Section, label: string, id?: string) => React.createElement("button", {
      type: "button", className: "ci-diet-discard", disabled: busy || refreshing,
      onClick: () => { void fetchSection(review, section, id); },
    }, label);
    const more = (section: "plans" | "changes" | "history") =>
      review.pages?.[section] ? requestButton(section, t("page.more")) : null;
    const openLink = (section: "plan" | "change", id: string) => {
      if (review.pages) void fetchSection(review, section, id);
    };
    bodyChildren.push(React.createElement(
      "div",
      { key: "meta", className: "ci-diet-meta" },
      metaRow(t("page.workspace"), review.root, "root"),
      metaRow(t("page.binding"), review.bindingId ?? t("plan.none"), "binding"),
      metaRow(t("page.localApply"), review.localApplyEnabled ? t("page.on") : t("page.off"), "apply"),
    ));

    if (!review.localApplyEnabled) {
      bodyChildren.push(React.createElement(
        "div",
        { key: "apply-hint", className: "ci-diet-review-local-hint", role: "note" },
        t("page.localApplyHint"),
      ));
    }

    if (review.reviewError !== null) bodyChildren.push(React.createElement("p", { key: "review-error", role: "alert" }, review.reviewError));
    if (review.bindingId !== null) bodyChildren.push(React.createElement("div", { key: "quality-toggle" },
      React.createElement("button", { type: "button", className: "ci-diet-discard", disabled: busy || refreshing, "aria-pressed": showQuality,
        onClick: () => {
          setShowQuality(!showQuality);
          if (!showQuality) void load(sessionId, generationRef.current, false, true);
        } }, t("review.quality")),
      showQuality && review.qualityReport === null && !refreshing ? React.createElement("p", null, t("review.qualityMissing")) : null));
    if (showQuality && review.qualityRules.length > 0) bodyChildren.push(React.createElement("section", { key: "quality-counts", className: "ci-diet-group" },
      ...review.qualityRules.map((rule) => React.createElement("details", { key: rule.ruleId },
        React.createElement("summary", null, t("review.qualitySummary", { rule: rule.ruleId, candidates: rule.candidates, decided: rule.decided,
          rate: rule.falsePositiveRate === null ? t("status.unavailable") : (rule.falsePositiveRate * 100).toFixed(1) + "%" })),
        React.createElement("ul", { className: "ci-diet-review-reasons" }, rule.details.map((detail, index) =>
          React.createElement("li", { key: index }, detail)))))));
    const report = showQuality && review.qualityReport !== null ? review.qualityReport
      : showStatic && review.staticReport !== null ? review.staticReport : review.report;
    if (report === null) {
      bodyChildren.push(React.createElement("div", { key: "no-report" }, notice(t("page.noReportTitle"), t("page.noReportBody"))));
    } else {
      const visibleFindings = showHidden ? report.findings : report.findings.filter((finding) => suppressionStatus(finding) !== "active");
      const hiddenCount = report.findings.filter((finding) => suppressionStatus(finding) === "active").length;
      const findings = visibleFindings.length === 0
        ? React.createElement("p", { className: "ci-diet-group-desc" }, t("findings.empty"))
        : visibleFindings.map((finding, index) => React.createElement(
            "article",
            { key: report.reportId + ":" + (finding.id || index), className: "ci-diet-review-finding" },
            React.createElement(
              "div",
              { className: "ci-diet-badge" },
              React.createElement("span", null, finding.ruleId),
              React.createElement("span", null, finding.workflowPath),
            ),
            React.createElement("h3", { className: "ci-diet-group-title" }, finding.title),
            React.createElement("p", { className: "ci-diet-review-prose" }, finding.renderedText),
            finding.target?.jobKey == null ? null : React.createElement("p", { className: "ci-diet-group-desc" },
              t("prepare.job", { job: finding.target.jobKey }) + (finding.target.stepIndex === null ? "" : " · " + t("prepare.step", { step: finding.target.stepIndex + 1 }))),
            finding.decision === null ? null : React.createElement("p", { className: "ci-diet-group-desc ci-diet-review-wrap" }, decisionSummary(finding.decision, t)),
            suppressionStatus(finding) === null ? null : React.createElement("p", { className: "ci-diet-group-desc" }, t("review.suppression." + suppressionStatus(finding))),
            reviewLinks(finding.lifecycle, t, openLink),
            review.reviewError !== null ? null : React.createElement(DecisionForm, { key: finding.decision?.id ?? "new", reportId: report.reportId,
              busy: busy || refreshing, t, submit: (details: EvaluateRequest) => { void perform("evaluate", finding.id, undefined, details); } }),
            finding.canPrepare ? React.createElement(PrepareFinding, { finding, reportId: report.reportId, busy,
              t, submit: (details: PrepareRequest) => { void perform("prepare", finding.id, undefined, details); } }) : null,
          ));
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
      bodyChildren.push(React.createElement(
        "section",
        { key: "report", className: "ci-diet-group" },
        React.createElement(
          "div",
          { className: "ci-diet-group-head" },
          React.createElement("h2", { className: "ci-diet-group-title" }, t("page.title")),
          review.staticReport === null || report.mode === "quality" ? React.createElement("p", { className: "ci-diet-group-desc" }, t("report.mode." + report.mode))
            : React.createElement("div", { className: "ci-diet-report-modes", role: "group", "aria-label": t("report.mode.label") },
              React.createElement("button", { type: "button", className: "ci-diet-discard", "aria-pressed": !showStatic,
                onClick: () => setShowStatic(false) }, t("report.mode.history")),
              React.createElement("button", { type: "button", className: "ci-diet-discard", "aria-pressed": showStatic,
                onClick: () => setShowStatic(true) }, t("report.mode.static"))),
          React.createElement("p", { className: "ci-diet-group-desc" }, t("report.generated") + ": " + report.generatedAt),
          React.createElement("p", { className: "ci-diet-group-desc ci-diet-review-wrap" }, t("report.id") + ": " + report.reportId),
        ),
        React.createElement("h3", { className: "ci-diet-review-subhead" }, t("findings.title")),
        hiddenCount === 0 ? null : React.createElement("button", { type: "button", className: "ci-diet-discard",
          onClick: () => setShowHidden(!showHidden), "aria-pressed": showHidden }, t("review.showHidden", { count: hiddenCount })),
        findings,
        React.createElement("h3", { className: "ci-diet-review-subhead" }, t("coverage.title")),
        coverage,
        React.createElement("h3", { className: "ci-diet-review-subhead" }, t("metrics.title")),
        React.createElement(
          "div",
          { className: "ci-diet-review-metrics" },
          METRIC_KEYS.map((key) => metricCard(key, report.metrics[key], t)),
        ),
      ));
    }

    if (review.pages && review.pages.historyCount > 0 && review.reviewHistory.length === 0) {
      bodyChildren.push(React.createElement("section", { key: "show-history", className: "ci-diet-group" },
        requestButton("history", t("review.history") + " (" + review.pages.historyCount + ")")));
    }
    if (review.reviewHistory.length > 0) bodyChildren.push(React.createElement("details", { key: "review-history", open: true, className: "ci-diet-group" },
      React.createElement("summary", { className: "ci-diet-group-title" }, t("review.history")),
      review.reviewHistory.map(({ decision, workflowPath, ruleId, lifecycle }) => React.createElement("article",
        { key: decision.id, className: "ci-diet-review-finding" },
        React.createElement("p", { className: "ci-diet-label" }, ruleId + " · " + workflowPath),
        React.createElement("p", { className: "ci-diet-group-desc ci-diet-review-wrap" }, decisionSummary(decision, t)),
        reviewLinks(lifecycle, t, openLink))), more("history")));

    const plans = review.plans.length === 0
      ? React.createElement("p", { className: "ci-diet-group-desc" }, t("page.noPlans"))
      : review.plans.map((plan) => {
          if (plan.deferred) return React.createElement("article",
            { key: plan.id, id: "ci-diet-plan-" + plan.id, className: "ci-diet-review-plan" },
            React.createElement("h3", { className: "ci-diet-group-title" }, plan.ruleId + " · " + plan.workflowPath),
            React.createElement("p", { className: "ci-diet-group-desc" }, plan.state + " · " + plan.id),
            requestButton("plan", t("prepare.view"), plan.id));
          const entered = confirmations[plan.id] ?? "";
          const suffix = digestSuffix(plan.digest);
          const digestMatches = suffix.length > 0 && entered.trim() === suffix;
          const expired = planExpired(plan.expiresAt);
          const approvalExpired = plan.state === "approved" && planExpired(plan.approvalExpiresAt);
          const approvalBlocked = expired
            || (plan.state === "approved" && !approvalExpired)
            || !plan.sourceValid
            || plan.blockers.length > 0
            || !review.localApplyEnabled;
          const approveDisabled = busy || approvalBlocked || !digestMatches;
          const confirmDisabled = busy || approvalBlocked;
          const canApply = !busy && !expired && !approvalExpired && plan.state === "approved" && plan.sourceValid && plan.blockers.length === 0 && review.localApplyEnabled;
          const applyReason = !review.localApplyEnabled
            ? t("plan.localApplyOff")
            : expired
              ? t("plan.expired")
            : !plan.sourceValid
              ? t("plan.sourceBlocked")
              : plan.blockers.length > 0
                ? t("plan.blocked")
                : approvalExpired
                  ? t("plan.approvalExpired")
                : plan.state !== "approved"
                  ? t("plan.needsApproval")
                  : null;
          return React.createElement(
            "article",
            { key: plan.id, id: "ci-diet-plan-" + plan.id, className: "ci-diet-review-plan" },
            React.createElement(
              "div",
              { className: "ci-diet-review-plan-head" },
              React.createElement("h3", { className: "ci-diet-group-title" }, plan.ruleId + " · " + plan.workflowPath),
              React.createElement(
                "div",
                { className: "ci-diet-badge" },
                React.createElement("span", null, t("plan.state") + ": " + plan.state),
                React.createElement(
                  "span",
                  { className: "ci-diet-review-badge " + (plan.sourceValid ? "status-complete" : "status-unavailable") },
                  t(plan.sourceValid ? "plan.sourceValid" : "plan.sourceChanged"),
                ),
              ),
            ),
            React.createElement("p", { className: "ci-diet-group-desc ci-diet-review-wrap" }, t("plan.digest") + ": " + plan.digest),
            React.createElement("p", { className: "ci-diet-group-desc" }, t("plan.expires") + ": " + plan.expiresAt),
            approvalExpired ? React.createElement("p", { role: "status" }, t("plan.approvalExpired")) : null,
            React.createElement(
              "div",
              { className: "ci-diet-review-blockers" },
              React.createElement("span", { className: "ci-diet-label" }, t("plan.blockers")),
              plan.blockers.length === 0
                ? React.createElement("span", { className: "ci-diet-group-desc" }, t("plan.none"))
                : React.createElement(
                    "ul",
                    { className: "ci-diet-review-reasons" },
                    plan.blockers.map((blocker, index) => React.createElement("li", { key: index }, blocker)),
                  ),
            ),
            React.createElement(
              "pre",
              { className: "ci-diet-review-diff", "aria-label": t("plan.workflow") },
              plan.diff.length === 0
                ? React.createElement("span", { className: "diff-context" }, t("plan.none"))
                : plan.diff.map((line, index) => React.createElement(
                    "span",
                    { key: index, className: "diff-" + line.kind },
                    (line.kind === "removed" ? "- " : line.kind === "added" ? "+ " : "  ") + line.text + "\n",
                  )),
            ),
            React.createElement(
              "div",
              { className: "ci-diet-review-approve" },
              React.createElement("label", { className: "ci-diet-label", htmlFor: "ci-diet-confirm-" + plan.id }, t("plan.confirmLabel")),
              React.createElement("input", {
                id: "ci-diet-confirm-" + plan.id,
                className: "ci-diet-input ci-diet-review-confirm",
                type: "text",
                value: entered,
                maxLength: 12,
                autoComplete: "off",
                spellCheck: false,
                disabled: confirmDisabled,
                onChange: (event: { target: { value: string } }) => setConfirmations((current) => ({ ...current, [plan.id]: event.target.value })),
              }),
              React.createElement("p", { className: "ci-diet-group-desc" }, t("plan.confirmHint")),
              entered.length > 0 && !digestMatches
                ? React.createElement("p", { className: "ci-diet-error" }, t("plan.digestMismatch"))
                : null,
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "ci-diet-discard",
                  disabled: approveDisabled,
                  onClick: () => { void perform("approve", plan.id, entered.trim()); },
                },
                t("plan.approve"),
              ),
            ),
            React.createElement(
              "div",
              { className: "ci-diet-review-apply" },
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "ci-diet-save",
                  disabled: !canApply,
                  onClick: () => { void perform("apply", plan.id); },
                },
                t("plan.apply"),
              ),
              applyReason !== null && !canApply
                ? React.createElement("span", { className: "ci-diet-group-desc" }, applyReason)
                : null,
            ),
          );
        });
    bodyChildren.push(React.createElement(
      "section",
      { key: "plans", className: "ci-diet-group" },
      React.createElement("h2", { className: "ci-diet-group-title" }, t("plans.title"), review.pages ? " (" + review.pages.planCount + ")" : null),
      plans, more("plans"),
    ));

    const changes = review.changes.length === 0
      ? React.createElement("p", { className: "ci-diet-group-desc" }, t("page.noChanges"))
      : review.changes.map((change) => {
          const revertAllowed = change.state === "APPLIED" || change.state === "CONFLICT" || change.state === "RECOVERY_REQUIRED";
          const matches = revertId.trim() === change.changeId;
          const suggestion = suggestions[change.changeId];
          return React.createElement(
            "div",
            { key: change.changeId, id: "ci-diet-change-" + change.changeId, className: "ci-diet-review-change" },
            React.createElement("span", { className: "ci-diet-label ci-diet-review-wrap" }, change.changeId),
            React.createElement("span", { className: "ci-diet-group-desc" }, change.workflowPath + " · " + change.state),
            React.createElement("div", { id: "ci-diet-effect-" + change.changeId }, change.deferred ? requestButton("change", t("measure.title"), change.changeId) : measurementView({ id: change.changeId, state: change.state, measurement: change.measurement, suggestion,
              before: selections[change.changeId]?.before ?? "", after: selections[change.changeId]?.after ?? "",
              busy, networkEnabled: review.networkEnabled, t,
              edit: (phase, text) => setSelections((current) => ({ ...current, [change.changeId]: { before: current[change.changeId]?.before ?? "",
                after: current[change.changeId]?.after ?? "", [phase]: text } })),
              suggest: () => { void perform("suggest", change.changeId); },
              measure: (beforeRuns, afterRuns) => {
                const ids = [...beforeRuns, ...afterRuns];
                const proposed = suggestion?.state === "ready" && beforeRuns.length === suggestion.before.length
                  ? [...suggestion.before, ...suggestion.after] : [];
                const proposalId = ids.length === proposed.length && ids.every((id, index) => id === proposed[index]!.id)
                  ? suggestion?.verified?.proposalId : undefined;
                void perform("measure", change.changeId, undefined, { beforeRuns, afterRuns, proposalId });
              } })),
            React.createElement(
              "button",
              {
                type: "button",
                className: "ci-diet-discard ci-diet-review-danger",
                disabled: busy || !revertAllowed || !matches,
                onClick: () => { void perform("revert", change.changeId, revertId.trim()); },
              },
              t("revert.action"),
            ),
          );
        });
    const matchingChange = review.changes.some((change) => change.changeId === revertId.trim());
    bodyChildren.push(React.createElement(
      "section",
      { key: "changes", className: "ci-diet-group" },
      React.createElement("h2", { className: "ci-diet-group-title" }, t("changes.title"), review.pages ? " (" + review.pages.changeCount + ")" : null),
      changes, more("changes"),
      React.createElement("h3", { className: "ci-diet-review-subhead" }, t("revert.title")),
      React.createElement("p", { className: "ci-diet-group-desc" }, t("revert.hint")),
      React.createElement("label", { className: "ci-diet-label", htmlFor: "ci-diet-revert-id" }, t("revert.input")),
      React.createElement("input", {
        id: "ci-diet-revert-id",
        className: "ci-diet-input ci-diet-review-confirm",
        type: "text",
        value: revertId,
        autoComplete: "off",
        spellCheck: false,
        disabled: busy,
        onChange: (event: { target: { value: string } }) => setRevertId(event.target.value),
      }),
      revertId.trim().length > 0 && !matchingChange
        ? React.createElement("p", { className: "ci-diet-error" }, t("revert.mismatch"))
        : null,
    ));
  }

  return React.createElement(
    "div",
    { className: "ci-diet-page ci-diet-review-page" },
    React.createElement("div", { className: "ci-diet-body ci-diet-review-body" }, bodyChildren),
    React.createElement(
      "div",
      { className: "ci-diet-actions ci-diet-review-footer" },
      React.createElement(
        "button",
        {
          type: "button",
          className: "ci-diet-discard",
          disabled: busy || sessionId === undefined,
          onClick: refresh,
        },
        t("page.refresh"),
      ),
      React.createElement(
        "span",
        { className: "ci-diet-status", role: "status" },
        busy ? t("action.running") : refreshing ? t("page.refreshing") : "",
      ),
    ),
  );
}

