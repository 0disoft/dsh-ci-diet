import { existsSync, realpathSync } from "node:fs";
import type { Context, Volatile } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { CURRENCY_CHOICES, type CurrencyChoice } from "../../shared/currency.ts";
import { defaultPluginSettings, engineSettingsOf } from "../../core/config/plugin-settings.ts";
import type { PluginSettingsValues } from "../../core/config/plugin-settings.ts";
import { HISTORY_CONCURRENT_REQUESTS_MAX, HISTORY_CONCURRENT_REQUESTS_MIN, HISTORY_LOOKBACK_DAYS_MAX, HISTORY_LOOKBACK_DAYS_MIN } from "../../core/policy/constants.ts";
import { reportMode } from "../../core/analysis/report.ts";
import { AXIS_NAMES, RULE_IDS } from "../../core/model/domain.ts";
import { DEFAULT_ENABLED_RULES } from "../../core/rules/index.ts";
import type { RuleId } from "../../core/model/domain.ts";
import type { Coverage, Dimension } from "../../core/contracts/schema.ts";
import { PatchStore } from "../../core/patch/store.ts";
import { claimsFromTokens, PATCH_RULES } from "../../core/patch/eligibility.ts";
import type { PatchRule } from "../../core/patch/eligibility.ts";
import { prepareWorkspacePlan, savePreparedPlan } from "../../core/patch/workspace-plan.ts";
import { lookupGithubRemote } from "../../core/scan/binding.ts";
import { discoverWorkflows } from "../../core/scan/discover.ts";
import { runStaticScan } from "../../core/scan/scan.ts";
import { defaultStateDir } from "../../core/state/paths.ts";
import { collectWorkspaceHistory } from "../../core/history/workspace-sync.ts";
import { parseWorkflow } from "../../core/workflow/parse.ts";
import { localizedFinding } from "../../core/report/localize.ts";
import { resolveRequestedLocale } from "../../shared/i18n/host.ts";
import { createTranslator } from "../../shared/i18n/index.ts";
import { registerPreflight } from "./preflight.ts";
import { registerReview } from "./review.ts";
import { BILLING_DEFAULTS_REVISION, registerDefaultsMigration } from "./defaults-migration.ts";
export const name = "ci-diet";
export const inject = ["tools"];

/**
 * Live settings. Every engine-facing value is volatile: the Settings page and
 * the Plugins page edit the same reference, and the next tool call reads it.
 */
export interface Config {
  defaultsRevision: Volatile<number>;
  preflightEnabled: Volatile<boolean>;
  preflightBlocking: Volatile<boolean>;
  networkEnabled: Volatile<boolean>;
  /** Human browser approval and local writes; never enables model write tools. */
  localApplyEnabled: Volatile<boolean> | boolean;
  stateDir: Volatile<string>;
  rules: Volatile<readonly RuleId[]>;
  historyLookbackDays: Volatile<number>;
  historyMaxRuns: Volatile<number>;
  historyMaxRequests: Volatile<number>;
  historyConcurrentRequests: Volatile<number>;
  historyRequestTimeoutMs: Volatile<number>;
  storageStoreMaxBytes: Volatile<number>;
  storageWorkflowMaxBytes: Volatile<number>;
  storageCacheMaxBytes: Volatile<number>;
  storageCacheDays: Volatile<number>;
  storageReportDays: Volatile<number>;
  storagePlanDays: Volatile<number>;
  /** Hidden compatibility input, removed from the profile by migration. */
  billingEnabled: Volatile<boolean>;
  billingUsage: Volatile<boolean>;
  displayCurrency: Volatile<CurrencyChoice>;
  billingIncludedMinutes: Volatile<number | null>;
  billingAccountMinutesUsed: Volatile<number | null>;
}

const SHIPPED = defaultPluginSettings();

const RULE_SCHEMA = Schema.union(RULE_IDS.map((ruleId) => Schema.const(ruleId)));

export const Config = Schema.object({
  // Persisted per profile, never in the bundle: old user-layer false values
  // must migrate even when the inherited bundle has already been updated.
  defaultsRevision: Schema.number().min(0).step(1).default(0).hidden().volatile(),
  preflightEnabled: Schema.boolean().default(SHIPPED.preflightEnabled).volatile(),
  preflightBlocking: Schema.boolean().default(SHIPPED.preflightBlocking).volatile(),
  networkEnabled: Schema.boolean().default(SHIPPED.networkEnabled).volatile(),
  localApplyEnabled: Schema.boolean().default(SHIPPED.localApplyEnabled).volatile(),
  stateDir: Schema.string().default(SHIPPED.stateDir).volatile(),
  // The contract lives in the schema itself: a save that disables every rule is
  // rejected here, before the next tool call has to fail.
  rules: Schema.array(RULE_SCHEMA).min(1).default([...DEFAULT_ENABLED_RULES]).volatile(),
  historyLookbackDays: Schema.number().min(HISTORY_LOOKBACK_DAYS_MIN).max(HISTORY_LOOKBACK_DAYS_MAX).step(1).default(SHIPPED.historyLookbackDays).volatile(),
  historyMaxRuns: Schema.number().min(1).step(1).default(SHIPPED.historyMaxRuns).volatile(),
  historyMaxRequests: Schema.number().min(1).step(1).default(SHIPPED.historyMaxRequests).volatile(),
  historyConcurrentRequests: Schema.number().min(HISTORY_CONCURRENT_REQUESTS_MIN).max(HISTORY_CONCURRENT_REQUESTS_MAX).step(1).default(SHIPPED.historyConcurrentRequests).volatile(),
  historyRequestTimeoutMs: Schema.number().min(1).step(1).default(SHIPPED.historyRequestTimeoutMs).volatile(),
  storageStoreMaxBytes: Schema.number().min(0).step(1).default(SHIPPED.storageStoreMaxBytes).volatile(),
  storageWorkflowMaxBytes: Schema.number().min(0).step(1).default(SHIPPED.storageWorkflowMaxBytes).volatile(),
  storageCacheMaxBytes: Schema.number().min(0).step(1).default(SHIPPED.storageCacheMaxBytes).volatile(),
  storageCacheDays: Schema.number().min(0).step(1).default(SHIPPED.storageCacheDays).volatile(),
  storageReportDays: Schema.number().min(0).step(1).default(SHIPPED.storageReportDays).volatile(),
  storagePlanDays: Schema.number().min(0).step(1).default(SHIPPED.storagePlanDays).volatile(),
  billingUsage: Schema.boolean().default(SHIPPED.billingUsage).volatile(),
  displayCurrency: Schema.union(CURRENCY_CHOICES.map(code => Schema.const(code))).default(SHIPPED.displayCurrency).volatile(),
  billingEnabled: Schema.boolean().default(false).hidden().volatile(),
  billingIncludedMinutes: Schema.union([Schema.number().min(0).max(Number.MAX_SAFE_INTEGER).step(1), Schema.const(null)]).default(SHIPPED.billingIncludedMinutes).volatile(),
  billingAccountMinutesUsed: Schema.union([Schema.number().min(0).max(Number.MAX_SAFE_INTEGER).step(1), Schema.const(null)]).default(SHIPPED.billingAccountMinutesUsed).volatile(),
});

/** Read every engine-facing setting from its live reference. */
export function readPluginSettings(config: Config): PluginSettingsValues {
  // Keep the previous meaning while the locked migration is still pending.
  const legacyZero = config.defaultsRevision.get() < BILLING_DEFAULTS_REVISION && config.billingEnabled.get() ? 0 : null;
  return {
    preflightEnabled: config.preflightEnabled.get(),
    preflightBlocking: config.preflightBlocking.get(),
    networkEnabled: config.networkEnabled.get(),
    localApplyEnabled: typeof config.localApplyEnabled === "boolean" ? config.localApplyEnabled : config.localApplyEnabled.get(),
    stateDir: config.stateDir.get(),
    rules: [...config.rules.get()],
    historyLookbackDays: config.historyLookbackDays.get(),
    historyMaxRuns: config.historyMaxRuns.get(),
    historyMaxRequests: config.historyMaxRequests.get(),
    historyConcurrentRequests: config.historyConcurrentRequests.get(),
    historyRequestTimeoutMs: config.historyRequestTimeoutMs.get(),
    storageStoreMaxBytes: config.storageStoreMaxBytes.get(),
    storageWorkflowMaxBytes: config.storageWorkflowMaxBytes.get(),
    storageCacheMaxBytes: config.storageCacheMaxBytes.get(),
    storageCacheDays: config.storageCacheDays.get(),
    storageReportDays: config.storageReportDays.get(),
    storagePlanDays: config.storagePlanDays.get(),
    billingUsage: config.billingUsage.get(),
    displayCurrency: config.displayCurrency.get(),
    billingIncludedMinutes: config.billingIncludedMinutes.get() ?? legacyZero,
    billingAccountMinutesUsed: config.billingAccountMinutesUsed.get() ?? legacyZero,
  };
}

function stateDirOf(config: Config): string {
  const stateDir = config.stateDir.get();
  return stateDir === "" ? defaultStateDir() : stateDir;
}

/** True when history collection stopped early; the model must not treat the window as complete. */
export function isHistoryTruncated(coverage: Pick<Dimension, "status" | "reasons">): boolean {
  return coverage.status === "partial" || coverage.reasons.some((reason) => reason === "RUN_LIMIT_REACHED" || reason === "ARTIFACT_RUN_LIMIT_REACHED");
}

const SHELL_SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote one argument for the shell the copied command will be pasted into.
 * The path is user-controlled, so it must never reach a shell as syntax.
 */
export function shellQuoteArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (SHELL_SAFE_ARG.test(value)) return value;
  if (platform === "win32") {
    // Windows agents paste into PowerShell, where single quotes suppress all expansion
    // and a literal single quote is written by doubling it.
    return "'" + value.replaceAll("'", "''") + "'";
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export interface NextCommandInput {
  rule: string;
  workflowPath: string;
  cwd?: string | undefined;
  stateDir?: string | undefined;
  job?: string | undefined;
  step?: number | undefined;
  minutes?: number | undefined;
  claims?: readonly string[] | undefined;
}

/** Build the argv-style command a human copies, with every value shell-quoted. */
export function buildNextCommand(input: NextCommandInput, platform: NodeJS.Platform = process.platform): string {
  const argv: string[] = ["ci-diet", "plan", "--rule", input.rule, "--workflow", input.workflowPath];
  if (input.cwd !== undefined) argv.push("--cwd", input.cwd);
  if (input.stateDir !== undefined) argv.push("--state-dir", input.stateDir);
  if (input.job !== undefined) argv.push("--job", input.job);
  if (input.step !== undefined) argv.push("--step", String(input.step));
  if (input.minutes !== undefined) argv.push("--minutes", String(input.minutes));
  if ((input.claims ?? []).length > 0) argv.push("--claims", (input.claims ?? []).join(","));
  return argv.map((arg) => shellQuoteArg(arg, platform)).join(" ");
}

function text(value: string) {
  return [{ type: "text" as const, text: value }];
}

const coverageSummary = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: { axis: { type: "string" }, status: { type: "string" } },
  },
} as const;

const metricSummary = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: { name: { type: "string" }, status: { type: "string" }, value: { type: "string" } },
  },
} as const;

const metricNames = [
  "observedRunnerSeconds",
  "queueSeconds",
  "executionSpanSeconds",
  "criticalPathWorkSeconds",
  "candidateRemovableSeconds",
  "modeledRoundedMinutes",
  "listPriceUsd",
  "estimatedMarginalUsd",
  "actualBilledUsd",
] as const;

function coverageRows(coverage: Coverage): { axis: string; status: string }[] {
  return AXIS_NAMES.map((axis) => ({ axis, status: coverage[axis].status }));
}

function metricRows(metrics: Record<string, { status: string; value: number | string | null }>): { name: string; status: string; value: string }[] {
  return metricNames.map((name) => {
    const metric = metrics[name] ?? { status: "unknown", value: null };
    const value = metric.value === null ? "" : String(metric.value);
    return { name, status: metric.status, value };
  });
}

interface ToolRootExec { readonly agent?: unknown }

/** The session directory when the model omitted `cwd`, never the Host launch directory. */
function toolRoot(ctx: Context, exec: ToolRootExec, requested: string | undefined, requireSessionRoot = false): string {
  if (requested !== undefined) return requested;
  const service = (ctx as { get?: (name: string) => unknown }).get?.call(ctx, "workingDirectory") as { get(session: unknown): string } | undefined;
  const session = exec.agent === undefined ? undefined : (exec.agent as { session?: unknown }).session;
  if (session !== undefined && service !== undefined) {
    try {
      return service.get(session);
    } catch {
      // Reports must not silently select the Host's repository when a live
      // session's directory cannot be resolved.
    }
  }
  if (requireSessionRoot && exec.agent !== undefined) throw new Error("session workspace is unavailable; pass cwd explicitly");
  return process.cwd();
}

export function apply(ctx: Context, config: Config) {
  registerDefaultsMigration(ctx, () => config.defaultsRevision.get());
  registerReview(ctx, () => ({ billingUsage: config.billingUsage.get(), engine: engineSettingsOf(readPluginSettings(config)), displayCurrency: config.displayCurrency.get(),
    localApplyEnabled: typeof config.localApplyEnabled === "boolean" ? config.localApplyEnabled : config.localApplyEnabled.get() }));
  // The registry captures this text at mount time; a live locale switch needs a reload.
  const locale = resolveRequestedLocale(null, process.env);
  const t = createTranslator(locale);
  registerPreflight(ctx, () => ({ enabled: config.preflightEnabled.get(), blocking: config.preflightBlocking.get(),
    rules: config.rules.get(), maxWorkflowBytes: config.storageWorkflowMaxBytes.get() }),
  (blocking) => t(blocking ? "dsh.preflight.notice" : "dsh.preflight.advisory"));
  ctx.tools.register(defineTool({
    name: "ci_diet_scan",
    description: t("dsh.scan.description"),
    parameters: {
      cwd: { type: "string", description: t("dsh.param.cwd") },
      rules: { type: "array", items: { type: "string", enum: [...RULE_IDS] }, description: t("dsh.param.rules") },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          root: { type: "string" },
          reportId: { type: "string" },
          workflowsParsed: { type: "number" },
          workflowsTotal: { type: "number" },
          findings: { type: "array", items: { type: "object", additionalProperties: true } },
          coverage: coverageSummary,
        },
        additionalProperties: false,
      },
      render: (_args, value) =>
        text(t("dsh.scan.render", {
          parsed: value.workflowsParsed ?? 0,
          total: value.workflowsTotal ?? 0,
          findings: (value.findings ?? []).length,
          report: value.reportId ?? "",
        })),
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const settings = engineSettingsOf(readPluginSettings(config));
      const root = toolRoot(ctx, exec, args.cwd);
      const rules = (args.rules as readonly RuleId[] | undefined) ?? settings.enabledRules;
      const scan = runStaticScan({ stateDir: stateDirOf(config), workspaceRoot: root, enabledRules: rules, maxWorkflowBytes: settings.config.storage.workflowMaxBytes });
      if (!existsSync(root)) throw new Error("workspace does not exist: " + root);
      const store = PatchStore.open(stateDirOf(config), settings.config.storage);
      store.saveBinding(scan.binding);
      store.saveReport(scan.report);
      return {
        root: scan.binding.workspaceRoot,
        reportId: scan.report.reportId,
        workflowsParsed: scan.workflows.length,
        workflowsTotal: scan.workflows.length + scan.skipped.length,
        findings: scan.report.findings.map((finding) => ({
          ruleId: finding.ruleId,
          title: localizedFinding(finding, locale).title,
          patchability: finding.patchability,
          workflowPath: finding.workflowPath,
        })),
        coverage: coverageRows(scan.report.coverage),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "ci_diet_sync",
    description: t("dsh.sync.description"),
    parameters: {
      cwd: { type: "string", description: t("dsh.param.cwd") },
      repo: { type: "string", description: t("dsh.param.repo") },
      days: { type: "number", description: t("dsh.param.days", { minDays: HISTORY_LOOKBACK_DAYS_MIN, maxDays: HISTORY_LOOKBACK_DAYS_MAX }) },
      quality: { type: "boolean", description: t("dsh.param.quality") },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          repository: { type: "string" },
          reportId: { type: "string" },
          findings: { type: "array", items: { type: "object", additionalProperties: true } },
          coverage: coverageSummary,
          truncated: { type: "boolean" },
          reusedRuns: { type: "number" },
          requests: { type: "array", items: { type: "object", properties: {
            family: { type: "string" }, executionMs: { type: "number" }, waitMs: { type: "number" },
            responseBytes: { type: "number" }, retries: { type: "number" },
          }, additionalProperties: false } },
          reused: { type: "object", properties: { attempts: { type: "number", required: true }, definitions: { type: "number", required: true },
            commits: { type: "number", required: true } }, additionalProperties: false },
        },
        additionalProperties: false,
      },
      render: (_args, value) =>
        text(t("dsh.sync.render", { repository: value.repository ?? "", findings: (value.findings ?? []).length, report: value.reportId ?? "" })),
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const settings = engineSettingsOf(readPluginSettings(config));
      if (!settings.networkEnabled) throw new Error("network access is disabled; enable networkEnabled in the ci-diet settings");
      const root = toolRoot(ctx, exec, args.cwd);
      const discovery = discoverWorkflows(root, { maxBytes: settings.config.storage.workflowMaxBytes });
      const workflows = discovery.workflows.map((file) => parseWorkflow(file.path, file.text));
      let owner: string;
      let repo: string;
      if (args.repo !== undefined) {
        const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(args.repo);
        if (match === null) throw new Error("invalid repository; expected owner/name");
        owner = match[1]!;
        repo = match[2]!;
      } else {
        const lookup = lookupGithubRemote(root);
        if (lookup.kind === "error") {
          const detail = lookup.error instanceof Error ? lookup.error.message : String(lookup.error);
          throw new Error("could not read the GitHub origin remote: " + detail);
        }
        if (lookup.kind === "none") throw new Error("no GitHub origin remote found; pass repo explicitly");
        [owner, repo] = [lookup.remote.owner, lookup.remote.repository];
      }
      const days = args.days ?? settings.config.history.lookbackDays;
      if (!Number.isSafeInteger(days) || days < HISTORY_LOOKBACK_DAYS_MIN || days > HISTORY_LOOKBACK_DAYS_MAX) throw new Error("days must be an integer between " + HISTORY_LOOKBACK_DAYS_MIN + " and " + HISTORY_LOOKBACK_DAYS_MAX);
      const syncConfig = { ...settings.config, history: { ...settings.config.history, lookbackDays: days } };
      const stateDir = stateDirOf(config);
      const reader = new PatchStore(stateDir, syncConfig.storage);
      const checkpoint = reader.syncCheckpoint(discovery.root, owner + "/" + repo, syncConfig.storage.cacheDays);
      const { synced, binding, history, report } = await collectWorkspaceHistory(root, workflows, {
        stateDir, usageCache: reader.billing.usage, owner, repo, billingUsage: config.billingUsage.get(), enabledRules: settings.enabledRules, reviewQuality: args.quality === true, config: syncConfig, now: new Date(), signal: exec.signal, checkpoint,
      });
      exec.signal.throwIfAborted();
      const store = PatchStore.open(stateDir, settings.config.storage);
      // An older overlapping sync must not publish its binding, history, or report.
      store.saveHistorySnapshot(binding, history, report);
      const truncated = isHistoryTruncated(history.coverage.history);
      return {
        repository: history.repositoryFullName,
        reportId: report.reportId,
        findings: report.findings.map((finding) => ({
          ruleId: finding.ruleId,
          title: localizedFinding(finding, locale).title,
          patchability: finding.patchability,
          workflowPath: finding.workflowPath,
        })),
        coverage: coverageRows(report.coverage),
        truncated,
        reused: synced.reused,
        reusedRuns: synced.reusedRuns,
        ...(process.env.CI_DIET_GITHUB_METRICS === "1" ? { requests: [...synced.requests] } : {}),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "ci_diet_report",
    description: t("dsh.report.description"),
    parameters: {
      cwd: { type: "string", description: t("dsh.param.cwd") },
      source: { type: "string", enum: ["static", "history"], description: t("report.mode.label") },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          reportId: { type: "string" },
          source: { type: "string", enum: ["static", "history"] },
          generatedAt: { type: "string" },
          repository: { type: "string" },
          findings: { type: "array", items: { type: "object", additionalProperties: true } },
          metrics: metricSummary,
          coverage: coverageSummary,
        },
        additionalProperties: false,
      },
      render: (_args, value) => text(t("dsh.report.render", { report: value.reportId ?? "", repository: value.repository ?? "", findings: (value.findings ?? []).length })),
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const settings = engineSettingsOf(readPluginSettings(config));
      const root = realpathSync.native(toolRoot(ctx, exec, args.cwd, true));
      const store = PatchStore.open(stateDirOf(config), settings.config.storage);
      const binding = store.reports.findReportBindingByRoot(root);
      const report = binding === null ? null : args.source === "static" ? store.latestStaticReportForBinding(binding.bindingId)
        : args.source === "history" ? store.reports.currentHistoryReportForBinding(binding.bindingId)
          : store.latestReportForBinding(binding.bindingId);
      if (report === null) throw new Error("no report stored yet for this workspace; run ci_diet_scan or ci_diet_sync first");
      return {
        reportId: report.reportId,
        source: reportMode(report),
        generatedAt: report.generatedAt,
        repository: binding?.repositoryFullName ?? "unknown",
        findings: report.findings.map((finding) => ({
          ruleId: finding.ruleId,
          title: localizedFinding(finding, locale).title,
          patchability: finding.patchability,
          workflowPath: finding.workflowPath,
        })),
        metrics: metricRows(report.metrics),
        coverage: coverageRows(report.coverage),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "ci_diet_prune",
    description: t("dsh.prune.description"),
    parameters: {},
    output: {
      schema: {
        type: "object",
        properties: {
          removedReports: { type: "number" },
          removedPlans: { type: "number" },
          removedCacheEntries: { type: "number" },
          bytesFreed: { type: "number" },
          bytes: { type: "number" },
          files: { type: "number" },
          limit: { type: "number" },
          percent: { type: "number" },
          warning: { type: "boolean" },
          blocked: { type: "boolean" },
        },
        additionalProperties: false,
      },
      render: (_args, value) => text(t("dsh.prune.render", {
        reports: value.removedReports ?? 0,
        plans: value.removedPlans ?? 0,
        cache: value.removedCacheEntries ?? 0,
        bytes: value.bytesFreed ?? 0,
        used: value.bytes ?? 0,
        limit: value.limit ?? 0,
        percent: value.percent ?? 0,
      })),
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted();
      const settings = engineSettingsOf(readPluginSettings(config));
      const store = PatchStore.open(stateDirOf(config), settings.config.storage);
      // Retention and the cache cap come from the live settings; applied-change
      // backups are never deleted here because the contract requires a human
      // confirmation token issued by the CLI listing.
      const pruned = store.prune(new Date(), {
        reportDays: settings.config.storage.reportDays,
        planDays: settings.config.storage.planDays,
        cacheDays: settings.config.storage.cacheDays,
        cacheMaxBytes: settings.config.storage.cacheMaxBytes,
      });
      return { ...pruned, ...store.storageStatus() };
    },
  }));

  ctx.tools.register(defineTool({
    name: "ci_diet_plan",
    description: t("dsh.plan.description"),
    parameters: {
      rule: { type: "string", enum: [...PATCH_RULES], required: true, description: t("dsh.param.rule") },
      workflow: { type: "string", description: t("dsh.param.workflow") },
      job: { type: "string", description: t("dsh.param.job") },
      step: { type: "number", description: t("dsh.param.step") },
      minutes: { type: "number", description: t("dsh.param.minutes") },
      cwd: { type: "string", description: t("dsh.param.cwd") },
      claims: {
        type: "array",
        items: { type: "string" },
        description:
          "Premises for this reviewable plan: ci-only, replace-safe, artifact-purpose:temporary|release, " +
          "consumer-min-days:N, reviewed-opaque-nodes. The tool never approves anything.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          workflowPath: { type: "string" },
          edits: { type: "array", items: { type: "object", additionalProperties: true } },
          planId: { type: "string" },
          planDigest: { type: "string", description: t("dsh.param.planDigest") },
          writeAllowed: { type: "boolean" },
          coverageLevel: { type: "string" },
          blockers: { type: "array", items: { type: "string" } },
          nextCommand: { type: "string" },
        },
        additionalProperties: false,
      },
      render: (_args, value) =>
        text(value.writeAllowed
          ? t("dsh.plan.render", { edits: (value.edits ?? []).length, workflow: value.workflowPath ?? "", command: value.nextCommand ?? "" })
          : t("dsh.plan.blocked", { edits: (value.edits ?? []).length, workflow: value.workflowPath ?? "", blockers: (value.blockers ?? []).join(", ") })),
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const settings = engineSettingsOf(readPluginSettings(config));
      const stateDir = stateDirOf(config);
      const store = PatchStore.open(stateDir, settings.config.storage);
      const root = realpathSync.native(toolRoot(ctx, exec, args.cwd));
      const rule = args.rule as PatchRule;
      const requested = prepareWorkspacePlan(store, {
        root,
        config: settings.config,
        rule,
        workflowPath: args.workflow ?? null,
        jobKey: args.job ?? null,
        stepIndex: args.step ?? null,
        minutes: args.minutes ?? null,
        claims: claimsFromTokens(args.claims ?? []),
        evidenceRef: "dsh:plan:" + rule,
        issuedBy: { channel: "human-cli", subjectId: "dsh-session" },
        now: new Date(),
      });
      if (!requested.ok) {
        switch (requested.blocker) {
          case "REPORT_REQUIRED": throw new Error("no report stored for this workspace; run ci_diet_scan or ci_diet_sync in it first");
          case "WORKFLOW_REQUIRED": throw new Error("workflow is required; several workflow files have eligible findings");
          case "WORKFLOW_NOT_FOUND": throw new Error("workflow not found: " + requested.workflowPath);
          case "WORKFLOW_TOO_LARGE":
          case "WORKFLOW_UNSUPPORTED": throw new Error("workflow cannot be edited safely: " + requested.workflowPath);
        }
      }
      const workflowPath = requested.workflowPath;
      const saved = requested.ok ? savePreparedPlan(store, requested) : null;
      const planId = saved?.planId ?? "";
      const blockers = requested.ok ? [...(saved?.payload.blockers ?? [])] : [...new Set([requested.blocker, ...requested.reasons])];
      const nextCommand = buildNextCommand({
        rule,
        workflowPath,
        cwd: root,
        stateDir,
        job: args.job as string | undefined,
        step: args.step as number | undefined,
        minutes: args.minutes as number | undefined,
        claims: args.claims as string[] | undefined,
      });
      return {
        workflowPath,
        edits: [...requested.edits],
        planId,
        planDigest: saved?.planDigest ?? "",
        writeAllowed: blockers.length === 0,
        coverageLevel: requested.coverageLevel ?? "skip",
        blockers,
        nextCommand: planId ? "ci-diet plans --plan " + planId + " --state-dir " + shellQuoteArg(stateDir) : nextCommand,
      };
    },
  }));
}

export default { name, inject, Config, apply };
