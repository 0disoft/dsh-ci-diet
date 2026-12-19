import { costAdvice } from "../core/analysis/cost-advice.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scenarioJobs, simulateJobs } from "../core/analysis/simulate.ts";
import { writeNewOutput } from "./context.ts";
import { simulate } from "../core/analysis/simulate.ts";
import { PatchStore } from "../core/patch/store.ts";
import { actionOptions } from "./options.ts";
import { workspacePaths, writeCommandError, type CliContext } from "./context.ts";
import { EXIT_OK, EXIT_INCOMPLETE, EXIT_USAGE } from "./exit.ts";

export function simulateCommand(argv: readonly string[], context: CliContext) {
  if (argv.includes("--help") || argv.length === 1) {
    context.stdout.write("ci-diet simulate --auto [--billing-usage] [--out advice.json] [--cwd path] [--state-dir path] [--json]\nci-diet simulate --workflow ci.yml (--job test --reduce-percent 30 | --scenario file.json) [--out forecast.json] [--cwd path] [--state-dir path] [--json]\n");
    return EXIT_OK;
  }
  try {
    const args = actionOptions(argv, ["--auto", "--billing-usage", "--scenario", "--out", "--workflow", "--job", "--reduce-percent", "--cwd", "--state-dir", "--json"], "simulate");
    const { root, stateDir } = workspacePaths(context, args);
    const store = new PatchStore(stateDir);
    const binding = store.reports.findReportBindingByRoot(root);
    if (args.has("--auto")) {
      if (["--workflow", "--job", "--scenario", "--reduce-percent"].some(flag => args.has(flag))) throw new Error("AMBIGUOUS_SCENARIO");
      const evidence = binding && store.readHistoryEvidence(binding.bindingId);
      if (!evidence) throw new Error("HISTORY_REQUIRED: ci-diet sync --network");
      const result = costAdvice(store, evidence, context.clock.now(), DEFAULT_CONFIG.storage.workflowMaxBytes, args.has("--billing-usage"));
      writeNewOutput(context, context.cwd, args.get("--out"), JSON.stringify(result, null, args.has("--json") ? 0 : 2) + "\n", 0o600);
      return EXIT_OK;
    }
    if (args.has("--billing-usage")) throw new Error("AUTO_REQUIRED");
    const history = binding && store.readLatestHistory(binding.bindingId);
    if (!history) throw new Error("HISTORY_REQUIRED: ci-diet sync --network");
    const file = args.get("--scenario");
    if (file && (args.has("--job") || args.has("--reduce-percent"))) throw new Error("AMBIGUOUS_SCENARIO");
    const location = resolve(context.cwd,file ?? ".");
    if (file && (!statSync(location).isFile() || statSync(location).size > 65536)) throw new Error("INVALID_SCENARIO_FILE");
    const result = file ? simulateJobs(history,args.get("--workflow") ?? "",scenarioJobs(JSON.parse(readFileSync(location,"utf8")))) : simulate(history, args.get("--workflow") ?? "", args.get("--job") ?? "", Number(args.get("--reduce-percent")));
    const forecast = {version:1, bindingId:binding!.bindingId, generatedAt:context.clock.now().toISOString(), through:history.requestedTo, ...result};
    writeNewOutput(context,context.cwd,args.get("--out"),JSON.stringify(forecast, null, args.has("--json") ? 0 : 2) + "\n");
    return result.scenarios.length ? EXIT_OK : EXIT_INCOMPLETE;
  } catch (error) { writeCommandError(context, error); return EXIT_USAGE; }
}
