import { realpathSync } from "node:fs";
import { usageScope } from "../core/billing/usage-cache.ts";
import { createUsageTransport, readScopedUsage } from "../core/billing/monthly-usage.ts";
import { RequestBudget } from "../adapters/github/budget.ts";
import { nextAction } from "../shared/next-action.ts";
import { resolve } from "node:path";
import { runStaticScan } from "../core/scan/scan.ts";
import { lookupGithubRemote } from "../core/scan/binding.ts";
import { discoverWorkflows } from "../core/scan/discover.ts";
import { parseWorkflow } from "../core/workflow/parse.ts";
import { usageLine } from "../shared/monthly-usage.ts";
import { displayCurrency, rateNote } from "../shared/currency.ts";
import { collectWorkspaceHistory } from "../core/history/workspace-sync.ts";
import type { Config } from "../core/contracts/schema.ts";
import { PatchStore } from "../core/patch/store.ts";
import { localizedFinding } from "../core/report/localize.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import type { Locale } from "../shared/i18n/index.ts";
import { EXIT_OK, EXIT_USAGE, EXIT_INCOMPLETE } from "./exit.ts";
import { outputJson } from "./output.ts";
import { parseRepoArgument, type Options } from "./options.ts";
import { type CliRuntime, isIncomplete } from "./context.ts";

export function scan(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const result = runStaticScan({
    stateDir: io.stateDirOf(options),
    workspaceRoot: options.cwd,
    enabledRules: options.rules ?? undefined,
    maxWorkflowBytes: options.config.storage.workflowMaxBytes,
    generatedAt: io.now().toISOString(),
  });
  const { report, binding, workflows, skipped, warnings } = result;
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  store.saveBinding(binding);
  store.saveReport(report);
  const parsedCount = workflows.filter((workflow) => workflow.parseError === null && workflow.unsupported.length === 0).length;

  const lines: string[] = [];
  lines.push(t("cli.scan.root", { name: binding.repositoryFullName, root: binding.workspaceRoot }));
  if (workflows.length === 0) {
    lines.push(t("cli.scan.noWorkflows"));
  } else {
    lines.push(t("cli.scan.workflows", { parsed: parsedCount, total: workflows.length }));
    lines.push(
      t("cli.scan.coverage", {
        status: report.coverage.workflowDefinitions.status,
        fetched: report.coverage.workflowDefinitions.fetched,
        expected: report.coverage.workflowDefinitions.expected ?? "?",
      }),
    );
  }

  if (report.findings.length === 0) {
    lines.push(t("cli.scan.noFindings"));
  } else {
    const ordered = [...report.findings].sort((a, b) =>
      a.ruleId === b.ruleId ? (a.workflowPath < b.workflowPath ? -1 : 1) : a.ruleId < b.ruleId ? -1 : 1,
    );
    for (const finding of ordered) {
      lines.push(t("cli.scan.finding", { rule: finding.ruleId, title: localizedFinding(finding, locale).title }));
    }
    lines.push(t("cli.scan.summary", { findings: report.findings.length }));
  }
  if (skipped.length > 0) lines.push(t("cli.scan.incomplete"));
  if (options.command === "analyze") {
    for (const file of skipped.slice(0, 10)) lines.push(file.reason + " · " + JSON.stringify(file.path));
  }
  lines.push(t("cli.scan.staticNote"));
  if (options.out !== null) lines.push(t("cli.scan.written", { path: resolve(io.context.cwd, options.out) }));

  if (options.command === "analyze") {
    lines.push("→ " + nextAction({ coverage: report.coverage, mode: "static", network: options.network, findings: report.findings.length }));
    if (!options.network) lines.push(t("cli.sync.networkRequired"));
  }
  io.reportText(outputJson("report", report, options.contract), options, lines);

  for (const warning of warnings) io.writeErr(warning + "\n");
  if (options.requireComplete && isIncomplete(report.coverage)) {
    io.writeErr(t("cli.scan.incomplete") + "\n");
    return EXIT_INCOMPLETE;
  }
  return EXIT_OK;
}

export async function sync(io: CliRuntime, options: Options, locale: Locale): Promise<number> {
  const t = createTranslator(locale);
  if (!options.network) {
    io.writeErr(t("cli.sync.networkRequired") + "\n");
    return EXIT_USAGE;
  }

  if (options.billingOnly) {
    const store = new PatchStore(io.stateDirOf(options), options.config.storage);
    const binding = store.reports.findReportBindingByRoot(realpathSync.native(options.cwd));
    const history = binding && store.readLatestHistory(binding.bindingId);
    const scope = history && usageScope(history);
    if (!scope) { io.writeErr("HISTORY_REQUIRED: ci-diet sync --network\n"); return EXIT_USAGE; }
    const signal = io.context.signal ?? new AbortController().signal;
    const now = io.now();
    const transport = createUsageTransport(options.config.history.requestTimeoutMs, {
      budget: new RequestBudget(options.config.history.quotas, 1), signal, cache: false,
    });
    const usage = await store.billing.usage.collect(scope, now, signal, () => readScopedUsage(scope, now, transport, signal), true);
    const currency = displayCurrency(locale);
    const lines = [usageLine(usage, locale, currency)];
    if (currency !== "USD" && usage.status === "available") lines.push(rateNote(currency, locale));
    const json = JSON.stringify({ repository: history.repositoryFullName, usage }, null, 2) + "\n";
    io.reportText(json, { ...options, json: options.json || options.format === "json" }, lines);
    return usage.status === "available" || usage.status === "empty" ? EXIT_OK : EXIT_INCOMPLETE;
  }

  const generatedAt = io.now().toISOString();
  const discovery = discoverWorkflows(options.cwd, { maxBytes: options.config.storage.workflowMaxBytes });
  const workflows = discovery.workflows.map((file) => parseWorkflow(file.path, file.text));

  let owner: string;
  let repository: string;
  if (options.repo !== null) {
    const parsed = parseRepoArgument(options.repo);
    owner = parsed.owner;
    repository = parsed.repository;
  } else {
    const lookup = lookupGithubRemote(discovery.root);
    if (lookup.kind === "error") {
      const detail = lookup.error instanceof Error ? lookup.error.message : String(lookup.error);
      io.writeErr(t("cli.sync.remoteUnavailable", { detail }) + "\n");
      return EXIT_USAGE;
    }
    if (lookup.kind === "none") {
      io.writeErr(t("cli.sync.repoRequired") + "\n");
      return EXIT_USAGE;
    }
    owner = lookup.remote.owner;
    repository = lookup.remote.repository;
  }

  if ((options.accountMinutesUsed === null) !== (options.includedMinutes === null)) {
    io.writeErr(t("cli.invalidValue", { flag: options.accountMinutesUsed === null ? "--account-minutes-used" : "--included-minutes" }) + "\n");
    return EXIT_USAGE;
  }
  const billing = options.accountMinutesUsed === null || options.includedMinutes === null
    ? null
    : { accountMinutesUsed: options.accountMinutesUsed, includedMinutes: options.includedMinutes };
  const baseConfig: Config = options.days === null
    ? options.config
    : { ...options.config, history: { ...options.config.history, lookbackDays: options.days } };
  const config: Config = billing === null ? baseConfig : { ...baseConfig, billing };

  const showProgress = io.context.stderr.isTTY === true && !options.json;
  const stateDir = io.stateDirOf(options);
  const reader = new PatchStore(stateDir, config.storage);
  const checkpoint = reader.syncCheckpoint(discovery.root, owner + "/" + repository, config.storage.cacheDays);
  let progressPrinted = false;
  const { synced: syncResult, binding, history, report } = await collectWorkspaceHistory(discovery.root, workflows, {
    enabledRules: options.rules ?? undefined,
    stateDir, usageCache: reader.billing.usage, billingUsage: options.billingUsage,
    reviewQuality: options.reviewQuality,
    owner,
    repo: repository,
    config,
    checkpoint,
    now: io.now(),
    ...(io.context.signal === undefined ? {} : { signal: io.context.signal }),
    ...(showProgress
      ? {
          onProgress: (progress: { runsProcessed: number; runsTotal: number; jobsFetched: number }) => {
            progressPrinted = true;
            io.writeErr("\r" + t("cli.sync.progress", {
              runs: progress.runsProcessed,
              total: progress.runsTotal,
              jobs: progress.jobsFetched,
            }));
          },
        }
      : {}),
  }, generatedAt);
  if (progressPrinted) io.writeErr("\r" + " ".repeat(72) + "\r");

  // Cancellation may save completed cache entries, but never a report snapshot.
  io.context.signal?.throwIfAborted();
  const store = io.openStore(stateDir, locale, options.config.storage);
  // Binding, history, and report are one logical snapshot: when an older sync
  // finishes last, none of the three replaces the newer state.
  const historyStored = store.saveHistorySnapshot(binding, history, report);
  if (!historyStored) io.writeErr(t("cli.sync.snapshotSkipped") + "\n");

  const lines: string[] = [];
  lines.push(t("cli.sync.root", { name: history.repositoryFullName, root: binding.workspaceRoot }));
  if (process.env.CI_DIET_GITHUB_METRICS === "1") {
    io.writeErr(JSON.stringify({ reusedRuns: syncResult.reusedRuns, requests: syncResult.requests }) + "\n");
  }
  const { attempts, definitions, commits } = syncResult.reused;
  if (attempts + definitions + commits > 0) lines.push(t("cli.sync.reused", { attempts, definitions, commits }));
  lines.push(
    t("cli.sync.window", {
      runs: history.runs.length,
      jobs: history.runs.reduce((total, run) => total + run.jobs.length, 0),
      from: history.requestedFrom,
      to: history.requestedTo,
    }),
  );
  lines.push(
    t("cli.sync.coverage", {
      history: report.coverage.history.status,
      definitions: report.coverage.workflowDefinitions.status,
      changedFiles: report.coverage.changedFiles.status,
    }),
  );
  if (report.findings.length === 0) {
    lines.push(t("cli.scan.noFindings"));
  } else {
    for (const finding of report.findings) {
      lines.push(t("cli.scan.finding", { rule: finding.ruleId, title: localizedFinding(finding, locale).title }));
    }
    lines.push(t("cli.scan.summary", { findings: report.findings.length }));
  }
  if (isIncomplete(report.coverage)) lines.push(t("cli.scan.incomplete"));
  if (syncResult.monthlyUsage) {
    const currency = displayCurrency(locale);
    lines.push(usageLine(syncResult.monthlyUsage, locale, currency));
    if (currency !== "USD" && syncResult.monthlyUsage.status === "available") lines.push(rateNote(currency, locale));
  }
  lines.push(t("cli.sync.note"));
  if (options.out !== null) lines.push(t("cli.sync.written", { path: resolve(io.context.cwd, options.out) }));

  if (options.command === "analyze") {
    lines.push("→ " + nextAction({ coverage: report.coverage, mode: "history", network: options.network, findings: report.findings.length }));
  }
  io.reportText(outputJson("report", report, options.contract), options, lines);

  if (options.requireComplete && isIncomplete(report.coverage)) {
    io.writeErr(t("cli.scan.incomplete") + "\n");
    return EXIT_INCOMPLETE;
  }
  return EXIT_OK;
}
