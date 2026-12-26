import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, realpathSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { systemClock } from "../core/support/clock.ts";
import type { Clock } from "../core/support/clock.ts";
import { defaultStateDir } from "../core/state/paths.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import type { Config } from "../core/contracts/schema.ts";
import type { Coverage } from "../core/contracts/schema.ts";
import { PatchStore } from "../core/patch/store.ts";
import { resolveRequestedLocale } from "../shared/i18n/host.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import type { Locale } from "../shared/i18n/index.ts";
import type { Options } from "./options.ts";

/** Output sink used by the CLI; process streams by default, buffers in tests. */
export interface CliOutput {
  write(text: string): void;
  readonly isTTY?: boolean;
}

/** Injectable process boundary for one CLI run. Everything omitted keeps production behavior. */
export interface CliContext {
  readonly cwd: string;
  readonly stdout: CliOutput;
  readonly stderr: CliOutput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  /** Cancels network collection for commands that support it. */
  readonly signal?: AbortSignal;
}

export function processContext(): CliContext {
  return {
    cwd: process.cwd(),
    stdout: { write: (text: string) => { process.stdout.write(text); },
      ...(process.stdout.isTTY === true ? { isTTY: true } : {}) },
    stderr: { write: (text: string) => { process.stderr.write(text); },
      ...(process.stderr.isTTY === true ? { isTTY: true } : {}) },
    env: process.env,
    clock: systemClock,
  };
}

export function createRuntime(context: CliContext) {
  function writeOut(text: string): void { context.stdout.write(text); }
  function writeErr(text: string): void { context.stderr.write(text); }
  function now(): Date { return context.clock.now(); }

  function stateDirOf(options: Options): string {
    return options.stateDir ?? defaultStateDir(context.env);
  }

  /** Open the store with the product quota and warn once when it crosses the threshold. */
  function openStore(stateDir: string, locale: Locale, storage: Config["storage"] = DEFAULT_CONFIG.storage): PatchStore {
    const store = PatchStore.open(stateDir, storage);
    const status = store.storageStatus();
    if (status.warning) {
      writeErr(
        createTranslator(locale)("cli.storage.warning", {
          percent: status.percent,
          used: status.bytes,
          limit: status.limit,
        }) + "\n",
      );
    }
    return store;
  }

  function resolveUiLocale(lang: string | null): Locale {
    return resolveRequestedLocale(lang, context.env);
  }

  function writeAtomically(path: string, content: string): void {
    const absolute = resolve(context.cwd, path);
    const directory = dirname(absolute);
    mkdirSync(directory, { recursive: true });
    const temporaryDirectory = mkdtempSync(join(directory, ".ci-diet-output-"));
    const temporary = join(temporaryDirectory, "output");
    try {
      const previous = process.platform === "win32" ? undefined : lstatSync(absolute, { throwIfNoEntry: false });
      // Rename publishes the temporary file's permissions. Never copy executable or special bits.
      const mode = previous?.isFile() ? previous.mode & 0o666 : 0o666;
      writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode });
      renameSync(temporary, absolute);
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }

  function reportText(reportJson: string, options: Options, lines: readonly string[]): void {
    if (options.out !== null) writeAtomically(options.out, reportJson);
    if (options.json) writeOut(reportJson);
    else writeOut(lines.join("\n") + "\n");
  }

  return { context, writeOut, writeErr, now, stateDirOf, openStore, resolveUiLocale, writeAtomically, reportText };
}

export type CliRuntime = ReturnType<typeof createRuntime>;

export function isIncomplete(coverage: Coverage): boolean {
  for (const axis of ["history", "workflowDefinitions", "changedFiles", "protectionRules", "retentionPolicy"] as const) {
    if (coverage[axis].status !== "complete" && !coverage[axis].reasons.includes("NOT_REQUESTED")) return true;
  }
  return false;
}

export function workspacePaths(context: CliContext, options: ReadonlyMap<string, string>) {
  const root = realpathSync.native(resolve(context.cwd, options.get("--cwd") ?? "."));
  const state = options.get("--state-dir");
  return { root, stateDir: state === undefined ? defaultStateDir(context.env) : resolve(root, state) };
}

/** Commands with create-only output must never replace an existing report. */
export function writeNewOutput(context: CliContext, root: string, out: string | null | undefined, output: string, mode = 0o666): void {
  if (out === null || out === undefined) context.stdout.write(output);
  else {
    const path = resolve(root, out);
    const fd = openSync(path, "wx", mode);
    let created;
    try {
      try {
        created = fstatSync(fd, { bigint: true });
        writeFileSync(fd, output);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      try {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (created && current && created.dev === current.dev && created.ino === current.ino) unlinkSync(path);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Failed to write and remove partial output " + path + ": " + String(error));
      }
      throw error;
    }
  }
}

export function writeCommandError(context: CliContext, error: unknown): void {
  context.stderr.write("error: " + (error instanceof Error ? error.message : String(error)) + "\n");
}
