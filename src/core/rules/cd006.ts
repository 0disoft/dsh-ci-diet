import { unresolvedMatrix } from "../workflow/jobkey.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { composeCoverage } from "../analysis/coverage.ts";
import { unknownSeconds } from "../savings/metrics.ts";
import { RULE_METADATA } from "./registry.ts";
import { npmCacheDependencies } from "./npm-cache.ts";
import { downloadCacheTargets } from "./cache-targets.ts";
import { buildFinding, ruleResult } from "./types.ts";
import type { DetectionRule } from "./types.ts";

/** Cache downloads, never node_modules or the outcome of tests/install scripts. */
export const cd006: DetectionRule = {
  id: "CD006", version: RULE_METADATA.CD006.version,
  evaluate(context) {
    const composition = composeCoverage(context.coverage, "CD006");
    const candidates = context.workflows.flatMap((workflow) => {
      const source = context.cacheSource?.(workflow.path);
      const workspace = source?.files ?? context.workspaceRoot;
      if (workspace === undefined) return [];
      return downloadCacheTargets(workflow, workspace, source?.text).map((target) => ({
        workflow, ...target, unresolved: unresolvedMatrix(target.job), dependencies: npmCacheDependencies(workspace, target),
      }));
    });
    const dependencies = candidates.map((target) => target.dependencies);
    const inputHash = digestOf({ workflows: context.workflows.map((w) => w.sha256), dependencies });
    const findings = composition.level === "skip" ? [] : candidates.flatMap(({ workflow, job, step, manager, lockfile, unresolved }, index) => dependencies[index] === null ? [] : [buildFinding({
        ruleId: "CD006", ruleVersion: RULE_METADATA.CD006.version, workflowPath: workflow.path, workflowHash: workflow.sha256,
        title: "Cache " + manager + " downloads in job \"" + job.key + "\"",
        renderedText: (manager === "bun" ? "Add an explicit Bun dependency cache; restoring and saving it add overhead. Cache " : "Enable setup-node's ") + manager + " download cache keyed by " + lockfile + ". Installation and every test still run. No time or money saving has been measured.",
        message: { titleKey: "finding.CD006.title", textKey: manager === "bun" ? "finding.CD006.bunText" : "finding.CD006.text", params: { job: job.key, manager, lockfile, install: manager === "npm" ? "npm ci" : manager + " install --frozen-lockfile" } },
        evidenceLevel: "static", patchability: unresolved ? "blocked" : composition.writeAllowed ? "eligible" : "review-only",
        target: { ruleId: "CD006", jobKey: job.key, stepIndex: step.index, range: step.usesRange ?? step.range ?? job.keyRange, manager, lockfile },
        evidenceRefs: ["workflow:" + workflow.path + "#jobs." + job.key + ".steps[" + step.index + "]", ...dependencies[index]!.map((d) => "file:" + d.ref + "@" + d.sha256)],
        assumptions: ["The selected package.json and lockfile are Git-tracked and checked out before runtime setup.", "Cache contents are dependency downloads, never credentials or test results."],
        blockers: unresolved ? ["UNRESOLVED_MATRIX"] : [], standaloneRunnerSeconds: unknownSeconds("cache benefit needs comparable cold and warm runs", "CACHE_BENEFIT_UNMEASURED"),
        identity: { workflowPath: workflow.path, jobKey: job.key, stepIndex: step.index, dependencies: dependencies[index] },
      })]);
    return { findings, removals: [], results: [ruleResult({ ruleId: "CD006", ruleVersion: RULE_METADATA.CD006.version, inputHash,
      outcome: composition.level === "skip" ? "skipped" : findings.length > 0 ? "candidate" : "no_finding",
      findings, reasons: composition.reasons })] };
  },
};
