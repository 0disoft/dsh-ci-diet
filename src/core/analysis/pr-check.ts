import { gitWorktreeRoot, readGit } from "../../adapters/git/local.ts";
import { GitWorkflowBlobs, gitCommit, readPrSettings, readGitWorkflows } from "../../adapters/git/workflows.ts";
import { digestOf } from "../../shared/cdj1.ts";
import type { Finding } from "../contracts/schema.ts";
import type { RuleId } from "../model/domain.ts";
import { cacheDependencyPaths } from "../rules/npm-cache.ts";
import { ruleFindingTarget } from "../rules/types.ts";
import { createLocalBinding } from "../scan/binding.ts";
import { scanDiscoveredWorkflows, type StaticScanResult } from "../scan/scan.ts";
import { baselineEntry, prSettings, ruleVersionOf, type Debt } from "../config/pr-policy.ts";
import { ENGINE_VERSION } from "../version.ts";
import type { ByteRange } from "../workflow/model.ts";

import { PR_CHECK_RULES } from "../rules/registry.ts";
export { PR_CHECK_RULES };

type Side = "base" | "head";
type StaticRule = typeof PR_CHECK_RULES[number];
type EvidenceGap = { workflowPath: string | null; resource: string; reason: string; rule: StaticRule | null; hint?: string };
type Gap = EvidenceGap & { side: Side };

function lineOf(offset: number, newlines: readonly number[]): number {
  let left = 0, right = newlines.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (newlines[middle]! < offset) left = middle + 1;
    else right = middle;
  }
  return left + 1;
}

/** A diff key independent of source hashes, line offsets and setup step order. */
function candidateTarget(finding: Finding): { key: string; range: ByteRange } | null {
  const target = ruleFindingTarget(finding);
  if (target === null || target.ruleId === "CD001" || target.ruleId === "CD005") return null;
  const identity = [target.ruleId, finding.workflowPath, target.jobKey];
  const settings = target.ruleId === "CD004" ? [target.matrix]
    : target.ruleId === "CD006" ? [target.manager, target.lockfile] : [target.stepId, target.settings];
  return { key: digestOf([...identity, ...settings]), range: target.range };
}

function collectCandidates(scan: StaticScanResult, gaps: EvidenceGap[]) {
  const files = new Map(scan.files.map(({ path, text }) => [path, text]));
  const newlinesByPath = new Map<string, number[]>();
  return scan.report.findings.flatMap((finding) => {
    const path = finding.workflowPath;
    if (path === null) return [];
    const target = candidateTarget(finding);
    if (target === null) {
      gaps.push({ workflowPath: path, resource: path, reason: "FINDING_TARGET_UNVERIFIED", rule: finding.ruleId as StaticRule });
      return [];
    }
    let newlines = newlinesByPath.get(path);
    if (newlines === undefined) {
      newlines = [];
      const bytes = Buffer.from(files.get(path)!);
      for (let offset = bytes.indexOf(10); offset !== -1; offset = bytes.indexOf(10, offset + 1)) newlines.push(offset);
      newlinesByPath.set(path, newlines);
    }
    return [{ key: target.key, finding, path, line: lineOf(target.range.startByte, newlines) }];
  });
}

function affects(gap: Gap, path: string, ruleId: string): boolean {
  return (gap.workflowPath === null || gap.workflowPath === path)
    && (gap.rule === null || gap.rule === ruleId);
}

/** Compare locally available commit trees with the same static rules and no writes. */
export function comparePrWorkflows(options: {
  readonly workspaceRoot: string; readonly base: string; readonly head: string; readonly generatedAt: string;
  readonly enabledRules?: readonly RuleId[]; readonly maxWorkflowBytes?: number;
}) {
  const root = gitWorktreeRoot(options.workspaceRoot);
  const supported = new Set<RuleId>(PR_CHECK_RULES);
  const requested = options.enabledRules ?? PR_CHECK_RULES;
  if (requested.length === 0 || requested.some((rule) => !supported.has(rule))) throw new Error("PR_CHECK_REQUIRES_STATIC_RULES");
  const binding = createLocalBinding(root, options.generatedAt);
  const gaps: Gap[] = [];
  const blobs = new GitWorkflowBlobs(root);
  const baseCommit = gitCommit(root, options.base);
  const headCommit = options.head === options.base ? baseCommit : gitCommit(root, options.head);
  const settings = prSettings(baseCommit ? readPrSettings(root, baseCommit, blobs) : {}, options.generatedAt.slice(0, 10));
  const rules = [...new Set([...requested, ...settings.levels.keys()])].filter(id =>
    ![...settings.levels].some(([rule, level]) => rule === id && level === "off"));
  let shallow = false;
  if (baseCommit === null || headCommit === null) {
    try { shallow = readGit(root, ["rev-parse", "--is-shallow-repository"]).toString("utf8").trim() === "true"; }
    catch { /* A missing ref is still an evidence gap. */ }
  }

  function analyseCommit(commit: string) {
    const evidence: EvidenceGap[] = [];
    if (!rules.length) return { candidates: [], evidence };
    const sources = readGitWorkflows(root, commit, options.maxWorkflowBytes, blobs);
    const result = scanDiscoveredWorkflows(sources.discovery, binding, {
      generatedAt: options.generatedAt, enabledRules: rules,
      prepareCacheSource: rules.includes("CD006") ? (workflows) => sources.cacheSources(cacheDependencyPaths(workflows)) : undefined,
    });
    for (const { path, reason } of result.skipped) {
      const workflowPath = path === ".github/workflows" ? null : path;
      evidence.push({ workflowPath, resource: path, reason, rule: null });
    }
    for (const gap of sources.dependencyGaps) evidence.push({ ...gap, rule: "CD006" });
    return { candidates: collectCandidates(result, evidence), evidence };
  }

  const analysed = new Map<string, ReturnType<typeof analyseCommit>>();
  function inspect(side: Side, ref: string, commit: string | null) {
    if (commit === null) {
      const hint = "Fetch the " + side + " commit or ref shown in this gap before running ci-diet pr-check."
        + (shallow ? " For GitHub Actions, use actions/checkout with fetch-depth: 0 or explicitly fetch that commit." : "");
      gaps.push({ side, workflowPath: null, resource: ref, reason: "GIT_REF_UNAVAILABLE", rule: null, hint });
      return { ref, commit, candidates: [] };
    }
    const result = analysed.get(commit) ?? analyseCommit(commit);
    analysed.set(commit, result);
    for (const gap of result.evidence) gaps.push({ side, ...gap });
    return { ref, commit, candidates: result.candidates };
  }

  const { candidates: previous, ...base } = inspect("base", options.base, baseCommit);
  const { candidates: current, ...head } = inspect("head", options.head, headCommit);
  const baseCounts = new Map<string, number>();
  const inventory = new Map<string, Debt>();
  for (const { key, finding, path } of previous) {
    baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
    inventory.set(key, baselineEntry(key, finding.ruleId, path));
  }
  const stale: Debt[] = [];
  for (const entry of settings.baseline.values()) {
    if (!rules.includes(entry.ruleId)) continue;
    if (entry.ruleVersion !== ruleVersionOf(entry.ruleId)) { stale.push(entry); continue; }
    inventory.set(entry.key, { ...entry, count: 0 });
  }

  const introduced: PrCheckCandidate[] = [], unverified: PrCheckCandidate[] = [], exempted: PrCheckCandidate[] = [];
  const maintained: PrCheckCandidate[] = [];
  for (const { key, finding, path, line } of current) {
    const entry = inventory.get(key) ?? baselineEntry(key, finding.ruleId, path);
    if (entry.file !== path || entry.ruleId !== finding.ruleId) throw new Error("BASELINE_TARGET_MISMATCH");
    inventory.set(key, entry);
    const index = ++entry.count;
    const baseCount = baseCounts.get(key) ?? 0;
    const approved = settings.baseline.get(key);
    const accepted = !settings.approved ? baseCount : approved?.ruleVersion === finding.ruleVersion ? approved.count : 0;
    const state: PrCheckCandidate["state"] = index <= Math.min(accepted, baseCount) ? "maintained" : index <= entry.peak ? "recurrent" : "new";
    const candidate = { key, findingId: finding.findingId, ruleId: finding.ruleId, file: path, line, title: finding.title,
      state, ...settings.decision(finding.ruleId, path) };
    if (gaps.some(gap => affects(gap, path, finding.ruleId))) unverified.push(candidate);
    else if (state === "maintained") maintained.push(candidate);
    else if (candidate.exception) exempted.push(candidate);
    else introduced.push(candidate);
  }
  const resolved: Debt[] = [];
  for (const entry of inventory.values()) {
    const prior = Math.max(baseCounts.get(entry.key) ?? 0, settings.baseline.get(entry.key)?.ruleVersion === entry.ruleVersion
      ? settings.baseline.get(entry.key)!.count : 0);
    entry.peak = Math.max(entry.peak, prior, entry.count);
    if (prior > entry.count && !gaps.some(gap => affects(gap, entry.file, entry.ruleId))) {
      resolved.push({ ...entry, count: prior - entry.count });
    }
  }
  const unchangedCount = maintained.length;
  const distinctGaps = [...new Map(gaps.map((gap) => [JSON.stringify(gap), gap])).values()];
  return {
    schemaVersion: 1, engineVersion: ENGINE_VERSION, generatedAt: options.generatedAt,
    repository: binding.binding.repositoryFullName, base, head, rules: [...new Set(rules)],
    policy: { sourceCommit: baseCommit, rules: Object.fromEntries(settings.levels), expired: settings.expired },
    tracking: { approved: settings.approved, maintained, resolved, stale, exempted,
      recurrentCount: introduced.filter(item => item.state === "recurrent").length },
    baseline: distinctGaps.length ? null : { version: 1, commit: headCommit, entries: [
      ...[...settings.baseline.values()].filter(row => !rules.includes(row.ruleId)),
      ...inventory.values(),
    ].sort((a, b) => a.key.localeCompare(b.key)) },
    complete: distinctGaps.length === 0, unchangedCount, introduced, unverified, gaps: distinctGaps,
  };
}

interface PrCheckCandidate extends ReturnType<ReturnType<typeof prSettings>["decision"]> {
  readonly state: "maintained" | "recurrent" | "new";
  readonly key: string;
  readonly findingId: string;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly title: string;
}

export type PrCheckReport = ReturnType<typeof comparePrWorkflows>;
