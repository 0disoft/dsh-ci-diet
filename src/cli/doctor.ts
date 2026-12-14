import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { satisfies, valid } from "semver";
import { readGhVersion, type GhRunner } from "../adapters/github/transport.ts";
import { PatchStore } from "../core/patch/store.ts";
import { currentFindingReports } from "../core/review/findings.ts";
import { reportMode } from "../core/analysis/report.ts";
import { createTranslator, type Locale } from "../shared/i18n/index.ts";
import type { CliRuntime } from "./context.ts";
import { EXIT_INCOMPLETE, EXIT_OK } from "./exit.ts";
import type { Options } from "./options.ts";

type Status = "ok" | "attention" | "unchecked";
type Check = { name: "state" | "reports" | "gh" | "auth" | "network" | "dsh"; status: Status; detail: string; next: string };

function stateStatus(path: string) {
  let parent = path;
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  if (!statSync(parent).isDirectory()) throw new Error("NOT_DIRECTORY");
  accessSync(parent, constants.R_OK | constants.W_OK | constants.X_OK);
  return parent === path ? "ready" : "not_created";
}

export async function doctorCommand(io: CliRuntime, options: Options, locale: Locale) {
  const t = createTranslator(locale);
  const state = io.stateDirOf(options);
  const checks: Check[] = [];
  const { cwd } = options;
  const { env, signal } = io.context;
  const probe = (file: "gh" | "dsh"): GhRunner => (args, timeout = 5000) => new Promise(resolve => {
    execFile(file, [...args], { cwd, env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
      timeout, signal, windowsHide: true, maxBuffer: 65536 }, (error, stdout) => {
      // Never retain authentication output, stderr or process error messages.
      resolve({ exitCode: error ? 1 : 0, stdout: args[0] === "--version" ? stdout : "", stderr: "" });
    });
  });
  try {
    const status = stateStatus(state);
    checks.push({ name: "state", status: "ok", detail: status + " · " + state, next: "ci-diet scan" });
  } catch {
    checks.push({ name: "state", status: "attention", detail: state, next: "ci-diet doctor --state-dir <writable-directory>" });
  }
  try {
    const reader = new PatchStore(state);
    const binding = existsSync(join(state, "bindings")) ? reader.reports.findReportBindingByRoot(realpathSync.native(cwd)) : null;
    const modes = binding ? currentFindingReports(reader, binding.bindingId).map(reportMode) : [];
    checks.push({ name: "reports", status: modes.length ? "ok" : "attention", detail: modes.join(", ") || "none",
      next: modes.length ? "ci-diet review list" : "ci-diet scan" });
  } catch {
    checks.push({ name: "reports", status: "attention", detail: "unreadable", next: "ci-diet doctor --state-dir <readable-directory>" });
  }
  checks.push({ name: "network", status: options.network ? "ok" : "unchecked",
    detail: options.network ? "--network" : "offline", next: options.network ? "ci-diet sync --network" : "ci-diet doctor --network" });
  const gh = probe("gh");
  const [version, host] = await Promise.all([readGhVersion(gh, signal, 5000), probe("dsh")(["--version"])]);
  signal?.throwIfAborted();
  const installed = version && valid(version);
  checks.push({ name: "gh", status: installed ? "ok" : "attention", detail: installed || "unavailable",
    next: installed ? "ci-diet doctor --network" : "https://cli.github.com/" });
  const auth = installed && options.network ? await gh(["auth", "status", "--hostname", "github.com"], 8000, signal) : null;
  signal?.throwIfAborted();
  checks.push({ name: "auth", status: auth === null ? "unchecked" : auth.exitCode === 0 ? "ok" : "attention",
    detail: auth === null ? "unchecked" : auth.exitCode === 0 ? "github.com" : "verification_failed",
    next: !installed ? "https://cli.github.com/" : !auth ? "ci-diet doctor --network" : auth.exitCode === 0 ? "ci-diet sync --network" : "gh auth status --hostname github.com" });
  const range: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).engines.dsh;
  const dsh = host.exitCode === 0 ? valid(host.stdout.trim()) : null;
  const supported = dsh && satisfies(dsh, range, { includePrerelease: true });
  checks.push({ name: "dsh", status: !dsh ? "unchecked" : supported ? "ok" : "attention",
    detail: (dsh ?? "unavailable") + " · " + range, next: supported ? "dsh plugin --profile web list" : "dsh --version" });
  const complete = checks.every(row => row.status === "ok");
  const text = options.json ? JSON.stringify({ complete, checks }, null, 2)
    : checks.map(row => "[" + t(`cli.doctor.${row.status}`) + "] " + t(`cli.doctor.${row.name}`)
      + " · " + row.detail.replace(/[\p{Cc}\p{Cf}]/gu, " ") + "\n  → " + row.next).join("\n");
  if (options.out) io.writeAtomically(options.out, text + "\n");
  else io.writeOut(text + "\n");
  return options.requireComplete && !complete ? EXIT_INCOMPLETE : EXIT_OK;
}
