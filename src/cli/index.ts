#!/usr/bin/env node
import { impactCommand } from "./impact.ts";
import { simulateCommand } from "./simulate.ts";
import { digestCommand } from "./digest.ts";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ConfigFileError } from "../core/config/load.ts";
import { HISTORY_LOOKBACK_DAYS_MIN, HISTORY_LOOKBACK_DAYS_MAX } from "../core/policy/constants.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import { compareCommand } from "./compare.ts";
import { measureCommand } from "./measure.ts";
import { reviewCommand } from "./review.ts";
import { billingCommand } from "./billing.ts";
import type { Locale, MessageKey } from "../shared/i18n/index.ts";
import { EXIT_OK, EXIT_USAGE, EXIT_SCHEMA, EXIT_CANCELLED } from "./exit.ts";
import type { Options } from "./options.ts";
import { UsageError, parseArgs } from "./options.ts";
import { createRuntime, processContext, type CliContext, type CliRuntime } from "./context.ts";
import { mapError, resolveLang, usageMessage } from "./errors.ts";
import { scan, sync } from "./scan.ts";
import { planCommand, approveCommand, applyCommand, revertCommand, showChanged, plansList } from "./patch.ts";
import { reportCommand, diagnoseCommand } from "./report.ts";
import { pruneCommand } from "./prune.ts";
import { portfolioCommand } from "./portfolio-command.ts";
import { prCheckCommand } from "./pr-check.ts";
import { doctorCommand } from "./doctor.ts";

/** Time a cancelled command gets to finish its journal or kill its child before a forced exit. */
const CANCEL_GRACE_MS = 5_000;

/** What the second and later Ctrl-C presses should do for a command. */
export type CancelAction = "stop-now" | "abort-then-wait" | "force-exit";

export function cancelAction(deferred: boolean, waiting: boolean): CancelAction {
  if (!deferred) return "stop-now";
  return waiting ? "force-exit" : "abort-then-wait";
}

interface Command {
  help: MessageKey;
  run(io: CliRuntime, options: Options, locale: Locale): number | Promise<number>;
}

const commands = new Map<string, Command>([
  ["analyze", { help: "cli.usage", run: (io, options, locale) => (options.network ? sync : scan)(io, options, locale) }],
  ["scan", { help: "cli.usage", run: scan }],
  ["sync", { help: "cli.sync.help", run: sync }],
  ["digest", { help: "cli.digest.help", run: digestCommand }],
  ["portfolio", { help: "cli.portfolio.help", run: portfolioCommand }],
  ["pr-check", { help: "cli.prCheck.help", run: prCheckCommand }],
  ["plan", { help: "cli.plan.help", run: planCommand }],
  ["approve", { help: "cli.approve.help", run: approveCommand }],
  ["apply", { help: "cli.apply.help", run: applyCommand }],
  ["revert", { help: "cli.revert.help", run: revertCommand }],
  ["changes", { help: "cli.list.help", run: showChanged }],
  ["plans", { help: "cli.list.help", run: plansList }],
  ["report", { help: "cli.report.help", run: reportCommand }],
  ["doctor", { help: "cli.doctor.help", run: doctorCommand }],
  ["diagnose", { help: "cli.diagnose.help", run: diagnoseCommand }],
  ["prune", { help: "cli.prune.help", run: pruneCommand }],
]);

export type { CliContext, CliOutput } from "./context.ts";

export async function executeCli(argv: readonly string[], overrides: Partial<CliContext> = {}): Promise<number> {
  const context = { ...processContext(), ...overrides };
  const io = createRuntime(context);
  if (argv[0] === "impact") return impactCommand(argv,context);
  if (argv[0] === "simulate") return simulateCommand(argv, context);
  if (argv[0] === "measure") return measureCommand(argv.slice(1), context);
  if (argv[0] === "next") return reviewCommand(argv, context);
  if (argv[0] === "review") return reviewCommand(argv.slice(1), context);
  if (argv[0] === "billing") return billingCommand(argv.slice(1), context);
  if (argv[0] === "compare") return compareCommand(argv.slice(1), context);
  let options: Options;
  try {
    options = parseArgs(context, argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.writeErr("error: " + usageMessage(io, error, argv) + "\n");
      return EXIT_USAGE;
    }
    if (error instanceof ConfigFileError) {
      io.writeErr("error: " + error.message + "\n");
      return EXIT_SCHEMA;
    }
    throw error;
  }

  const locale = io.resolveUiLocale(options.lang);
  const t = createTranslator(locale);

  if (options.version) {
    io.writeOut("ci-diet " + ENGINE_VERSION + "\n");
    return EXIT_OK;
  }
  const command = commands.get(options.command);
  if (options.help || options.command === "") {
    const key = command?.help ?? "cli.usage";
    io.writeOut(t(key, key === "cli.sync.help" ? { minDays: HISTORY_LOOKBACK_DAYS_MIN, maxDays: HISTORY_LOOKBACK_DAYS_MAX } : undefined) + "\n");
    return options.help ? EXIT_OK : EXIT_USAGE;
  }

  if (!command) {
    io.writeErr(t("cli.unknownCommand", { command: options.command }) + "\n");
    return EXIT_USAGE;
  }
  try {
    return await command.run(io, options, locale);
  } catch (error) {
    return mapError(io, error, t);
  }
}

export function main(argv: readonly string[]): Promise<number> {
  return executeCli(argv);
}

// npm links its executable name to this module. Compare real paths so that
// the CLI runs through that link while imports remain free of CLI side effects.
function invokedDirectly(entry: string | undefined): boolean {
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly(process.argv[1])) {
  const { writeErr, resolveUiLocale } = createRuntime(processContext());
  const argv = process.argv.slice(2);
  // Mutating commands finish their journal and network commands kill their gh
  // child before leaving. Everything else stops once the signal is forwarded.
  const deferred = argv.some((arg) => arg === "apply" || arg === "revert" || arg === "analyze" || arg === "sync" || arg === "compare" || arg === "measure" || arg === "portfolio" || arg === "digest");
  const controller = new AbortController();
  let interrupted = false;
  let graceTimer: NodeJS.Timeout | null = null;
  process.on("SIGINT", () => {
    interrupted = true;
    // Always forward the signal first: exiting before abort can orphan a gh
    // child that then writes to the store after the CLI is gone.
    controller.abort();
    const action = cancelAction(deferred, graceTimer !== null);
    if (action !== "abort-then-wait") {
      process.exit(EXIT_CANCELLED);
      return;
    }
    graceTimer = setTimeout(() => process.exit(EXIT_CANCELLED), CANCEL_GRACE_MS);
    graceTimer.unref();
  });
  executeCli(argv, { signal: controller.signal }).then(
    (code) => {
      if (interrupted) {
        if (code !== EXIT_CANCELLED) {
          writeErr(createTranslator(resolveUiLocale(resolveLang(argv)))("cli.cancelled") + "\n");
        }
        process.exitCode = EXIT_CANCELLED;
        return;
      }
      process.exitCode = code;
    },
    (error: unknown) => {
      writeErr((error instanceof Error ? error.stack ?? error.message : String(error)) + "\n");
      process.exitCode = EXIT_USAGE;
    },
  );
}
