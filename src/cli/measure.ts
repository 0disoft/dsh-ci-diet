import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { collectChangeEffect } from "../adapters/github/change-effect.ts";
import { suggestChangeSamples, type VerifiedSelection } from "../core/analysis/change-samples.ts";
import type { GhRunner } from "../adapters/github/transport.ts";
import { PatchStore, StoreCorruptionError, StoreQuotaError } from "../core/patch/store.ts";
import { defaultStateDir } from "../core/state/paths.ts";
import { DeadlineExceededError, withDeadline } from "../core/support/deadline.ts";
import type { CliContext } from "./index.ts";
import { GitHubError } from "../adapters/github/errors.ts";
import { outputContract, outputJson, type OutputContract } from "./output.ts";
import { EXIT_OK, EXIT_USAGE, EXIT_SCHEMA, EXIT_INCOMPLETE, EXIT_STORAGE, EXIT_CANCELLED } from "./exit.ts";

const HELP = [
  "Usage: ci-diet measure --change <id> --suggest [--cwd <path>] [--state-dir <path>]",
  "       ci-diet measure --change <id> --saved [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "       ci-diet measure --change <id> --recommended --network [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "       ci-diet measure --change <id> --before-runs <id,id> --after-runs <id,id> --network [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "       Add --contract v1 or --contract summary-v1 to any mode.",
].join("\n") + "\n";
function runIds(value: string): number[] {
  if (!/^[1-9]\d*(,[1-9]\d*){0,9}$/.test(value)) throw new Error("INVALID_RUN_SELECTION");
  return value.split(",").map(Number);
}

export async function measureCommand(argv: readonly string[], context: CliContext, runner?: GhRunner): Promise<number> {
  let cwd = context.cwd, state: string | null = null, changeId = "", network = false, out: string | null = null;
  let suggest = false, recommended = false, saved = false;
  let contract: OutputContract | null = null;
  let before: number[] = [], after: number[] = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag === "--help" || flag === "-h") { context.stdout.write(HELP); return EXIT_OK; }
      if (flag === "--network") { network = true; continue; }
      if (flag === "--saved") { saved = true; continue; }
      if (flag === "--suggest") { suggest = true; continue; }
      if (flag === "--recommended") { recommended = true; continue; }
      if (flag === "--json") continue;
      if (!["--change", "--before-runs", "--after-runs", "--cwd", "--state-dir", "--out", "--contract"].includes(flag)) throw new Error("UNKNOWN_FLAG:" + flag);
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error("MISSING_VALUE:" + flag);
      if (flag === "--cwd") cwd = resolve(context.cwd, value);
      if (flag === "--state-dir") state = value;
      if (flag === "--change") changeId = value;
      if (flag === "--before-runs") before = runIds(value);
      if (flag === "--after-runs") after = runIds(value);
      if (flag === "--out") out = value;
      if (flag === "--contract") contract = outputContract(value);
    }
    if (!changeId) throw new Error("CHANGE_REQUIRED");
    if ((saved && (suggest || recommended || network || before.length > 0 || after.length > 0)) || (suggest && (recommended || out !== null)) || ((suggest || recommended) && (before.length > 0 || after.length > 0))) {
      throw new Error("INCOMPATIBLE_SELECTION_FLAGS");
    }
    if (!saved && !suggest && !recommended && (!before.length || !after.length)) throw new Error("CHANGE_AND_RUNS_REQUIRED");
    if (!saved && !suggest && !network) throw new Error("NETWORK_OPT_IN_REQUIRED:--network");
    const statePath = state === null ? defaultStateDir(context.env) : resolve(cwd, state);
    if (!existsSync(statePath)) throw new Error("STATE_NOT_FOUND");
    const store = new PatchStore(statePath, DEFAULT_CONFIG.storage);
    const change = store.readChange(changeId);
    if (change === null) throw new Error("CHANGE_NOT_FOUND");
    const binding = store.readBinding(change.bindingId);
    if (binding === null || realpathSync.native(binding.workspaceRoot) !== realpathSync.native(cwd)) throw new Error("BINDING_MISMATCH");
    const write = (output: string) => {
      if (out === null) context.stdout.write(output);
      else writeFileSync(resolve(cwd, out), output, { flag: "wx" });
    };
    if (saved) {
      const measurement = store.readMeasurement(changeId);
      if (measurement === null) {
        context.stderr.write("error: SAVED_MEASUREMENT_UNAVAILABLE\n");
        return EXIT_INCOMPLETE;
      }
      write(outputJson("measurement", measurement.effect, contract));
      return measurement.effect.comparable ? EXIT_OK : EXIT_INCOMPLETE;
    }
    const evidence = (() => {
      try { return store.readHistoryEvidence(binding.bindingId); }
      catch (error) {
        if (!suggest && !recommended && error instanceof StoreCorruptionError) return null;
        throw error;
      }
    })();
    let verified: VerifiedSelection | undefined;
    if (suggest || recommended) {
      const suggestion = suggestChangeSamples(change, evidence?.history ?? null, { historyReportId: evidence?.report.reportId });
      if (suggest || suggestion.state !== "ready") {
        context.stdout.write(outputJson("measurement-selection", suggestion, contract));
        return suggestion.state === "ready" ? EXIT_OK : EXIT_INCOMPLETE;
      }
      before = suggestion.before.map((run) => run.id);
      after = suggestion.after.map((run) => run.id);
      verified = suggestion.verified ?? undefined;
    } else {
      verified = suggestChangeSamples(change, evidence?.history ?? null, { historyReportId: evidence?.report.reportId,
        selected: { before, after },
      }).verified ?? undefined;
    }
    const deadline = withDeadline(context.signal, 120_000, "measure");
    try {
      const report = await collectChangeEffect(binding.repositoryFullName, change, before, after, {
        signal: deadline.signal, selection: recommended ? "recommended" : "manual", verified, ...(runner === undefined ? {} : { runner }),
      });
      context.signal?.throwIfAborted();
      const current = store.readChange(changeId);
      if (current?.state !== "APPLIED" || current.planDigest !== change.planDigest || current.updatedAt !== change.updatedAt) throw new Error("CHANGE_CHANGED_DURING_COLLECTION");
      write(outputJson("measurement", report, contract));
      PatchStore.open(statePath, DEFAULT_CONFIG.storage).saveMeasurement(report, context.clock.now());
      return report.comparable ? EXIT_OK : EXIT_INCOMPLETE;
    } finally { deadline.dispose(); }
  } catch (error) {
    context.stderr.write("error: " + (error instanceof Error ? error.message : String(error)) + "\n");
    if (context.signal?.aborted === true) return EXIT_CANCELLED;
    if (error instanceof StoreCorruptionError) return EXIT_SCHEMA;
    if (error instanceof StoreQuotaError) return EXIT_STORAGE;
    if (error instanceof DeadlineExceededError || error instanceof GitHubError
      && ["AUTH_REQUIRED", "BUDGET_EXHAUSTED", "RATE_LIMITED"].includes(error.code)) return EXIT_INCOMPLETE;
    return EXIT_USAGE;
  }
}
