import { retries } from "../core/rules/cd010.ts";
import { catalog } from "../core/rules/catalog.ts";
import { continuityKey } from "../core/analysis/fingerprint.ts";
import { dashboard } from "../core/review/dashboard.ts";
import { observedQuality } from "../core/review/observed-quality.ts";
import { cacheCandidates, pipHints } from "../core/rules/cd009.ts";
import { discoverWorkflows } from "../core/scan/discover.ts";
import { parseWorkflow } from "../core/workflow/parse.ts";
import { parseGoal } from "../shared/goals.ts";
import { prioritize } from "../core/analysis/priorities.ts";
import { resolve } from "node:path";
import { ConfigFileError, loadConfigFile } from "../core/config/load.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { PatchStore, StoreCorruptionError, StoreQuotaError } from "../core/patch/store.ts";
import { currentFindingReports, findingLifecycle, findingReview, latestEvaluations, recordFindingReview, workflowSourceReader } from "../core/review/findings.ts";
import { reviewRuleQuality } from "../core/review/quality.ts";
import { REVIEW_VERDICTS } from "../core/review/store.ts";
import { actionOptions } from "./options.ts";
import { ID_PATTERN } from "../core/support/store-files.ts";
import { type CliContext, writeCommandError, workspacePaths } from "./context.ts";

const HELP = [
  "ci-diet next [--goal cost|latency|storage|quick-wins|reliability] [--limit 5] [--json]",
  "Usage: ci-diet review <list|history|quality|cache|dashboard|rules|record> [--cwd <path>] [--state-dir <path>] [--config <file>] [--json]",
  "       ci-diet review list [--show-hidden] [--goal cost|latency|storage|quick-wins|reliability]",
  "       ci-diet review record --report <id> --finding <id> --verdict <valid|false_positive|deferred>",
  "         --reason <text> [--suppress-days <1–365>]",
  "",
  "Run sync --network --quality to collect supplemental CD003 evidence. Quality review reads saved history offline.",
].join("\n") + "\n";

function printable(text: string): string {
  return [...text].map((char) => /[\p{Cc}\p{Cf}]/u.test(char) ? " " : char).join("");
}

export function reviewCommand(argv: readonly string[], context: CliContext): number {
  try {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { context.stdout.write(HELP); return 0; }
    const action = argv[0];
    if (action === "rules") {
      const opts = actionOptions(argv, ["--json","--cwd","--state-dir"], "review");
      context.stdout.write((opts.has("--json") ? JSON.stringify({version:1, catalog}) :
        catalog.map(r => [r.id,r.version,r.source,r.contract].join(" · ")).join("\n")) + "\n");
      return 0;
    }
    if (action !== "next" && action !== "dashboard" && action !== "cache" && action !== "list" && action !== "history" && action !== "quality" && action !== "record") throw new Error("INVALID_REVIEW_ACTION");
    const common = ["--cwd", "--state-dir", "--config", "--json"];
    const thresholds = ["--min-seconds","--min-percent"];
    const allowed = action === "cache" ? [...common,...thresholds] : action === "record" ? [...common,...thresholds, "--report", "--finding", "--verdict", "--reason", "--suppress-days"]
      : action === "next" ? [...common, "--limit", "--goal"] : action === "dashboard" ? [...common, "--reconciliation"] : action === "list" ? [...common, "--show-hidden", "--goal"] : common;
    const options = actionOptions(argv, allowed, "review");
    const policy = { seconds:Number(options.get("--min-seconds") ?? 1), relative:Number(options.get("--min-percent") ?? 5)/100 };
    if (thresholds.some(key=>options.has(key)) && (action === "record" && !options.get("--report")?.startsWith("cache_")
      || !Number.isFinite(policy.seconds) || policy.seconds < 1 || !(policy.relative >= 0 && policy.relative <= 1))) throw new Error("INVALID_CACHE_POLICY");
    const goal = parseGoal(options.get("--goal"));
    const { root, stateDir } = workspacePaths(context, options);
    const config = options.has("--config") ? loadConfigFile(resolve(root, options.get("--config")!)) : DEFAULT_CONFIG;
    const store = new PatchStore(stateDir, config.storage);
    const binding = store.reports.findReportBindingByRoot(root);
    if (binding === null) throw new Error("BINDING_NOT_FOUND: run scan or sync first");
    const now = context.clock.now();
    const records = store.reviews.list(binding.bindingId);
    const latest = latestEvaluations(records);
    const output = (value: unknown, lines: readonly string[]) => context.stdout.write(options.has("--json")
      ? JSON.stringify(value, null, 2) + "\n" : lines.join("\n") + "\n");

    if (goal === "reliability" && (action === "next" || action === "list")) {
      const history = store.readLatestHistory(binding.bindingId);
      if (!history) throw new Error("HISTORY_REQUIRED: ci-diet sync --network");
      const report = retries(history);
      const limit = Number(options.get("--limit") ?? 5);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("LIMIT_1_TO_100");
      const rows = report.rows.map(r => ({...r,verdict:latest.get(r.fingerprint)?.evaluation.verdict ?? "unreviewed"}));
      const tasks = rows.filter(r => r.verdict === "unreviewed" || r.verdict === "deferred").slice(0,limit)
        .map(r => ({stage:"review",id:r.findingId,file:r.workflowPath,command:"ci-diet review list --goal reliability"}));
      if (action === "next") output({goal,tasks},tasks.map(t => printable([t.id,t.file,t.command].join(" · "))));
      else output({...report,rows},[report.reportId + " · observed retry seconds " + report.observedRetrySeconds,
        ...rows.map(r => printable([r.findingId,r.job,r.retrySeconds+"s",r.recoveredRuns.length+" recoveries",r.verdict].join(" · ")))]);
      return 0;
    }
    if (action === "next") {
      const limit = Number(options.get("--limit") ?? 5);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("LIMIT_1_TO_100");
      const tasks = dashboard(store, binding, config.storage.workflowMaxBytes, undefined, goal, now, config.apply).tasks.slice(0, limit);
      output({ goal, tasks }, tasks.length ? tasks.map(t => printable([t.stage, t.id, t.file, "reason" in t && t.reason, "degraded" in t && t.degraded && "Recent slowdown", t.command].filter(Boolean).join(" · "))) : ["No pending actions."]);
      return 0;
    }
    if (action === "dashboard") {
      const report = dashboard(store, binding, config.storage.workflowMaxBytes, options.get("--reconciliation"), goal, now, config.apply);
      output(report, [Object.entries(report.counts).map(([k,v]) => k + " " + v).join(" · "),
        ...(report.billing ? ["Matched net usage USD " + report.billing.matchedNetUsd] : []),
        ...report.changes.map(row => printable([row.changeId, row.file, row.outcome, row.stage, row.readinessReason, row.degraded && "Recent slowdown", row.command].filter(Boolean).join(" · ")))]);
      return 0;
    }
    if (action === "cache") {
      const report = cacheCandidates(store, binding.bindingId,policy);
      const hints = discoverWorkflows(root, { maxBytes: config.storage.workflowMaxBytes }).workflows
        .flatMap(file => pipHints(parseWorkflow(file.path, file.text)));
      const rows = report.rows.map(row => ({ ...row, verdict: latest.get(row.fingerprint)?.evaluation.verdict ?? "unreviewed" }));
      output({ contract: "advisory-v1", policy, ...report, rows, hints }, [report.reportId + " · CD009 · " + rows.length + " measured jobs",
        ...rows.map(r => printable([r.findingId, r.job, r.reason, r.reductionSeconds === null ? "?" : r.reductionSeconds + "s", r.verdict].join(" · "))),
        ...hints.map(r => printable([r.workflowPath, r.job, r.manager, r.reason].join(" · ")))]);
      return 0;
    }
    if (action === "record") {
      const reportId = options.get("--report"), findingId = options.get("--finding"), reason = options.get("--reason");
      const verdict = REVIEW_VERDICTS.find((candidate) => candidate === options.get("--verdict"));
      if (reportId === undefined || !ID_PATTERN.test(reportId) || findingId === undefined || !ID_PATTERN.test(findingId)
        || reason === undefined || verdict === undefined) throw new Error("REVIEW_REPORT_FINDING_VERDICT_AND_REASON_REQUIRED");
      const days = options.get("--suppress-days");
      if (reportId.startsWith("cache_") || reportId.startsWith("retry_")) {
        const history = reportId.startsWith("retry_") ? store.readLatestHistory(binding.bindingId) : null;
        const report = history ? retries(history) : cacheCandidates(store, binding.bindingId,policy);
        const finding = report.rows.find(r => r.findingId === findingId && r.reviewable);
        if (report.reportId !== reportId || !finding || days !== undefined) throw new Error("ADVISORY_REVIEW_UNAVAILABLE");
        const record = store.reviews.record({ bindingId: binding.bindingId, reportId, provenance: finding.provenance,
          finding, verdict, reason, now, source: "human-cli" });
        output(record, ["Recorded " + verdict + " for " + findingId]);
        return 0;
      }
      if (days !== undefined && !/^[1-9][0-9]{0,2}$/.test(days)) throw new Error("INVALID_SUPPRESSION_DAYS");
      const report = reportId.startsWith("quality_") ? reviewRuleQuality(store, binding, config, latest)?.view
        : currentFindingReports(store, binding.bindingId).find((entry) => entry.reportId === reportId);
      const record = recordFindingReview(store, binding, report, { reportId, findingId, verdict, reason,
        now, source: "human-cli", maxWorkflowBytes: config.storage.workflowMaxBytes,
        ...(days === undefined ? {} : { suppressDays: Number(days) }) });
      output(record, ["Recorded " + verdict + " for " + findingId,
        ...(record.suppression === null ? [] : ["Hidden until " + record.suppression.expiresAt])]);
      return 0;
    }
    const readSource = workflowSourceReader(binding, config.storage.workflowMaxBytes);
    const quality = action === "quality" ? reviewRuleQuality(store, binding, config, latest) : null;
    const observed = action === "quality" ? observedQuality(store, binding.bindingId, latest) : [];
    const qualityLines = observed.map(r => r.rule + " · " + r.decided + " decisions · false positives (95% Wilson): " +
      (r.interval95 ? [r.interval95.lower, r.interval95.upper].map(x => (x * 100).toFixed(1) + "%").join(" – ") : "insufficient decisions"));
    if (action === "quality" && quality === null) {
      output({ observed, supplemental: "HISTORY_REQUIRED" }, [...qualityLines, "For supplemental rules run ci-diet sync --network --quality"]);
      return 0;
    }
    const reports = quality === null ? currentFindingReports(store, binding.bindingId) : [quality.view];
    const links = findingLifecycle(store, binding.bindingId, store.plansForBinding(binding.bindingId), store.changesForBinding(binding.bindingId));
    const linkText = (fingerprint: string) => {
      const link = links.get(fingerprint);
      return link === undefined ? "" : [...link.planIds.map((id) => " plan=" + id),
        ...link.changes.map((change) => " change=" + change.changeId + " (" + change.state +
          (change.measuredAt === null ? "" : ", measured " + change.measuredAt) + ")")].join("");
    };
    if (action === "history") {
      const lifecycle = Object.fromEntries(links);
      const lines = [...records].reverse().map(({ evaluation, ruleId, workflowPath }) =>
        evaluation.at + " " + evaluation.findingId + " " + ruleId + " " + printable(workflowPath) + " " + evaluation.verdict +
        " · " + printable(evaluation.reason) + linkText(evaluation.fingerprint));
      const reviewed = new Set(records.map((row) => row.evaluation.fingerprint));
      for (const fingerprint of links.keys()) if (!reviewed.has(fingerprint)) lines.push(fingerprint + linkText(fingerprint));
      output({ bindingId: binding.bindingId, records, lifecycle }, lines.length === 0 ? ["No finding reviews recorded."] : lines);
      return 0;
    }

    const prior = new Map(records.flatMap(row => row.continuity ? [[row.continuity,row.evaluation] as const] : []));
    const related = (finding: import("../core/contracts/schema.ts").Finding) => {
      const earlier = prior.get(continuityKey(finding) ?? "");
      return earlier && earlier.fingerprint !== finding.fingerprint ? earlier.findingId : null;
    };
    const rows = reports.map((report) => {
      const findings = prioritize(report, goal).map(({ finding, priority }) => ({ priority, relatedFindingId: related(finding), findingId: finding.findingId, fingerprint: finding.fingerprint, ruleId: finding.ruleId,
        workflowPath: finding.workflowPath, title: finding.title, ...findingReview(finding, latest, now, readSource), lifecycle: links.get(finding.fingerprint) ?? null }));
      const hidden = findings.filter((finding) => finding.suppression === "active").length;
      return { reportId: report.reportId, hidden, findings: action === "quality" || options.has("--show-hidden")
        ? findings : findings.filter((finding) => finding.suppression !== "active") };
    });
    const summaries = quality === null ? [] : quality.rules.flatMap((rule) => [
      rule.ruleId + " · " + rule.candidates + " candidates · " + rule.decided + " decided · false-positive rate " +
        (rule.falsePositiveRate === null ? "unavailable" : (100 * rule.falsePositiveRate).toFixed(1) + "%"),
      ...Object.entries({ ...rule.samples, ...rule.reasons }).map(([key, count]) => "  " + key + "=" + count),
      "  " + rule.outcomes.join(", "),
    ]);
    output({ bindingId: binding.bindingId, reports: rows, ...(quality === null ? {} : {
      observed, historyReportId: quality.historyReportId, gate: quality.gate, rules: quality.rules,
    }) }, rows.length === 0 ? ["No reports found. Run scan or sync first."] : [...qualityLines, ...summaries, ...rows.flatMap((report) => [
      report.reportId + " · " + report.findings.length + " shown · " + report.hidden + " hidden",
      ...report.findings.map((finding) => "  " + (finding.priority.score === null ? "[review: " + finding.priority.reason + "] "
        : "[priority " + finding.priority.score.toFixed(1) + "] ") + finding.findingId + " " + finding.ruleId + " " + printable(finding.workflowPath) +
        " · " + (finding.priority.seconds === null ? "unknown" : finding.priority.seconds + "s") +
        (finding.priority.modeledMicroUsd === null ? "" : " · modeled list USD " + finding.priority.modeledMicroUsd / 1e6) +
        (finding.priority.sharedRuns.length ? " · shared evidence (do not sum): " + finding.priority.sharedRuns.join(", ") : "") +
        (finding.relatedFindingId ? " · related " + finding.relatedFindingId : "") +
        " · runs " + (finding.priority.runs ?? "?") + " · " + finding.priority.evidenceLevel + "/" + finding.priority.level +
        " · " + finding.priority.risk + " · " + finding.priority.patchability +
        " · " + (finding.record?.evaluation.verdict ?? "unreviewed") +
        (finding.suppression === null ? "" : " (" + finding.suppression + ")") +
        (finding.record === null ? "" : " · " + printable(finding.record.evaluation.reason)) + linkText(finding.fingerprint)),
    ])]);
    return 0;
  } catch (error) {
    writeCommandError(context, error);
    return error instanceof StoreQuotaError ? 7 : error instanceof StoreCorruptionError || error instanceof ConfigFileError ? 2 : 1;
  }
}
