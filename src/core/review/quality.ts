import { digestOf } from "../../shared/cdj1.ts";
import type { AnalysisReport, Config, Finding, RepositoryBinding } from "../contracts/schema.ts";
import type { PatchStore } from "../patch/store.ts";
import { cd003, cd005 } from "../rules/index.ts";
import { discoverWorkflows } from "../scan/discover.ts";
import { parseWorkflow } from "../workflow/parse.ts";
import type { FindingReviewRecord } from "./store.ts";

export const RULE_QUALITY_GATE = { repositories: 5, decidedCandidates: 30, maxFalsePositiveRate: 0.1 } as const;

export function reviewRuleQuality(store: Pick<PatchStore, "readHistoryEvidence">, binding: RepositoryBinding, config: Config,
  latest: ReadonlyMap<string, FindingReviewRecord>) {
  const evidence = store.readHistoryEvidence(binding.bindingId);
  if (evidence === null || evidence.report.bindingId !== binding.bindingId) return null;
  const { report, history } = evidence;
  const workflows = discoverWorkflows(binding.workspaceRoot, { maxBytes: config.storage.workflowMaxBytes }).workflows
    .map((file) => parseWorkflow(file.path, file.text));
  const results = [cd003, cd005].map((rule) => {
    const samples: Record<string, number> = {};
    const reasons: Record<string, number> = {};
    const evaluation = rule.evaluate({
      mode: "history", identity: binding, coverage: report.coverage, workflows, history, config, generatedAt: report.generatedAt,
      quality(key, count = 1) {
        if (count <= 0) return;
        const bucket = /^[A-Z_\d]+$/.test(key) ? reasons : samples;
        bucket[key] = (bucket[key] ?? 0) + count;
      },
    });
    const findings = [...new Map(evaluation.findings.map((finding) => [finding.fingerprint, finding])).values()];
    const verdicts = { valid: 0, false_positive: 0, deferred: 0, unreviewed: 0 };
    for (const finding of findings) {
      const record = latest.get(finding.fingerprint);
      verdicts[record?.evaluation.verdict ?? "unreviewed"]++;
    }
    const decided = verdicts.valid + verdicts.false_positive;
    return {
      findings, ruleId: rule.id, samples, reasons, outcomes: evaluation.results.flatMap((result) => result.reasons),
      candidates: findings.length, verdicts, decided, falsePositiveRate: decided === 0 ? null : verdicts.false_positive / decided,
    };
  });
  const findings: Finding[] = results.flatMap((result) => result.findings);
  const reportId = "quality_" + digestOf({
    historyReportId: report.reportId, findings: findings.map((finding) => finding.fingerprint),
    gates: results.map(({ ruleId, samples, reasons, outcomes }) => ({ ruleId, samples, reasons, outcomes })),
  }).slice(7, 39);
  const view = { reportId, bindingId: binding.bindingId, generatedAt: report.generatedAt, provenance: report.provenance,
    coverage: report.coverage, metrics: report.metrics, findings } satisfies Pick<AnalysisReport,
    "reportId" | "bindingId" | "generatedAt" | "provenance" | "coverage" | "metrics" | "findings">;
  return { view, historyReportId: report.reportId, gate: RULE_QUALITY_GATE,
    rules: results.map(({ findings: _findings, ...result }) => result) };
}
