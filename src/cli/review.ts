import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigFileError, loadConfigFile } from "../core/config/load.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { PatchStore, StoreCorruptionError, StoreQuotaError } from "../core/patch/store.ts";
import { currentFindingReports, findingLifecycle, findingReview, latestEvaluations, recordFindingReview, workflowSourceReader } from "../core/review/findings.ts";
import { reviewRuleQuality } from "../core/review/quality.ts";
import { REVIEW_VERDICTS } from "../core/review/store.ts";
import { defaultStateDir } from "../core/state/paths.ts";
import { ID_PATTERN } from "../core/support/store-files.ts";
import type { CliContext } from "./index.ts";

const HELP = [
  "Usage: ci-diet review <list|history|quality|record> [--cwd <path>] [--state-dir <path>] [--config <file>] [--json]",
  "       ci-diet review list [--show-hidden]",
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
    if (action !== "list" && action !== "history" && action !== "quality" && action !== "record") throw new Error("INVALID_REVIEW_ACTION");
    const options = new Map<string, string>();
    const common = ["--cwd", "--state-dir", "--config", "--json"];
    const allowed = action === "record" ? [...common, "--report", "--finding", "--verdict", "--reason", "--suppress-days"]
      : action === "list" ? [...common, "--show-hidden"] : common;
    for (let index = 1; index < argv.length; index++) {
      const flag = argv[index]!;
      if (!allowed.includes(flag) || options.has(flag)) throw new Error("INVALID_REVIEW_OPTION:" + flag);
      if (flag === "--json" || flag === "--show-hidden") { options.set(flag, "true"); continue; }
      const value = argv[++index];
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error("REVIEW_OPTION_VALUE_REQUIRED:" + flag);
      options.set(flag, value);
    }
    const root = realpathSync.native(resolve(context.cwd, options.get("--cwd") ?? "."));
    const stateDir = options.has("--state-dir") ? resolve(root, options.get("--state-dir")!) : defaultStateDir(context.env);
    const config = options.has("--config") ? loadConfigFile(resolve(root, options.get("--config")!)) : DEFAULT_CONFIG;
    const store = new PatchStore(stateDir, config.storage);
    const binding = store.reports.findReportBindingByRoot(root);
    if (binding === null) throw new Error("BINDING_NOT_FOUND: run scan or sync first");
    const now = context.clock.now();
    const records = store.reviews.list(binding.bindingId);
    const latest = latestEvaluations(records);
    const output = (value: unknown, lines: readonly string[]) => context.stdout.write(options.has("--json")
      ? JSON.stringify(value, null, 2) + "\n" : lines.join("\n") + "\n");

    if (action === "record") {
      const reportId = options.get("--report"), findingId = options.get("--finding"), reason = options.get("--reason");
      const verdict = REVIEW_VERDICTS.find((candidate) => candidate === options.get("--verdict"));
      if (reportId === undefined || !ID_PATTERN.test(reportId) || findingId === undefined || !ID_PATTERN.test(findingId)
        || reason === undefined || verdict === undefined) throw new Error("REVIEW_REPORT_FINDING_VERDICT_AND_REASON_REQUIRED");
      const days = options.get("--suppress-days");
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
    if (action === "quality" && quality === null) throw new Error("HISTORY_REQUIRED: run sync --network --quality first");
    const reports = quality === null ? currentFindingReports(store, binding.bindingId) : [quality.view];
    const links = findingLifecycle(store, binding.bindingId, store.listPlans(), store.listChanges());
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

    const rows = reports.map((report) => {
      const findings = report.findings.map((finding) => ({ findingId: finding.findingId, fingerprint: finding.fingerprint, ruleId: finding.ruleId,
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
      historyReportId: quality.historyReportId, gate: quality.gate, rules: quality.rules,
    }) }, rows.length === 0 ? ["No reports found. Run scan or sync first."] : [...summaries, ...rows.flatMap((report) => [
      report.reportId + " · " + report.findings.length + " shown · " + report.hidden + " hidden",
      ...report.findings.map((finding) => "  " + finding.findingId + " " + finding.ruleId + " " + printable(finding.workflowPath) +
        " · " + (finding.record?.evaluation.verdict ?? "unreviewed") +
        (finding.suppression === null ? "" : " (" + finding.suppression + ")") +
        (finding.record === null ? "" : " · " + printable(finding.record.evaluation.reason)) + linkText(finding.fingerprint)),
    ])]);
    return 0;
  } catch (error) {
    context.stderr.write("error: " + (error instanceof Error ? error.message : String(error)) + "\n");
    return error instanceof StoreQuotaError ? 7 : error instanceof StoreCorruptionError || error instanceof ConfigFileError ? 2 : 1;
  }
}
