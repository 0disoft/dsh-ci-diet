import { unresolvedMatrix } from "../workflow/jobkey.ts";
import { digestOf } from "../../shared/cdj1.ts";
import type { Finding } from "../contracts/schema.ts";
import { composeCoverage } from "../analysis/coverage.ts";
import { notApplicableSeconds } from "../savings/metrics.ts";
import { isAnalyzable } from "../workflow/index.ts";
import { RULE_METADATA } from "./registry.ts";
import { buildFinding, ruleResult } from "./types.ts";
import type { DetectionRule, RuleContext, RuleEvaluation } from "./types.ts";
import { PROPOSED_RETENTION_DAYS } from "../policy/constants.ts";

export { PROPOSED_RETENTION_DAYS } from "../policy/constants.ts";

const RULE_ID = "CD008";

const UPLOAD_ARTIFACT = /^actions\/upload-artifact@/i;

type RetentionState =
  | { readonly kind: "absent" }
  | { readonly kind: "literal"; readonly days: number }
  | { readonly kind: "expression" }
  | { readonly kind: "other" };

function retentionState(entries: readonly { key: string; kind: string; literal: string | null }[]): RetentionState {
  const entry = entries.find((candidate) => candidate.key === "retention-days");
  if (!entry) return { kind: "absent" };
  if (entry.kind === "expression") return { kind: "expression" };
  if (entry.kind === "literal" && entry.literal !== null && /^[0-9]+$/.test(entry.literal)) {
    return { kind: "literal", days: Number.parseInt(entry.literal, 10) };
  }
  return { kind: "other" };
}

function evaluateCd008(context: RuleContext): RuleEvaluation {
  const composition = composeCoverage(context.coverage, RULE_ID);
  const inputHash = digestOf({
    ruleId: RULE_ID,
    workflows: context.workflows
      .filter(isAnalyzable)
      .map((workflow) => ({ path: workflow.path, sha256: workflow.sha256 }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  });

  if (composition.level === "skip") {
    return {
      results: [ruleResult({ ruleId: RULE_ID, ruleVersion: RULE_METADATA.CD008.version, inputHash, outcome: "skipped", reasons: composition.reasons })],
      findings: [],
      removals: [],
    };
  }

  const maximumAllowedDays = context.history?.retention?.maximumAllowedDays ?? null;
  const findings: Finding[] = [];
  for (const workflow of context.workflows) {
    if (!isAnalyzable(workflow)) continue;
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        if (step.uses === null || !UPLOAD_ARTIFACT.test(step.uses)) continue;
        const state = retentionState(step.withEntries);
        // 0 means the repository default, never zero-day retention, so it is
        // never already compliant (rules.md:190).
        if (state.kind === "literal" && state.days >= 1 && state.days <= PROPOSED_RETENTION_DAYS) continue;
        if (state.kind === "other") continue;

        const retentionKind =
          state.kind === "literal" && state.days > 0
            ? "literal"
            : state.kind === "expression"
              ? "expression"
              : "default";
        const current =
          state.kind === "literal"
            ? state.days === 0
              ? "the repository default (retention-days: 0)"
              : state.days + " days"
            : state.kind === "expression"
              ? "an expression"
              : "the repository default (no retention-days input)";

        const blockers = ["ARTIFACT_PURPOSE_UNATTESTED"];
        if (maximumAllowedDays === null) blockers.push("EFFECTIVE_RETENTION_MAX_UNKNOWN");
        else if (maximumAllowedDays < PROPOSED_RETENTION_DAYS) blockers.push("RETENTION_MAX_BELOW_PROPOSAL");
        if (state.kind === "expression") blockers.push("EXPRESSION_RETENTION_REPORT_ONLY");
        const unresolved = unresolvedMatrix(job);
        if (unresolved) blockers.push("UNRESOLVED_MATRIX");
        const patchable = !unresolved && state.kind !== "expression" && (maximumAllowedDays === null || maximumAllowedDays >= PROPOSED_RETENTION_DAYS);

        findings.push(
          buildFinding({
            ruleId: RULE_ID,
            ruleVersion: RULE_METADATA.CD008.version,
            workflowPath: workflow.path,
            workflowHash: workflow.sha256,
            title: "Upload step in job \"" + job.key + "\" keeps artifacts for " + current,
            renderedText:
              "Step \"" +
              (step.name ?? "step " + (step.index + 1)) +
              "\" in job \"" +
              job.key +
              "\" uploads an artifact and keeps it for " +
              current +
              ". A 7-day retention is a proposal, not a default; it applies only below the confirmed repository maximum and above the consumer minimum. Current artifacts are never deleted.",
            message: {
              titleKey: "finding.CD008.title." + retentionKind,
              textKey: "finding.CD008.text." + retentionKind,
              params: {
                job: job.key,
                step: step.name ?? "step " + (step.index + 1),
                ...(state.kind === "literal" && state.days > 0 ? { days: state.days } : {}),
              },
            },
            evidenceLevel: "static",
            patchability: patchable ? "review-only" : "blocked",
            target: {
              ruleId: RULE_ID, jobKey: job.key, stepIndex: step.index, range: step.usesRange ?? step.range ?? job.keyRange,
              stepId: step.otherEntries.find((entry) => entry.key === "id")?.literal ?? null,
              settings: step.withEntries.filter(({ key }) => ["name", "path", "retention-days"].includes(key))
                .map(({ key, kind, literal }) => [key, kind, literal] as const).sort(([left], [right]) => left.localeCompare(right)),
            },
            evidenceRefs: [
              "workflow:" + workflow.path,
              "workflow:" + workflow.path + "#jobs." + job.key + ".steps[" + step.index + "]",
            ],
            assumptions: [
              "Retention 0 means the repository default, not zero days.",
              "Only future uploads change; existing artifacts are untouched.",
              "The action version is never changed.",
            ],
            blockers,
            standaloneRunnerSeconds: notApplicableSeconds("retention affects storage, not runner time"),
            identity: {
              workflowPath: workflow.path,
              jobKey: job.key,
              stepIndex: step.index,
              action: step.uses,
              retention: state.kind === "literal" ? state.days : state.kind,
            },
          }),
        );
      }
    }
  }

  const reasons = findings.length > 0 ? ["STATIC_RETENTION_CANDIDATE"] : ["NO_RETENTION_CANDIDATE"];
  return {
    results: [
      ruleResult({
        ruleId: RULE_ID,
        ruleVersion: RULE_METADATA.CD008.version,
        inputHash,
        outcome: findings.length > 0 ? "candidate" : "no_finding",
        reasons: [...composition.reasons, ...reasons],
        findings,
      }),
    ],
    findings,
    removals: [],
  };
}

export const cd008: DetectionRule = { id: RULE_ID, version: RULE_METADATA.CD008.version, evaluate: evaluateCd008 };
