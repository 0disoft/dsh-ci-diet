import { catalog } from "../rules/catalog.ts";
import { retries } from "../rules/cd010.ts";
import type { Config, Finding } from "../contracts/schema.ts";
import type { HistoryEvidence } from "../report/store.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";
import { qualitySummary, emptyVerdicts, isDecision, QUALITY_RULES, RULE_QUALITY_GATE } from "./quality-policy.ts";
import type { FindingReviewRecord, ReviewVerdict } from "./store.ts";

export interface QualityCandidate {
  repositoryId: string;
  repository: string;
  ruleId: string;
  ruleVersion: string;
  fingerprint: string;
  verdict: ReviewVerdict | "unreviewed";
}

/** Reproduce experimental findings from pinned evidence without consulting a newer worktree. */
export function qualityCandidates(snapshot: HistoryEvidence, config: Config,
  latest: ReadonlyMap<string, FindingReviewRecord>): QualityCandidate[] {
  const { history, report, binding } = snapshot;
  const refs = new Set(report.normalizedInputs.sourceRefs);
  const pinned = new Map<string, WorkflowDefinition>();
  for (const { definition } of history.runs) {
    if (!definition) continue;
    for (const workflow of [definition, ...(definition.calledWorkflows ?? [])]) {
      if (refs.has("workflow:" + workflow.path + "@" + workflow.sha256)) pinned.set(workflow.path, workflow);
    }
  }
  const findings: Finding[] = QUALITY_RULES.flatMap(rule => {
    if (report.ruleResults.some(row => row.ruleId === rule.id)) return report.findings.filter(row => row.ruleId === rule.id);
    return rule.evaluate({ mode: "history", identity: binding, coverage: report.coverage, history, config,
      generatedAt: report.generatedAt, workflows: [...pinned.values()] }).findings;
  });
  const observed = report.findings.filter(item => !QUALITY_RULES.some(r => r.id === item.ruleId));
  return [...findings,...observed,...retries(history).rows].map(finding => {
    // Fingerprints cover rule version, source content and rule-specific identity.
    const record = latest.get(finding.fingerprint);
    return { repositoryId: history.repositoryId, repository: history.repositoryFullName,
      ruleId: finding.ruleId, ruleVersion: finding.ruleVersion, fingerprint: finding.fingerprint,
      verdict: record?.ruleId === finding.ruleId && record.workflowHash === finding.workflowHash
        ? record.evaluation.verdict : "unreviewed" };
  });
}

export function portfolioQuality(candidates: readonly QualityCandidate[], unavailable: number, duplicateCheckouts: number) {
  const gate = RULE_QUALITY_GATE;
  const selected = [...QUALITY_RULES, ...catalog.filter(entry =>
    !QUALITY_RULES.some(r => r.id === entry.id) && candidates.some(row => row.ruleId === entry.id))];
  const rules = selected.map(rule => {
    const verdicts = emptyVerdicts();
    const seen = new Set<string>();
    const repositories = new Map<string, { repository: string; decided: number; candidates: number; falsePositives: number }>();
    let duplicates = 0, differentVersion = 0;
    for (const row of candidates) {
      if (row.ruleId !== rule.id) continue;
      if (row.ruleVersion !== rule.version) { differentVersion++; continue; }
      const key = JSON.stringify([row.repositoryId, row.fingerprint]);
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
      const repo = repositories.get(row.repositoryId) ?? { repository: row.repository, decided: 0, candidates: 0, falsePositives: 0 };
      repo.candidates++;
      verdicts[row.verdict]++;
      if (isDecision(row.verdict)) repo.decided++;
      if (row.verdict === "false_positive") repo.falsePositives++;
      repositories.set(row.repositoryId, repo);
    }
    const { decided, falsePositiveRate, interval95, undecidedShare } = qualitySummary(verdicts);
    const distribution = [...repositories.values()].sort((a, b) => b.decided - a.decided || a.repository.localeCompare(b.repository));
    const decidedRepositories = distribution.filter(row => row.decided > 0).length;
    const largestShare = decided ? distribution[0]!.decided / decided : null;
    const blockers = [
      ...(unavailable ? ["INCOMPLETE_QUALITY_EVIDENCE"] : []),
      ...(decidedRepositories < gate.repositories ? ["INSUFFICIENT_REPOSITORIES"] : []),
      ...(decided < gate.decidedCandidates ? ["INSUFFICIENT_DECISIONS"] : []),
      ...(falsePositiveRate !== null && falsePositiveRate > gate.maxFalsePositiveRate ? ["FALSE_POSITIVE_RATE_TOO_HIGH"] : []),
    ];
    return { ruleId: rule.id, ruleVersion: rule.version, candidates: seen.size, verdicts, decided, duplicates, differentVersion,
      decidedRepositories, distribution, largestShare, falsePositiveRate, interval95, undecidedShare, blockers,
      recommendation: !QUALITY_RULES.some(r => r.id === rule.id) ? "observe" : blockers.length ? "hold" : "consider-enabling" };
  });
  return { gate, unavailable, duplicateCheckouts, rules };
}
