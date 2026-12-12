import { MAX_PHASE_SAMPLES, selectionMatchesIds, suggestChangeSamples } from "../../core/analysis/change-samples.ts";
import { collectChangeEffect } from "../../adapters/github/change-effect.ts";
import { withDeadline } from "../../core/support/deadline.ts";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { EngineSettings } from "../../core/config/plugin-settings.ts";
import type { AnalysisReport } from "../../core/contracts/schema.ts";
import { reportMode } from "../../core/analysis/report.ts";
import { PatchStore, StoreCorruptionError, type StoredPlan } from "../../core/patch/store.ts";
import { approvePlan } from "../../core/patch/approval.ts";
import { applyPlan, revertChange } from "../../core/patch/apply.ts";
import { renderEditDiff } from "../../core/patch/diff.ts";
import { claimsFromTokens, isPatchRule } from "../../core/patch/eligibility.ts";
import { findingTarget } from "../../core/patch/target.ts";
import { prepareWorkspacePlan, savePreparedPlan } from "../../core/patch/workspace-plan.ts";
import { cd005Recommendations } from "../../core/rules/cd005.ts";
import { defaultStateDir } from "../../core/state/paths.ts";
import { localizedFinding } from "../../core/report/localize.ts";
import { resolveRequestedLocale } from "../../shared/i18n/host.ts";
import type { SavedMeasurement } from "../../core/analysis/saved-measurement.ts";
import { currentFindingReports, findingLifecycle, findingReview, latestEvaluations, recordFindingReview, workflowSourceReader } from "../../core/review/findings.ts";
import { reviewRuleQuality } from "../../core/review/quality.ts";
import { REVIEW_REASON_MAX, REVIEW_VERDICTS, type ReviewVerdict } from "../../core/review/store.ts";

/** This transport belongs to the browser owner, never the model tool registry. */
export const REVIEW_CHANNEL = "/api";
export const REVIEW_ENDPOINT = "ci-diet-review";
interface ReviewSettings { readonly engine: EngineSettings; readonly localApplyEnabled: boolean }
interface ReviewRequest {
  action: "load" | "prepare" | "approve" | "apply" | "revert" | "measure" | "suggest" | "evaluate";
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
    return { ...metrics, runs: runs.map(({ id, observation }) => ({
      id, observation: observation === null || !timed.has(id) ? null : {
        jobs: observation.jobs.map(({ seconds }) => ({ seconds })),
      },
    })) };
  };
  const effect = saved.effect;
  const scenario = effect.criticalPathScenario;
  const displayScenario = scenario.status === "unavailable" ? scenario : {
    status: scenario.status, baselineSeconds: scenario.baselineCriticalPathWorkSeconds,
    scenarioSeconds: scenario.scenarioCriticalPathWorkSeconds, reductionSeconds: scenario.reductionSeconds,
    pathChanged: scenario.pathChanged, beforeSamples: scenario.beforeSamples, afterSamples: scenario.afterSamples,
    baselineJobs: scenario.baselineCriticalJobs.slice(0, 12).map(({ name }) => name),
    scenarioJobs: scenario.scenarioCriticalJobs.slice(0, 12).map(({ name }) => name),
    baselineJobCount: scenario.baselineCriticalJobs.length, scenarioJobCount: scenario.scenarioCriticalJobs.length,
  };
  return { measuredAt: saved.measuredAt, effect: {
    changeId: effect.changeId, comparable: effect.comparable, comparisonStatus: effect.comparisonStatus,
    transition: effect.verified?.transition ?? null,
    observedReductionSeconds: effect.observedReductionSeconds,
    observedMedianReductionSeconds: effect.observedMedianReductionSeconds,
    criticalPathScenario: displayScenario,
    cache: effect.cache.slice(0, 12), cacheCount: effect.cache.length,
    before: phase(effect.before), after: phase(effect.after),
    blockers: effect.blockers, warnings: effect.warnings,
  } };
}

function requestOf(value: unknown): ReviewRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["action", "sessionId", "id", "confirmation", "beforeRuns", "afterRuns", "expectedAttempts", "proposalId", "reportId", "ciOnly", "replaceSafe", "consumerMinDays", "quality", "verdict", "reason", "suppressDays"].includes(key))) throw new Error("INVALID_REQUEST");
  if (typeof record.action !== "string" || !["load", "prepare", "approve", "apply", "revert", "measure", "suggest", "evaluate"].includes(record.action)
    || typeof record.sessionId !== "string" || record.sessionId.length === 0 || record.sessionId.length > 256
    || (record.id !== undefined && (typeof record.id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(record.id)))
    || (record.confirmation !== undefined && (typeof record.confirmation !== "string" || record.confirmation.length > 200))) throw new Error("INVALID_REQUEST");
  if (record.action !== "load" && typeof record.id !== "string") throw new Error("INVALID_REQUEST");
  if ((record.action === "prepare" || record.action === "evaluate")
    && (typeof record.reportId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(record.reportId))) throw new Error("INVALID_REQUEST");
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

function browserReport(report: Pick<AnalysisReport, "reportId" | "generatedAt" | "coverage" | "metrics" | "findings"> | null,
  mode: "static" | "history" | "quality", latest: ReturnType<typeof latestEvaluations>, now: Date,
  readSource: ReturnType<typeof workflowSourceReader>, links: ReturnType<typeof findingLifecycle>) {
  if (report === null) return null;
  const locale = resolveRequestedLocale(null, process.env);
  return { mode, reportId: report.reportId, generatedAt: report.generatedAt,
    coverage: report.coverage, metrics: report.metrics, findings: report.findings.map((finding) => {
      const localized = localizedFinding(finding, locale);
      const target = isPatchRule(finding.ruleId) ? findingTarget(finding) : null;
      const reviewed = findingReview(finding, latest, now, readSource);
      return { ...reviewed, lifecycle: links.get(finding.fingerprint) ?? null, id: finding.findingId, ruleId: finding.ruleId, workflowPath: finding.workflowPath,
        title: localized.title, renderedText: localized.text, target,
        canPrepare: mode !== "quality" && target !== null && finding.patchability !== "blocked" && (mode === "history" || finding.ruleId === "CD006") };
    }) };
}

export class ReviewService {
  private readonly rootForSession: (id: string) => string;
  private readonly settings: () => ReviewSettings;
  private readonly collect: typeof collectChangeEffect;
  constructor(rootForSession: (id: string) => string, settings: () => ReviewSettings, collect: typeof collectChangeEffect = collectChangeEffect) {
    this.rootForSession = rootForSession;
    this.settings = settings;
    this.collect = collect;
  }

  private preview(store: PatchStore, stored: StoredPlan, settings: ReviewSettings, now: Date, readSource: ReturnType<typeof workflowSourceReader>, usedPlans?: ReadonlySet<string>) {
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
    if (plan.payload.ruleIds.some((id) => !settings.engine.config.apply.allowedRules.includes(id))) blockers.push("RULE_NOT_ALLOWED");
    if ((usedPlans ?? new Set(store.listChanges().filter((change) => change.state !== "NOT_APPLIED").map((change) => change.planId))).has(plan.planId)) blockers.push("PLAN_ALREADY_USED");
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
    const reader = new PatchStore(stateDir, settings.engine.config.storage);
    const hasBindings = existsSync(join(stateDir, "bindings"));
    if (request.action === "load") {
      const binding = hasBindings ? reader.reports.findReportBindingByRoot(root) : null;
      const reports = binding === null ? [] : currentFindingReports(reader, binding.bindingId);
      const plans = binding === null ? [] : reader.listPlans().filter(({ plan }) => plan.payload.bindingId === binding.bindingId);
      const changes = binding === null ? [] : reader.listChanges().filter((change) => change.bindingId === binding.bindingId);
      const measurements = new Map(changes.map((change) => [change.changeId, reader.readMeasurement(change.changeId, change)]));
      const usedPlans = new Set(changes.filter((change) => change.state !== "NOT_APPLIED").map((change) => change.planId));
      const readSource = binding === null ? () => null : workflowSourceReader(binding, settings.engine.config.storage.workflowMaxBytes);
      const now = new Date();
      let reviewError: string | null = null;
      const records = (() => {
        try { return binding === null ? [] : reader.reviews.list(binding.bindingId); }
        catch (error) {
          if (!(error instanceof StoreCorruptionError)) throw error;
          reviewError = error.message;
          return [];
        }
      })();
      const latest = latestEvaluations(records);
      const links = binding === null ? new Map() : findingLifecycle(reader, binding.bindingId, plans, changes,
        (changeId) => measurements.get(changeId)?.measuredAt ?? null);
      const quality = binding === null || request.quality !== true ? null : reviewRuleQuality(reader, binding, settings.engine.config, latest);
      const [primary, secondary] = reports;
      return { root, bindingId: binding?.bindingId ?? null, localApplyEnabled: settings.localApplyEnabled, networkEnabled: settings.engine.networkEnabled,
        report: browserReport(primary ?? null, primary === undefined ? "static" : reportMode(primary), latest, now, readSource, links),
        staticReport: browserReport(secondary ?? null, "static", latest, now, readSource, links),
        qualityReport: browserReport(quality?.view ?? null, "quality", latest, now, readSource, links),
        qualityRules: quality?.rules ?? [], reviewError,
        reviewHistory: records.map((record) => ({ ...record, lifecycle: links.get(record.evaluation.fingerprint) ?? null })).reverse(),
        plans: plans.map((stored) => this.preview(reader, stored, settings, now, readSource, usedPlans)),
        changes: changes.map(({ changeId, workflowPath, state }) => ({ changeId, workflowPath, state,
          measurement: reviewMeasurement(measurements.get(changeId) ?? null) })) };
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
      const evidence = (() => {
        try { return reader.readHistoryEvidence(binding.bindingId); }
        catch (error) {
          if (request.action === "measure" && !recommended && error instanceof StoreCorruptionError) return null;
          throw error;
        }
      })();
      const selected = request.action === "measure" && !recommended ? { before: request.beforeRuns!, after: request.afterRuns! } : undefined;
      const suggestion = suggestChangeSamples(change, evidence?.history ?? null, { historyReportId: evidence?.report.reportId, selected });
      if (request.action === "suggest") return suggestion;
      const before = request.beforeRuns!, after = request.afterRuns!;
      const verified = suggestion.verified ?? undefined;
      const samples = verified === undefined ? [] : [...verified.before, ...verified.after];
      if (recommended && (verified === undefined || !selectionMatchesIds(verified, before, after)
        || (request.proposalId !== undefined && request.proposalId !== verified.proposalId)
        || request.expectedAttempts?.some((attempt, index) => attempt !== samples[index]?.attempt))) {
        throw new Error("MEASUREMENT_SUGGESTION_CHANGED");
      }
      const deadline = withDeadline(signal, 120_000, "measure");
      try {
        const effect = await this.collect(binding.repositoryFullName, change, before, after, {
          signal: deadline.signal, selection: recommended ? "recommended" : "manual", verified,
        });
        signal.throwIfAborted();
        const current = reader.readChange(change.changeId);
        if (current?.state !== "APPLIED" || current.planDigest !== change.planDigest
          || current.updatedAt !== change.updatedAt) throw new Error("CHANGE_CHANGED_DURING_COLLECTION");
        PatchStore.open(stateDir, settings.engine.config.storage).saveMeasurement(effect, new Date());
        return { state: effect.comparable ? "measured" : "blocked", reasons: effect.blockers };
      } finally { deadline.dispose(); }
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

interface ReviewPeer {
  readonly id: string;
  readonly principal: { readonly kind: string };
}

interface Connection {
  readonly browserPeer: { readonly id: string };
  admit(request: Request): { peer: ReviewPeer } | { rejection: number };
  readonly fetch: { register(route: { path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => Promise<void> };
}

export function registerReview(ctx: Context, settings: () => ReviewSettings): void {
  // CLI-only / older hosts keep their tools even when the browser carrier is absent.
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection", "sessions", "webServer"], (scope) => {
    // DSH 0.3 creates a separate peer per browser login. Cordis requires
    // explicit injection of the authentication registry used by admit().
    if (scope.get("connection.authentication") !== undefined) {
      scope.inject(["connection", "sessions", "webServer", "connection.authentication", "deviceHub"], (host) => {
        const hub = host.get("deviceHub") as { hasPresence(peer: ReviewPeer): boolean };
        mountReview(host, settings, (peer) => hub.hasPresence(peer));
      });
    } else {
      const connection = scope.get("connection") as Connection;
      mountReview(scope, settings, (peer) => peer.id === connection.browserPeer.id);
    }
  });
}

function mountReview(scope: Context, settings: () => ReviewSettings, isBrowser: (peer: ReviewPeer) => boolean): void {
  const connection = scope.get("connection") as Connection;
  const sessions = scope.get("sessions") as { get(id: string): unknown };
  const service = new ReviewService((id) => {
    const session = sessions.get(id) as { header?: { cwd?: string } } | undefined;
    if (session === undefined) throw new Error("SESSION_NOT_FOUND");
    const directories = scope.get("workingDirectory") as { get(session: unknown): string } | undefined;
    const root = directories?.get(session) ?? session.header?.cwd;
    if (root === undefined) throw new Error("SESSION_WORKSPACE_UNAVAILABLE");
    return root;
  }, settings);
  // /api has one Gateway-owned RPC interceptor. Exact extension routes use
  // the public Fetch registry and retain Connection's Host/Origin/auth fence.
  scope.effect(() => connection.fetch.register({ path: REVIEW_CHANNEL + "/" + REVIEW_ENDPOINT, methods: ["POST"], requestBody: "buffered", async fetch(request) {
    const admission = connection.admit(request);
    if ("rejection" in admission || admission.peer.principal.kind !== "owner" || !isBrowser(admission.peer)) {
      return new Response("BROWSER_OWNER_REQUIRED", { status: 403 });
    }
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return new Response("INVALID_REQUEST", { status: 415 });
    let envelope: { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown };
    try { envelope = await request.json() as typeof envelope; }
    catch { return new Response("INVALID_REQUEST", { status: 400 }); }
    if (envelope === null || typeof envelope !== "object" || envelope.type !== "client-request" || envelope.method !== REVIEW_ENDPOINT
      || typeof envelope.rpcId !== "string" || envelope.rpcId.length === 0 || envelope.rpcId.length > 256) return new Response("INVALID_REQUEST", { status: 400 });
    let result: unknown;
    try { result = { ok: true, value: await service.execute(envelope.payload, "dsh-browser-owner", request.signal) }; }
    catch (error) { result = { ok: false, error: { code: "CI_DIET_REVIEW", message: error instanceof Error ? error.message : String(error), details: {} } }; }
    return Response.json({ type: "server-response", rpcId: envelope.rpcId, result });
  } }));
}
