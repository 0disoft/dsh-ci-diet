import { simulate } from "../core/analysis/simulate.ts";
import { PatchStore } from "../core/patch/store.ts";
import { actionOptions } from "./options.ts";
import { workspacePaths, writeCommandError, type CliContext } from "./context.ts";
import { EXIT_OK, EXIT_INCOMPLETE, EXIT_USAGE } from "./exit.ts";

export function simulateCommand(argv: readonly string[], context: CliContext) {
  if (argv.includes("--help") || argv.length === 1) {
    context.stdout.write("ci-diet simulate --workflow ci.yml --job test --reduce-percent 30 [--cwd path] [--state-dir path] [--json]\n");
    return EXIT_OK;
  }
  try {
    const args = actionOptions(argv, ["--workflow", "--job", "--reduce-percent", "--cwd", "--state-dir", "--json"], "simulate");
    const { root, stateDir } = workspacePaths(context, args);
    const store = new PatchStore(stateDir);
    const binding = store.reports.findReportBindingByRoot(root);
    const history = binding && store.readLatestHistory(binding.bindingId);
    if (!history) throw new Error("HISTORY_REQUIRED: ci-diet sync --network");
    const result = simulate(history, args.get("--workflow") ?? "", args.get("--job") ?? "", Number(args.get("--reduce-percent")));
    context.stdout.write(JSON.stringify(result, null, args.has("--json") ? 0 : 2) + "\n");
    return result.scenarios.length ? EXIT_OK : EXIT_INCOMPLETE;
  } catch (error) { writeCommandError(context, error); return EXIT_USAGE; }
}
