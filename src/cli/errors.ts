import { ConfigFileError } from "../core/config/load.ts";
import { GitHubError } from "../adapters/github/errors.ts";
import { DeadlineExceededError } from "../core/support/deadline.ts";
import { ContractViolationError } from "../core/contracts/validate.ts";
import { StoreCorruptionError, StoreQuotaError } from "../core/patch/store.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import { EXIT_USAGE, EXIT_SCHEMA, EXIT_INCOMPLETE, EXIT_NONCE, EXIT_STORAGE, EXIT_CANCELLED } from "./exit.ts";
import { UsageError } from "./options.ts";
import { type CliRuntime } from "./context.ts";

export function resolveLang(argv: readonly string[]): string | null {
  const flagIndex = argv.indexOf("--lang");
  return flagIndex === -1 ? null : (argv[flagIndex + 1] ?? null);
}

export function usageMessage(io: CliRuntime, error: UsageError, argv: readonly string[]): string {
  const [code = "", suffix = ""] = error.message.split(":", 2);
  const t = createTranslator(io.resolveUiLocale(resolveLang(argv)));
  if (code === "UNKNOWN_RULE") return t("cli.unknownRule", { rule: suffix });
  if (code === "MISSING_VALUE") return t("cli.missingValue", { flag: suffix });
  if (code === "UNKNOWN_COMMAND") return t("cli.unknownCommand", { command: suffix });
  if (code === "UNKNOWN_FLAG") return t("cli.unknownFlag", { flag: suffix });
  if (code === "INVALID_VALUE") return t("cli.invalidValue", { flag: suffix });
  return suffix === "" ? code : suffix;
}

export function mapError(io: CliRuntime, error: unknown, t: ReturnType<typeof createTranslator>): number {
  const profileError = "PORTFOLIO_PROFILE_INVALID";
  // The profile loader may wrap a parser message containing file contents.
  if (error instanceof ConfigFileError && error.message.startsWith(profileError + ": ")) {
    io.writeErr(t("error.SCHEMA_INVALID") + " " + profileError + "\n");
    return EXIT_SCHEMA;
  }
  if (error instanceof ContractViolationError || error instanceof StoreCorruptionError || error instanceof ConfigFileError) {
    io.writeErr(t("error.SCHEMA_INVALID") + " " + error.message + "\n");
    return EXIT_SCHEMA;
  }
  if (error instanceof DeadlineExceededError) {
    io.writeErr(t("cli.sync.deadline", { minutes: Math.max(1, Math.round(error.timeoutMs / 60000)) }) + "\n");
    return EXIT_INCOMPLETE;
  }
  if (error instanceof GitHubError) {
    if (error.code === "AUTH_REQUIRED") {
      io.writeErr(t("error.AUTH_REQUIRED") + "\n");
      return EXIT_INCOMPLETE;
    }
    if (error.code === "BUDGET_EXHAUSTED") {
      io.writeErr(t("error.REQUEST_BUDGET_EXHAUSTED") + "\n");
      return EXIT_INCOMPLETE;
    }
    io.writeErr(t("cli.error.prefix") + " " + error.code + ": " + error.message + "\n");
    if (error.detail !== null) {
      // gh echoes multi-line diagnostics; keep the explanation on one bounded line.
      io.writeErr("  " + error.detail.replace(/\s+/g, " ").slice(0, 400) + "\n");
    }
    return error.code === "RATE_LIMITED" ? EXIT_INCOMPLETE : EXIT_USAGE;
  }
  if (error instanceof Error && error.name === "AbortError") {
    io.writeErr(t("cli.cancelled") + "\n");
    return EXIT_CANCELLED;
  }
  if (error instanceof StoreQuotaError) {
    io.writeErr(t("error.STORAGE_QUOTA_EXCEEDED") + " " + error.message + "\n");
    return EXIT_STORAGE;
  }
  if (error instanceof Error && (error.message.startsWith("PLAN_EXPIRED") || error.message.startsWith("POLICY_STALE"))) {
    io.writeErr(t("cli.error.prefix") + " " + error.message + "\n");
    return EXIT_INCOMPLETE;
  }
  if (error instanceof Error && error.message.startsWith("NONCE_INVALID")) {
    io.writeErr(t("cli.error.prefix") + " " + error.message + "\n");
    return EXIT_NONCE;
  }
  const message = error instanceof Error ? error.message : String(error);
  io.writeErr(t("cli.error.prefix") + " " + message + "\n");
  return EXIT_USAGE;
}
