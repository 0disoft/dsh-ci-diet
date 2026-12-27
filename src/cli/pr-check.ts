import { appendFileSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { comparePrWorkflows } from "../core/analysis/pr-check.ts";
import { prCheckAnnotations, prCheckSummary } from "../core/report/pr-check.ts";
import { EXIT_OK, EXIT_INCOMPLETE, EXIT_INVARIANT } from "./exit.ts";
import { outputJson } from "./output.ts";
import type { Options } from "./options.ts";
import { UsageError } from "./options.ts";
import { type CliRuntime, writeNewOutput } from "./context.ts";

function outputPath(path: string): string {
  // Output directories may not exist yet. Resolve the nearest existing ancestor.
  const suffix: string[] = [];
  const followed = new Set<string>();
  let current = path;
  for (;;) {
    try { return resolve(realpathSync.native(current), ...suffix.reverse()); }
    catch (error) {
      const parent = dirname(current);
      // realpath cannot resolve a link until the proposed output exists.
      if (error instanceof Error && "code" in error && error.code === "ENOENT"
        && lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const directory = realpathSync.native(parent);
        const link = resolve(directory, basename(current));
        if (followed.has(link)) throw error;
        followed.add(link);
        current = resolve(directory, readlinkSync(link));
        continue;
      }
      if (parent === current) return path;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

export function prCheckCommand(io: CliRuntime, options: Options): number {
  if (options.base === null) throw new UsageError("PR_CHECK_BASE_REQUIRED");
  const summaryFile = options.format === "github" ? io.context.env.GITHUB_STEP_SUMMARY : undefined;
  const summaryPath = summaryFile ? resolve(io.context.cwd, summaryFile) : null;
  const summaryTarget = summaryPath && outputPath(summaryPath);
  const sharesSummary = (path: string | null) => path !== null && summaryTarget !== null && outputPath(path) === summaryTarget;
  // Atomic output replaces the directory entry, not the target of a final symlink.
  const outputs = [options.out, options.prCheckJsonOut, options.exportBaseline]
    .filter(path => path !== null)
    .map(path => resolve(outputPath(dirname(path)), basename(path)));
  if (new Set(outputs).size !== outputs.length || sharesSummary(options.prCheckJsonOut) || sharesSummary(options.exportBaseline)
    || (options.exportBaseline !== null && options.rules !== null)
    || options.network || options.format === "html" || (options.json && options.format === "github")
    || (options.format === "github" && options.contract !== null && options.prCheckJsonOut === null)
    || (options.prCheckJsonOut !== null && options.format !== "github")) {
    throw new UsageError("INCOMPATIBLE_PR_CHECK_OPTIONS");
  }
  const report = comparePrWorkflows({ workspaceRoot: options.cwd, base: options.base, head: options.head ?? "HEAD",
    generatedAt: io.now().toISOString(), enabledRules: options.rules ?? undefined,
    maxWorkflowBytes: options.config.storage.workflowMaxBytes });
  if (options.format === "github") {
    if (options.prCheckJsonOut !== null) io.writeAtomically(options.prCheckJsonOut, outputJson("pr-check", report, options.contract));
    io.writeOut(prCheckAnnotations(report));
    const summary = prCheckSummary(report, true);
    if (summaryPath !== null) appendFileSync(summaryPath, summary);
    if (options.out !== null && !sharesSummary(options.out)) io.writeAtomically(options.out, summary);
  } else {
    const rendered = options.json || options.format === "json" ? outputJson("pr-check", report, options.contract) : prCheckSummary(report);
    if (options.out === null) io.writeOut(rendered);
    else io.writeAtomically(options.out, rendered);
  }
  if (report.base.commit === null || report.head.commit === null || (options.requireComplete && !report.complete)) return EXIT_INCOMPLETE;
  if (options.exportBaseline !== null) {
    if (!report.complete) return EXIT_INCOMPLETE;
    const text = JSON.stringify(report.baseline, null, 2) + "\n";
    if (Buffer.byteLength(text) > 1024 * 1024) throw new UsageError("BASELINE_TOO_LARGE");
    writeNewOutput(io.context, options.cwd, options.exportBaseline, text);
  }
  return report.introduced.some(row => row.severity === "error" || (!row.configured && options.failOnNew))
    ? EXIT_INVARIANT : EXIT_OK;
}
