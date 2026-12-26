import { COLLECTION_ID } from "../../core/portfolio/profile.ts";
import { portfolioReview } from "../../core/portfolio/review.ts";
import { CandidateReader } from "./candidates.ts";
import { defaultFilter, type CandidateFilter } from "../../shared/candidates.ts";
import { diagnoseWorkspace } from "./diagnose.ts";
import { retries } from "../../core/rules/cd010.ts";
import { adviceRows, costAdvice } from "../../core/analysis/cost-advice.ts";
import { dashboard } from "../../core/review/dashboard.ts";
import { reviewPage, validPage, validFilter, taskPage, validTaskCursor, type ReviewSection } from "./review-page.ts";
import { MAX_PHASE_SAMPLES, selectionMatchesIds } from "../../core/analysis/change-samples.ts";
import { collectChangeEffect } from "../../adapters/github/change-effect.ts";
import { measureWorkspaceChange, workspaceSamples } from "../../core/analysis/workspace-measurement.ts";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { registerBrowserReview } from "./browser.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { EngineSettings } from "../../core/config/plugin-settings.ts";
import { reportMode } from "../../core/analysis/report.ts";
import { PatchStore, StoreCorruptionError, type StoredPlan } from "../../core/patch/store.ts";
import { approvePlan } from "../../core/patch/approval.ts";
import { applyPlan, revertChange } from "../../core/patch/apply.ts";
import { renderEditDiff } from "../../core/patch/diff.ts";
import { claimsFromTokens, compatiblePatchVersions, isPatchRule } from "../../core/patch/eligibility.ts";
import { findingTarget } from "../../core/patch/target.ts";
import { prepareWorkspacePlan, savePreparedPlan } from "../../core/patch/workspace-plan.ts";
import { cd005Recommendations } from "../../core/rules/cd005.ts";
import { defaultStateDir } from "../../core/state/paths.ts";
import type { SavedMeasurement } from "../../core/analysis/saved-measurement.ts";
import { currentFindingReports, findingLifecycle, latestEvaluations, recordFindingReview, workflowSourceReader } from "../../core/review/findings.ts";
import { repositoryCosts } from "../../core/billing/evidence.ts";
import { reviewRuleQuality } from "../../core/review/quality.ts";
import { REVIEW_REASON_MAX, REVIEW_VERDICTS, type ReviewVerdict } from "../../core/review/store.ts";

export { REVIEW_CHANNEL, REVIEW_ENDPOINT } from "./browser.ts";
interface ReviewSettings { readonly billingUsage?: boolean; readonly displayCurrency?: import("../../shared/currency.ts").CurrencyChoice; readonly engine: EngineSettings; readonly localApplyEnabled: boolean }
interface ReviewRequest {
  action: "portfolio" | "diagnose" | "load" | "prepare" | "approve" | "apply" | "revert" | "measure" | "suggest" | "evaluate";
  sessionId: string;
  id?: string;
  reportId?: string;
  ciOnly?: boolean;
  replaceSafe?: boolean;
  consumerMinDays?: number;
  confirmation?: string;
  beforeRuns?: number[];
  afterRuns?: number[];
  expectedAttempts?: number[];
  proposalId?: string;
  quality?: boolean;
  costs?: boolean;
  dashboard?: boolean;
  taskCursor?: string;
  reliability?: boolean;
  compact?: boolean;
  candidates?: true | CandidateFilter;
  section?: ReviewSection;
  after?: string;
  verdict?: ReviewVerdict;
  reason?: string;
  suppressDays?: number;
}

/** The browser needs chart inputs, not the full cached evidence/export format. */
function reviewMeasurement(saved: SavedMeasurement | null) {
  if (saved === null) return null;
  const phase = (value: SavedMeasurement["effect"]["before"]) => {
    const { runs, timingRunIds, ...metrics } = value;
    const timed = new Set(timingRunIds);
    return { ...metrics, runs: runs.map(({ id, attempt, observation }) => ({
      id, attempt, observation: observation === null || !timed.has(id) ? null : {
        jobs: observation.jobs.map(({ seconds }) => ({ seconds })),
      },
    })) };
  };
  const effect = saved.effect;
  const scenario = effect.criticalPathScenario;
  const graph = effect.before.runs.find(r => effect.before.timingRunIds.includes(r.id))?.observation?.timing?.graph;
  const displayScenario = scenario.status === "unavailable" ? scenario : {
    nodes: graph && graph.ordered.length <= 24 ? graph.ordered.map(group => ({
      key:group.key, needs:group.needs,
      before:group.legs.some(leg => scenario.baselineCriticalJobs.some(j => j.identity === leg)),
      after:group.legs.some(leg => scenario.scenarioCriticalJobs.some(j => j.identity === leg))
    })) : [],
    status: scenario.status, baselineSeconds: scenario.baselineCriticalPathWorkSeconds,
    scenarioSeconds: scenario.scenarioCriticalPathWorkSeconds, reductionSeconds: scenario.reductionSeconds,
    pathChanged: scenario.pathChanged, beforeSamples: scenario.beforeSamples, afterSamples: scenario.afterSamples,
    baselineJobs: scenario.baselineCriticalJobs.slice(0, 12).map(({ name }) => name),
    scenarioJobs: scenario.scenarioCriticalJobs.slice(0, 12).map(({ name }) => name),
    baselineJobCount: scenario.baselineCriticalJobs.length, scenarioJobCount: scenario.scenarioCriticalJobs.length,
  };
  return { measuredAt: saved.measuredAt, effect: {
    changeId: effect.changeId, selection: effect.selection, comparable: effect.comparable, comparisonStatus: effect.comparisonStatus,
    transition: effect.verified?.transition ?? null,
    observedReductionSeconds: effect.observedReductionSeconds,
    observedMedianReductionSeconds: effect.observedMedianReductionSeconds,
    confidence: effect.confidence,
    criticalPathScenario: displayScenario,
    cache: effect.cache.slice(0, 12), cacheCount: effect.cache.length,
    before: phase(effect.before), after: phase(effect.after),
    blockers: effect.blockers, warnings: effect.warnings,
  } };
}

function requestOf(value: unknown): ReviewRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  const record = value as Record<string, unknown>;
  if (record.action === "portfolio" && typeof record.sessionId === "string" && record.sessionId.length > 0
    && record.sessionId.length <= 256 && typeof record.id === "string" && COLLECTION_ID.test(record.id)
    && Object.keys(record).length === 3) {
    return { action: "portfolio", sessionId: record.sessionId, id: record.id };
  }
  if (record.action === "diagnose" && typeof record.sessionId === "string" && record.sessionId.length > 0
    && record.sessionId.length <= 256 && Object.keys(record).every(key => key === "action" || key === "sessionId" || (key === "candidates" && record.candidates === true))) {
    return { action: "diagnose", sessionId: record.sessionId, compact: true, costs: true, ...(record.candidates === true ? { candidates: true } : {}) };
  }
  if (Object.keys(record).some((key) => !["action", "candidates", "compact", "section", "after", "sessionId", "id", "confirmation", "beforeRuns", "afterRuns", "expectedAttempts", "proposalId", "reportId", "ciOnly", "replaceSafe", "consumerMinDays", "quality", "costs", "dashboard", "taskCursor", "reliability", "verdict", "reason", "suppressDays"].includes(key))) throw new Error("INVALID_REQUEST");
  if (typeof record.action !== "string" || !["load", "prepare", "approve", "apply", "revert", "measure", "suggest", "evaluate"].includes(record.action)
    || typeof record.sessionId !== "string" || record.sessionId.length === 0 || record.sessionId.length > 256
    || (record.id !== undefined && (typeof record.id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(record.id)))
    || (record.confirmation !== undefined && (typeof record.confirmation !== "string" || record.confirmation.length > 200))) throw new Error("INVALID_REQUEST");
  if (record.compact !== undefined || record.section !== undefined || record.after !== undefined) {
    if (record.action !== "load" || record.compact !== true || !validPage(record.section, record.after, record.id)) {
      throw new Error("INVALID_REQUEST");
    }
  }
  if (record.section === "candidates") {
    if (!validFilter(record.candidates)) throw new Error("INVALID_REQUEST");
  } else if (record.candidates !== undefined && (record.compact !== true || record.section !== undefined || record.candidates !== true)) {
    throw new Error("INVALID_REQUEST");
  }
  if (record.action !== "load" && typeof record.id !== "string") throw new Error("INVALID_REQUEST");
  if ((record.action === "prepare" || record.action === "evaluate")
    && (typeof record.reportId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(record.reportId))) throw new Error("INVALID_REQUEST");
  if (record.reliability !== undefined && (record.action !== "load" || record.section !== undefined || typeof record.reliability !== "boolean")) throw new Error("INVALID_REQUEST");
  if (record.costs !== undefined && (record.action !== "load" || record.section !== undefined || typeof record.costs !== "boolean")) throw new Error("INVALID_REQUEST");
  if (record.taskCursor !== undefined && (record.dashboard !== true || !validTaskCursor(record.taskCursor))) throw new Error("INVALID_REQUEST");
  if (record.dashboard !== undefined && (record.action !== "load" || record.section !== undefined || typeof record.dashboard !== "boolean")) throw new Error("INVALID_REQUEST");
  if (record.quality !== undefined && (record.action !== "load" || typeof record.quality !== "boolean")) throw new Error("INVALID_REQUEST");
  if (record.action === "evaluate" && (!REVIEW_VERDICTS.some((verdict) => verdict === record.verdict)
    || typeof record.reason !== "string" || record.reason.length > REVIEW_REASON_MAX || record.reason.trim() === ""
    || (record.suppressDays !== undefined && !Number.isSafeInteger(record.suppressDays)))) throw new Error("INVALID_REQUEST");
  if (record.action === "prepare" && ((record.ciOnly !== undefined && typeof record.ciOnly !== "boolean")
    || (record.replaceSafe !== undefined && typeof record.replaceSafe !== "boolean")
    || (record.consumerMinDays !== undefined && !Number.isSafeInteger(record.consumerMinDays)))) throw new Error("INVALID_REQUEST");
  if (record.action === "measure" && ![record.beforeRuns, record.afterRuns].every((ids) => Array.isArray(ids)
    && ids.length >= 1 && ids.length <= MAX_PHASE_SAMPLES && ids.every((id) => Number.isSafeInteger(id) && id > 0))) throw new Error("INVALID_RUN_SELECTION");
  if (record.expectedAttempts !== undefined && (record.action !== "measure" || !Array.isArray(record.expectedAttempts)
    || record.expectedAttempts.length !== (record.beforeRuns as number[]).length + (record.afterRuns as number[]).length
    || !record.expectedAttempts.every((attempt) => Number.isSafeInteger(attempt) && attempt > 0))) throw new Error("INVALID_RUN_SELECTION");
  if (record.proposalId !== undefined && (record.action !== "measure" || typeof record.proposalId !== "string"
    || !/^sha256:[0-9a-f]{64}$/.test(record.proposalId))) throw new Error("INVALID_RUN_SELECTION");
  return record as unknown as ReviewRequest;
}

export class ReviewService {
  private reader?: PatchStore;
  private candidates = new CandidateReader();
  private readonly rootForSession: (id: string) => string;
  private readonly settings: () => ReviewSettings;
  private readonly collect: typeof collectChangeEffect;
  constructor(rootForSession: (id: string) => string, settings: () => ReviewSettings, collect: typeof collectChangeEffect = collectChangeEffect) {
    this.rootForSession = rootForSession;
    this.settings = settings;
    this.collect = collect;
  }

  private preview(store: Pick<PatchStore, "readNonce" | "changesForBinding">, stored: StoredPlan, settings: ReviewSettings, now: Date, readSource: ReturnType<typeof workflowSourceReader>, usedPlans?: ReadonlySet<string>) {
    // Reuse the validated plan and metadata read together by this request.
    const { plan, meta } = stored;
    const blockers = [...plan.payload.blockers];
    let sourceValid = false;
    let diff: ReturnType<typeof renderEditDiff> = [];
    try {
      const source = readSource(plan.payload.workflowPath);
      if (source === null) throw new Error("SOURCE_UNAVAILABLE");
      sourceValid = source.hash === plan.payload.sourceHash;
      if (sourceValid) diff = renderEditDiff(source.text, plan.payload.edits);
      else blockers.push("SOURCE_HASH_MISMATCH");
    } catch {
      blockers.push("SOURCE_UNAVAILABLE");
    }
    if (now.getTime() >= Date.parse(plan.payload.expiresAt)) blockers.push("PLAN_EXPIRED");
    if (!meta.coverageWriteAllowed) blockers.push("COVERAGE_INSUFFICIENT_FOR_WRITE");
    if (plan.provenance !== "observed") blockers.push("SYNTHETIC_PLAN");
    if (!compatiblePatchVersions(plan.payload.ruleIds, meta.patchVersions) || plan.payload.ruleIds.some((id) => !settings.engine.config.apply.allowedRules.includes(id))) blockers.push("RULE_NOT_ALLOWED");
    if ((usedPlans ?? new Set(store.changesForBinding(plan.payload.bindingId).filter((change) => change.state !== "NOT_APPLIED").map((change) => change.planId))).has(plan.planId)) blockers.push("PLAN_ALREADY_USED");
    const nonce = plan.status.state === "approved" ? store.readNonce(plan.planId) : null;
    const approvalExpiresAt = nonce === null ? null : new Date(Date.parse(nonce.createdAt)
      + settings.engine.config.apply.approvalTtlSeconds * 1000).toISOString();
    return { approvalExpiresAt, id: plan.planId, digest: plan.planDigest, workflowPath: plan.payload.workflowPath,
      ruleId: plan.payload.ruleIds.join(", "), state: plan.status.state, expiresAt: plan.payload.expiresAt,
      sourceValid, blockers: [...new Set(blockers)], diff };
  }

  async execute(value: unknown, subjectId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const request = requestOf(value);
    // Resolve on the Host. Neither cwd nor a caller-provided binding can escape
    // the selected live Session's effective working directory.
    const root = realpathSync.native(this.rootForSession(request.sessionId));
    const settings = this.settings();
    const stateDir = settings.engine.stateDir || defaultStateDir();
    // No mkdir, chmod or index repair during read-only rendering.
    // One reader retains disposable directory-stamped catalogs across refreshes.
    if (this.reader?.root !== stateDir) {
      this.reader = new PatchStore(stateDir);
      this.candidates = new CandidateReader();
    }
    const reader = this.reader;
    if (request.action === "portfolio") {
      return { portfolio: portfolioReview(reader, request.id!, root, new Date()) };
    }
    const diagnosis = request.action === "diagnose"
      ? await diagnoseWorkspace(root, stateDir, settings.engine, settings.billingUsage === true, signal, false) : null;
    signal.throwIfAborted();
    const hasBindings = existsSync(join(stateDir, "bindings"));
    if (request.action === "load" || request.action === "diagnose") {
      const binding = hasBindings ? reader.reports.findReportBindingByRoot(root) : null;
      const { compact } = request;
      const paging = request.section === "candidates";
      const section = paging ? undefined : request.section;
      const after = paging ? undefined : request.after;
      const filter = request.candidates === true ? defaultFilter : request.candidates;
      const snapshot = binding && section === undefined && (request.quality || request.reliability || request.costs || settings.billingUsage)
        ? reader.reports.readReviewSnapshot(binding.bindingId, request.reliability === true) : null;
      const reports = binding === null || section !== undefined ? [] : currentFindingReports(reader, binding.bindingId, snapshot?.evidence.report);
      const selectedPlan = section === "plan" && binding ? reader.readPlan(request.id!) : null;
      const selectedChange = section === "change" && binding ? reader.readChange(request.id!) : null;
      if (section === "plan" && (!selectedPlan || selectedPlan.plan.payload.bindingId !== binding?.bindingId)) throw new Error("PLAN_NOT_FOUND");
      if (section === "change" && (!selectedChange || selectedChange.bindingId !== binding?.bindingId)) throw new Error("CHANGE_NOT_FOUND");
      const indexed = binding && compact && reports.length && !request.quality ? reader.lifecycleIndex(binding.bindingId) : null;
      const pageOnly = compact && (!reports.length || indexed !== null) && !request.quality && !selectedPlan && !selectedChange && section !== "history";
      const pp = indexed ? indexed.planPage : pageOnly && binding && section !== "changes" ? reader.planPage(binding.bindingId, after) : null;
      const cp = indexed ? indexed.changePage : pageOnly && binding && section !== "plans" ? reader.changePage(binding.bindingId, after) : null;
      const plans = pp ? pp.items : selectedPlan ? [selectedPlan] : !binding || section === "change" || section === "changes" ? [] : reader.plansForBinding(binding.bindingId);
      const changes = cp ? cp.items : selectedChange ? [selectedChange] : !binding || section === "plans" ? [] : reader.changesForBinding(binding.bindingId);
      const planPage = pp ? pp : compact ? reviewPage(plans, ({ plan }) => [plan.payload.createdAt, plan.planId], after) : { items: plans, next: null };
      const changePage = cp ? cp : compact ? reviewPage(changes, change => [change.updatedAt, change.changeId], after) : { items: changes, next: null };
      const measurements = new Map((compact && !selectedChange ? [] : changes).map(change =>
        [change.changeId, reader.readMeasurement(change.changeId, change)]));
      const usedPlans = new Set(changes.filter(change => change.state !== "NOT_APPLIED").map(change => change.planId));
      const readSource = binding === null ? () => null : workflowSourceReader(binding, settings.engine.config.storage.workflowMaxBytes);
      const now = new Date();
      let reviewError: string | null = null;
      const records = (() => {
        try { return binding === null || (section !== undefined && section !== "history") ? [] : reader.reviews.list(binding.bindingId); }
        catch (error) {
          if (!(error instanceof StoreCorruptionError)) throw error;
          reviewError = error.message;
          return [];
        }
      })();
      const latest = latestEvaluations(records);
      const historyPage = !compact ? { items: [...records].reverse(), next: null }
        : section === "history" ? reviewPage(records, row => [row.evaluation.at, row.evaluation.evaluationId], after)
        : { items: [], next: null };
      const quality = binding === null || section !== undefined || request.quality !== true ? null : reviewRuleQuality(reader, binding, settings.engine.config, latest, snapshot?.evidence);
      const needsLinks = reports.length > 0 || quality !== null || historyPage.items.length > 0;
      const links: ReturnType<typeof findingLifecycle> = !binding || !needsLinks ? new Map()
        : indexed?.rows ?? findingLifecycle(reader, binding.bindingId, plans, changes, id => measurements.get(id)?.measuredAt ?? null);
      const [primary, secondary] = reports;
      if (paging) {
        const selected = [...reports, quality?.view].find(item => item?.reportId === request.id);
        if (!selected) throw new Error("REPORT_CHANGED");
        const mode = selected === quality?.view ? "quality" : selected === secondary ? "static" : primary ? reportMode(primary) : "static";
        return { root, bindingId: binding?.bindingId, reviewError,
          candidates: this.candidates.read(selected, mode, latest, now, readSource, links, filter, request.after) };
      }
      const preview = !binding && !section && compact && !diagnosis
        ? await diagnoseWorkspace(root, stateDir, settings.engine, false, signal, true) : null;
      const evidence = (settings.billingUsage || request.costs) && binding && primary && reportMode(primary) === "history"
        ? snapshot?.evidence ?? reader.readHistoryEvidence(binding.bindingId) : null;
      const history = evidence && evidence.report.reportId === primary?.reportId ? evidence.history : null;
      const costs = history && evidence ? repositoryCosts(reader.billing, evidence, now, settings.billingUsage === true) : {};
      const retryHistory = request.reliability && binding ? snapshot?.latest ?? reader.readLatestHistory(binding.bindingId) : null;
      const progress = request.dashboard && binding ? dashboard(reader, binding, settings.engine.config.storage.workflowMaxBytes,
        undefined, "cost", now, settings.engine.config.apply) : null;
      return { root, bindingId: binding?.bindingId ?? null, localApplyEnabled: settings.localApplyEnabled, networkEnabled: settings.engine.networkEnabled,
        ...(diagnosis || preview ? { diagnosis: diagnosis ?? preview } : {}),
        repository: binding?.repositoryFullName ?? null,
        priceVersion: primary?.pricingSnapshot.pricingSnapshotId ?? null,
        staticPriceVersion: secondary?.pricingSnapshot.pricingSnapshotId ?? null,
        billingUsage: settings.billingUsage === true,
        ...costs,
        ...(request.costs && (!diagnosis || diagnosis.status === "synced" || diagnosis.status === "partial") ? { costs: history && evidence ? adviceRows(costAdvice(reader, evidence, now,
          settings.engine.config.storage.workflowMaxBytes, settings.billingUsage === true, costs)) : [{ key: "sync", text: "" }] } : {}),
        displayCurrency: settings.displayCurrency ?? "auto",
        ...(retryHistory ? { retries: retries(retryHistory).rows.slice(0,100).map(row => ({
          job:row.job, path:row.workflowPath, seconds:row.retrySeconds, recoveries:row.recoveredRuns.length,
          verdict:latest.get(row.fingerprint)?.evaluation.verdict ?? "unreviewed" })) } : {}),
        ...(progress ? { dashboard: progress.counts, ...taskPage(progress.tasks, request.taskCursor) } : {}),
        report: this.candidates.read(primary ?? null, primary === undefined ? "static" : reportMode(primary), latest, now, readSource, links, filter),
        staticReport: this.candidates.read(secondary ?? null, "static", latest, now, readSource, links, filter),
        qualityReport: this.candidates.read(quality?.view ?? null, "quality", latest, now, readSource, links, filter),
        qualityRules: quality?.rules ?? [], reviewError,
        ...(compact ? { pages: {
          plans: planPage.next, changes: changePage.next, history: historyPage.next,
          planCount: pp?.count ?? plans.length, changeCount: cp?.count ?? changes.length, historyCount: records.length,
        } } : {}),
        reviewHistory: historyPage.items.map(record => ({ ...record, lifecycle: links.get(record.evaluation.fingerprint) ?? null })),
        plans: (section === "history" ? [] : planPage.items).map(stored => {
          const { plan } = stored;
          return compact && !selectedPlan
            ? { id: plan.planId, workflowPath: plan.payload.workflowPath, ruleId: plan.payload.ruleIds.join(", "),
                state: plan.status.state, expiresAt: plan.payload.expiresAt, deferred: true }
            : this.preview(reader, stored, settings, now, readSource, usedPlans);
        }),
        changes: (section === "history" || selectedPlan ? [] : changePage.items).map(({ changeId, workflowPath, state }) => ({
          changeId, workflowPath, state, ...(compact && !selectedChange ? { deferred: true } : {}),
          measurement: reviewMeasurement(measurements.get(changeId) ?? null),
        })) };
    }
    const binding = hasBindings ? reader.findBindingByRoot(root) : null;
    if (request.action === "evaluate") {
      if (binding === null) throw new Error("BINDING_NOT_FOUND");
      const { reportId, id: findingId, verdict, reason, suppressDays } = request;
      const report = reportId!.startsWith("quality_")
        ? reviewRuleQuality(reader, binding, settings.engine.config, latestEvaluations(reader.reviews.list(binding.bindingId)))?.view
        : currentFindingReports(reader, binding.bindingId).find((entry) => entry.reportId === reportId);
      signal.throwIfAborted();
      recordFindingReview(reader, binding, report, { reportId: reportId!, findingId: findingId!, verdict: verdict!, reason: reason!,
        source: "human-ui", suppressDays, now: new Date(), maxWorkflowBytes: settings.engine.config.storage.workflowMaxBytes });
      return { state: "recorded" };
    }
    if (request.action === "prepare") {
      if (binding === null) throw new Error("BINDING_NOT_FOUND");
      const evidence = reader.readHistoryEvidence(binding.bindingId);
      const report = evidence !== null && evidence.report.reportId === request.reportId ? evidence.report : reader.latestStaticReportForBinding(binding.bindingId);
      if (report === null || report.reportId !== request.reportId) throw new Error("REPORT_CHANGED");
      const finding = report.findings.find((entry) => entry.findingId === request.id);
      if (finding === undefined || !isPatchRule(finding.ruleId) || finding.patchability === "blocked") throw new Error("FINDING_NOT_ELIGIBLE");
      const target = findingTarget(finding);
      if (target === null) throw new Error("FINDING_NOT_ELIGIBLE");
      const { ruleId: rule, workflowPath } = finding;
      const minutes = rule === "CD005" && evidence !== null && target.jobKey !== null
        ? cd005Recommendations(evidence.history, workflowPath, finding.workflowHash, target.jobKey)[0]?.recommendedMinutes ?? null : null;
      const tokens: string[] = [];
      if (rule === "CD001" && request.ciOnly === true) tokens.push("ci-only");
      if (rule === "CD001" && request.replaceSafe === true) tokens.push("replace-safe");
      if (rule === "CD008" && request.consumerMinDays !== undefined) tokens.push("artifact-purpose:temporary", "consumer-min-days:" + request.consumerMinDays);
      const prepared = prepareWorkspacePlan(reader, { root, rule, workflowPath, ...target, minutes,
        expectedReportId: report.reportId, expectedFindingId: finding.findingId, expectedBindingId: binding.bindingId,
        config: settings.engine.config,
        now: new Date(), claims: claimsFromTokens(tokens), evidenceRef: "dsh:review:" + rule,
        issuedBy: { channel: "human-ui", subjectId } });
      if (!prepared.ok) return { state: "blocked", reasons: [...new Set([prepared.blocker, ...prepared.reasons])] };
      signal.throwIfAborted();
      const saved = savePreparedPlan(PatchStore.open(stateDir, settings.engine.config.storage), prepared);
      return { state: saved.status.state, planId: saved.planId };
    }
    if (request.action === "suggest" || request.action === "measure") {
      if (request.action === "measure" && !settings.engine.networkEnabled) throw new Error("NETWORK_DISABLED");
      if (binding === null) throw new Error("BINDING_NOT_FOUND");
      const change = reader.readChange(request.id!);
      if (change === null || change.bindingId !== binding.bindingId) throw new Error("CHANGE_NOT_FOUND");
      const recommended = request.proposalId !== undefined || request.expectedAttempts !== undefined;
      const selected = request.action === "measure" && !recommended ? { before: request.beforeRuns!, after: request.afterRuns! } : undefined;
      const suggestion = workspaceSamples(reader, change, binding.bindingId, selected);
      if (request.action === "suggest") return suggestion;
      const before = request.beforeRuns!, after = request.afterRuns!;
      const verified = suggestion.verified ?? undefined;
      const samples = verified === undefined ? [] : [...verified.before, ...verified.after];
      if (recommended && (verified === undefined || !selectionMatchesIds(verified, before, after)
        || (request.proposalId !== undefined && request.proposalId !== verified.proposalId)
        || request.expectedAttempts?.some((attempt, index) => attempt !== samples[index]?.attempt))) {
        throw new Error("MEASUREMENT_SUGGESTION_CHANGED");
      }
      const effect = await measureWorkspaceChange(change, {
        signal,
        collect: collectionSignal => this.collect(binding.repositoryFullName, change, before, after, {
          signal: collectionSignal, selection: recommended ? "recommended" : "manual", verified,
        }),
        readCurrent: () => reader.readChange(change.changeId),
        publish: result => PatchStore.open(stateDir, settings.engine.config.storage).saveMeasurement(result, new Date()),
      });
      return { state: effect.comparable ? "measured" : "blocked", reasons: effect.blockers };
    }
    if (!settings.localApplyEnabled) throw new Error("LOCAL_APPLY_DISABLED");
    if (binding === null) throw new Error("BINDING_NOT_FOUND");
    const id = request.id!;
    if (request.action === "revert") {
      const change = reader.readChange(id);
      if (change === null || change.bindingId !== binding.bindingId) throw new Error("CHANGE_NOT_FOUND");
      if (request.confirmation !== id) throw new Error("CONFIRMATION_REQUIRED");
      return revertChange({ store: PatchStore.open(stateDir, settings.engine.config.storage), changeId: id, now: new Date(), signal });
    }
    const stored = reader.readPlan(id);
    if (stored === null || stored.plan.payload.bindingId !== binding.bindingId) throw new Error("PLAN_NOT_FOUND");
    const preview = this.preview(reader, stored, settings, new Date(), workflowSourceReader(binding, settings.engine.config.storage.workflowMaxBytes));
    if (preview.blockers.length > 0) throw new Error(preview.blockers.join(", "));
    const store = PatchStore.open(stateDir, settings.engine.config.storage);
    if (request.action === "approve") {
      const approved = approvePlan({ store, planId: id, confirmation: request.confirmation ?? "", subjectId, channel: "human-ui", approvalTtlSeconds: settings.engine.config.apply.approvalTtlSeconds, now: new Date() });
      return { state: approved.plan.status.state, warnings: approved.warnings ?? [] };
    }
    // A separate explicit Apply click consumes the single-use approval. All
    // dependency, policy, TTL and backup checks remain in the patch engine.
    return applyPlan({ store, planId: id, subjectId, now: new Date(), signal,
      allowedRules: settings.engine.config.apply.allowedRules,
      approvalTtlSeconds: settings.engine.config.apply.approvalTtlSeconds,
      policyMaxAgeSeconds: settings.engine.config.apply.policyMaxAgeSeconds });
  }
}

export function registerReview(ctx: Context, settings: () => ReviewSettings): void {
  registerBrowserReview(ctx, (rootForSession) => new ReviewService(rootForSession, settings));
}
