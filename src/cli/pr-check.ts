import { appendFileSync } from "node:fs";
import { comparePrWorkflows } from "../core/analysis/pr-check.ts";
import { prCheckAnnotations, prCheckSummary } from "../core/report/pr-check.ts";
import { EXIT_OK, EXIT_INCOMPLETE, EXIT_INVARIANT } from "./exit.ts";
import { outputJson } from "./output.ts";
import type { Options } from "./options.ts";
import { UsageError } from "./options.ts";
import { type CliRuntime } from "./context.ts";

export function prCheckCommand(io: CliRuntime, options: Options): number {
  if (options.base === null) throw new UsageError("PR_CHECK_BASE_REQUIRED");
  if (options.network || options.format === "html" || (options.json && options.format === "github")
    || (options.format === "github" && options.contract !== null && options.prCheckJsonOut === null)
    || (options.prCheckJsonOut !== null && (options.format !== "github" || options.prCheckJsonOut === options.out))) {
    throw new UsageError("INCOMPATIBLE_PR_CHECK_OPTIONS");
  }
  const report = comparePrWorkflows({ workspaceRoot: options.cwd, base: options.base, head: options.head ?? "HEAD",
    generatedAt: io.now().toISOString(), enabledRules: options.rules ?? undefined,
    maxWorkflowBytes: options.config.storage.workflowMaxBytes });
  if (options.format === "github") {
    if (options.prCheckJsonOut !== null) io.writeAtomically(options.prCheckJsonOut, outputJson("pr-check", report, options.contract));
    io.writeOut(prCheckAnnotations(report));
    const summary = prCheckSummary(report, true);
    const summaryPath = io.context.env.GITHUB_STEP_SUMMARY;
    if (summaryPath !== undefined && summaryPath !== "") appendFileSync(summaryPath, summary);
    if (options.out !== null) io.writeAtomically(options.out, summary);
  } else {
    const rendered = options.json || options.format === "json" ? outputJson("pr-check", report, options.contract) : prCheckSummary(report);
    if (options.out === null) io.writeOut(rendered);
    else io.writeAtomically(options.out, rendered);
  }
  if (report.base.commit === null || report.head.commit === null || (options.requireComplete && !report.complete)) return EXIT_INCOMPLETE;
  return options.failOnNew && report.introduced.length > 0 ? EXIT_INVARIANT : EXIT_OK;
}
