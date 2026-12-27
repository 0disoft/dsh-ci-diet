import { resolve } from "node:path";
import { RULE_IDS } from "../core/model/domain.ts";
import type { RuleId } from "../core/model/domain.ts";
import { HISTORY_LOOKBACK_DAYS_MAX, HISTORY_LOOKBACK_DAYS_MIN, TIMEOUT_MINUTES_MAX, TIMEOUT_MINUTES_MIN } from "../core/policy/constants.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { loadConfigFile } from "../core/config/load.ts";
import type { Config } from "../core/contracts/schema.ts";
import { parseHistoryInstant } from "../core/history/window.ts";
import { COLLECTION_ID } from "../core/portfolio/profile.ts";
import { outputContract, type OutputContract } from "./output.ts";
import { type CliContext } from "./context.ts";

export interface Options {
  readonly period: "weekly" | "monthly";
  readonly command: string;
  readonly contract: OutputContract | null;
  readonly reviewQuality: boolean;
  readonly cwd: string;
  readonly focusRetries: boolean;
  readonly json: boolean;
  readonly out: string | null;
  readonly rules: readonly RuleId[] | null;
  readonly requireComplete: boolean;
  readonly lang: string | null;
  readonly help: boolean;
  readonly version: boolean;
  readonly repo: string | null;
  readonly billingOnly?: boolean;
  readonly portfolioPreview?: boolean;
  readonly portfolioFailedOnly?: boolean;
  readonly accountUsage?: boolean;
  readonly billingUsage?: boolean;
  readonly network: boolean;
  readonly days: number | null;
  readonly accountMinutesUsed: number | null;
  readonly includedMinutes: number | null;
  readonly stateDir: string | null;
  readonly workflow: string | null;
  readonly rule: RuleId | null;
  readonly job: string | null;
  readonly step: number | null;
  readonly minutes: number | null;
  readonly plan: string | null;
  readonly change: string | null;
  readonly confirm: string | null;
  readonly subject: string;
  readonly claims: readonly string[];
  readonly report: string | null;
  readonly format: "text" | "json" | "html" | "github" | "markdown";
  readonly checkouts: readonly string[];
  readonly portfolioFrom: string | null;
  readonly portfolioTo: string | null;
  readonly portfolioMaxAgeHours: number | null;
  readonly portfolioProfilePath: string | null;
  readonly portfolioResumeId: string | null;
  readonly portfolioCollectionId: string | null;
  readonly portfolioComparePrevious: boolean;
  readonly portfolioRequestLimit: number | null;
  readonly base: string | null;
  readonly head: string | null;
  readonly prCheckJsonOut: string | null;
  readonly exportBaseline: string | null;
  readonly failOnNew: boolean;
  readonly appliedBackups: boolean;
  readonly config: Config;
}

export class UsageError extends Error {}

export function parseRepoArgument(value: string): { owner: string; repository: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value);
  if (!match || match[1] === undefined || match[2] === undefined || match[1] === "." || match[1] === "..") {
    throw new UsageError("INVALID_VALUE:--repo");
  }
  return { owner: match[1], repository: match[2] };
}

export function parseArgs(context: CliContext, argv: readonly string[]): Options {
  let command = "";
  let cwd = context.cwd;
  let focusRetries = false;
  let json = false;
  let contract: OutputContract | null = null;
  let reviewQuality = false;
  let outPath: string | null = null;
  let rules: readonly RuleId[] | null = null;
  let requireComplete = false;
  let lang: string | null = null;
  let help = false;
  let version = false;
  let repo: string | null = null;
  let billingOnly = false;
  let portfolioPreview = false, portfolioFailedOnly = false;
  let accountUsage = false;
  let billingUsage = false;
  let network = false;
  let days: number | null = null;
  let accountMinutesUsed: number | null = null;
  let includedMinutes: number | null = null;
  let stateDirPath: string | null = null;
  let configPath: string | null = null;
  let workflow: string | null = null;
  let rule: RuleId | null = null;
  let job: string | null = null;
  let step: number | null = null;
  let minutes: number | null = null;
  let plan: string | null = null;
  let change: string | null = null;
  let confirm: string | null = null;
  let subject = "local-user";
  let claims: readonly string[] | undefined;
  let report: string | null = null;
  let period: Options["period"] | undefined;
  let format: Options["format"] = "text";
  const checkouts: string[] = [];
  let portfolioFrom: string | null = null, portfolioTo: string | null = null, portfolioMaxAgeHours: number | null = null;
  let portfolioProfilePath: string | null = null, portfolioResumeId: string | null = null, portfolioCollectionId: string | null = null;
  let portfolioComparePrevious = false;
  let portfolioRequestLimit: number | null = null;
  let base: string | null = null, head: string | null = null;
  let prCheckJsonOutPath: string | null = null;
  let exportBaseline: string | null = null;
  let failOnNew = false;
  let appliedBackups = false;

  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError("MISSING_VALUE:" + flag);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--contract") {
      try { contract = outputContract(takeValue(index, arg)); }
      catch (error) { throw new UsageError((error as Error).message); }
      index += 1;
    } else if (arg === "--quality") {
      reviewQuality = true;
    } else if (arg === "--account-usage") {
      accountUsage = true;
    } else if (arg === "--billing-only") {
      billingOnly = true;
    } else if (arg === "--billing-usage") {
      billingUsage = true;
    } else if (arg === "--network") {
      network = true;
    } else if (arg === "--export-baseline") {
      exportBaseline = takeValue(index++, arg);
    } else if (arg === "--fail-on-new") {
      failOnNew = true;
    } else if (arg === "--period") {
      const value = takeValue(index++, arg);
      if (value !== "weekly" && value !== "monthly") throw new UsageError("INVALID_VALUE:--period");
      period = value;
    } else if (arg === "--profile") {
      portfolioProfilePath = takeValue(index, arg);
      index += 1;
    } else if (arg === "--resume" || arg === "--collection") {
      const value = takeValue(index, arg);
      if (!COLLECTION_ID.test(value)) throw new UsageError("INVALID_VALUE:" + arg);
      if (arg === "--resume") portfolioResumeId = value;
      else portfolioCollectionId = value;
      index += 1;
    } else if (arg === "--preview") {
      portfolioPreview = true;
    } else if (arg === "--failed-only") {
      portfolioFailedOnly = true;
    } else if (arg === "--compare-previous") {
      portfolioComparePrevious = true;
    } else if (arg === "--request-limit") {
      const value = Number(takeValue(index, arg));
      if (!Number.isSafeInteger(value) || value < 1 || value > 100_000) throw new UsageError("INVALID_VALUE:" + arg);
      portfolioRequestLimit = value;
      index += 1;
    } else if (arg === "--checkout") {
      checkouts.push(takeValue(index, "--checkout"));
      index += 1;
    } else if (arg === "--from" || arg === "--to") {
      const parsed = parseHistoryInstant(takeValue(index, arg));
      if (parsed === null) throw new UsageError("INVALID_VALUE:" + arg);
      if (arg === "--from") portfolioFrom = parsed;
      else portfolioTo = parsed;
      index += 1;
    } else if (arg === "--max-age-hours") {
      const value = Number(takeValue(index, arg));
      if (!Number.isSafeInteger(value) || value < 1 || value > 720) throw new UsageError("INVALID_VALUE:" + arg);
      portfolioMaxAgeHours = value;
      index += 1;
    } else if (arg === "--base" || arg === "--head") {
      const value = takeValue(index, arg);
      if (arg === "--base") base = value;
      else head = value;
      index += 1;
    } else if (arg === "--require-complete") {
      requireComplete = true;
    } else if (arg === "--applied-backups") {
      appliedBackups = true;
    } else if (arg === "--cwd") {
      cwd = takeValue(index, "--cwd");
      index += 1;
    } else if (arg === "--out") {
      outPath = takeValue(index, "--out");
      index += 1;
    } else if (arg === "--json-out") {
      prCheckJsonOutPath = takeValue(index, "--json-out");
      index += 1;
    } else if (arg === "--lang") {
      lang = takeValue(index, "--lang");
      index += 1;
    } else if (arg === "--repo") {
      repo = takeValue(index, "--repo");
      parseRepoArgument(repo);
      index += 1;
    } else if (arg === "--days") {
      const value = takeValue(index, "--days");
      index += 1;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < HISTORY_LOOKBACK_DAYS_MIN || parsed > HISTORY_LOOKBACK_DAYS_MAX) throw new UsageError("INVALID_VALUE:--days");
      days = parsed;
    } else if (arg === "--account-minutes-used") {
      const value = takeValue(index, "--account-minutes-used");
      index += 1;
      const parsed = Number(value);
      if (value.trim() === "" || !Number.isSafeInteger(parsed) || parsed < 0) throw new UsageError("INVALID_VALUE:--account-minutes-used");
      accountMinutesUsed = parsed;
    } else if (arg === "--included-minutes") {
      const value = takeValue(index, "--included-minutes");
      index += 1;
      const parsed = Number(value);
      if (value.trim() === "" || !Number.isSafeInteger(parsed) || parsed < 0) throw new UsageError("INVALID_VALUE:--included-minutes");
      includedMinutes = parsed;
    } else if (arg === "--rules") {
      const value = takeValue(index, "--rules");
      index += 1;
      const requested = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
      if (requested.length === 0) throw new UsageError("INVALID_VALUE:--rules");
      for (const entry of requested) {
        if (!(RULE_IDS as readonly string[]).includes(entry)) throw new UsageError("UNKNOWN_RULE:" + entry);
      }
      rules = requested as readonly RuleId[];
    } else if (arg === "--state-dir") {
      stateDirPath = takeValue(index, "--state-dir");
      index += 1;
    } else if (arg === "--config") {
      configPath = takeValue(index, "--config");
      index += 1;
    } else if (arg === "--workflow") {
      workflow = takeValue(index, "--workflow");
      index += 1;
    } else if (arg === "--rule") {
      const value = takeValue(index, "--rule");
      index += 1;
      if (!(RULE_IDS as readonly string[]).includes(value)) throw new UsageError("UNKNOWN_RULE:" + value);
      rule = value as RuleId;
    } else if (arg === "--job") {
      job = takeValue(index, "--job");
      index += 1;
    } else if (arg === "--step") {
      const value = takeValue(index, "--step");
      index += 1;
      const parsed = Number(value);
      if (value.trim() === "" || !Number.isSafeInteger(parsed) || parsed < 0) throw new UsageError("INVALID_VALUE:--step");
      step = parsed;
    } else if (arg === "--minutes") {
      const value = takeValue(index, "--minutes");
      index += 1;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < TIMEOUT_MINUTES_MIN || parsed > TIMEOUT_MINUTES_MAX) throw new UsageError("INVALID_VALUE:--minutes");
      minutes = parsed;
    } else if (arg === "--plan") {
      plan = takeValue(index, "--plan");
      index += 1;
    } else if (arg === "--change") {
      change = takeValue(index, "--change");
      index += 1;
    } else if (arg === "--confirm") {
      confirm = takeValue(index, "--confirm");
      index += 1;
    } else if (arg === "--subject") {
      subject = takeValue(index, "--subject");
      index += 1;
    } else if (arg === "--claims") {
      if (claims !== undefined) throw new UsageError("INVALID_VALUE:--claims");
      claims = takeValue(index, "--claims").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
      index += 1;
    } else if (arg === "--focus") {
      if (takeValue(index,"--focus") !== "retries" || focusRetries) throw new UsageError("INVALID_VALUE:--focus");
      focusRetries = true;
      index++;
    } else if (arg === "--report") {
      report = takeValue(index, "--report");
      index += 1;
    } else if (arg === "--format") {
      const value = takeValue(index, "--format");
      index += 1;
      if (value !== "text" && value !== "json" && value !== "html" && value !== "github" && value !== "markdown") throw new UsageError("INVALID_VALUE:--format");
      format = value;
    } else if (arg.startsWith("-")) {
      throw new UsageError("UNKNOWN_FLAG:" + arg);
    } else if (command === "") {
      command = arg;
    } else {
      throw new UsageError("UNKNOWN_COMMAND:" + arg);
    }
  }

  if ((portfolioPreview || portfolioFailedOnly) && (command !== "portfolio" ||
    (portfolioFailedOnly && !portfolioResumeId) || (portfolioPreview && (network || contract || format === "html"
      || portfolioComparePrevious || requireComplete)))) throw new UsageError("INCOMPATIBLE_PORTFOLIO_OPTIONS");
  if (accountUsage && (command !== "portfolio" || (!network && !portfolioPreview) || contract !== null)) throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  if (billingOnly && (command !== "sync" || !network || contract !== null || billingUsage || repo !== null || days !== null
    || rules !== null || reviewQuality || accountMinutesUsed !== null || includedMinutes !== null || format === "html")) {
    throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  }
  if (billingUsage && (command !== "sync" || !network)) throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  if (focusRetries && (command !== "report" || report !== null || contract !== null)) throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  if (command !== "digest" && (period !== undefined || format === "markdown")) throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  if ((reviewQuality && command !== "sync") || (command !== "pr-check" && (format === "github" || failOnNew || exportBaseline !== null || base !== null || head !== null || prCheckJsonOutPath !== null))
    || (command !== "portfolio" && command !== "digest" && (checkouts.length > 0 || portfolioFrom !== null || portfolioTo !== null || portfolioMaxAgeHours !== null
      || portfolioProfilePath !== null || portfolioResumeId !== null || portfolioCollectionId !== null || portfolioComparePrevious
      || portfolioRequestLimit !== null))) throw new UsageError("INCOMPATIBLE_COMMAND_OPTIONS");
  if (contract !== null && (!["analyze", "scan", "sync", "report", "portfolio", "pr-check"].includes(command) || format === "html")) {
    throw new UsageError("INCOMPATIBLE_OUTPUT_CONTRACT");
  }
  const effectiveCwd = resolve(context.cwd, cwd);
  const out = outPath === null ? null : resolve(effectiveCwd, outPath);
  const stateDir = stateDirPath === null ? null : resolve(effectiveCwd, stateDirPath);
  return {
    command, period: period ?? "weekly",
    contract,
    reviewQuality,
    cwd: effectiveCwd,
    config: configPath === null ? DEFAULT_CONFIG : loadConfigFile(resolve(effectiveCwd, configPath)),
    focusRetries, json: json || format === "json" || (contract !== null && format !== "github"),
    out,
    rules,
    requireComplete,
    lang,
    help,
    version,
    repo,
    billingOnly, accountUsage, billingUsage, portfolioPreview, portfolioFailedOnly,
    network,
    days,
    accountMinutesUsed,
    includedMinutes,
    stateDir,
    workflow,
    rule,
    job,
    step,
    minutes,
    plan,
    change,
    confirm,
    subject,
    claims: claims ?? [],
    report,
    format,
    checkouts: checkouts.map((path) => resolve(effectiveCwd, path)),
    portfolioFrom,
    portfolioTo,
    portfolioMaxAgeHours,
    portfolioProfilePath: portfolioProfilePath === null ? null : resolve(effectiveCwd, portfolioProfilePath),
    portfolioResumeId,
    portfolioCollectionId,
    portfolioComparePrevious,
    portfolioRequestLimit,
    base,
    head,
    prCheckJsonOut: prCheckJsonOutPath === null ? null : resolve(effectiveCwd, prCheckJsonOutPath),
    exportBaseline: exportBaseline === null ? null : resolve(effectiveCwd, exportBaseline),
    failOnNew,
    appliedBackups,
  };
}

export function actionOptions(argv: readonly string[], allowed: readonly string[], command: "billing" | "review" | "simulate" | "impact") {
  const options = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]!;
    if (!allowed.includes(flag) || options.has(flag)) {
      throw new Error((command === "billing" ? "BILLING_INVALID_OPTION:" : "INVALID_" + command.toUpperCase() + "_OPTION:") + flag);
    }
    if (flag === "--json" || flag === "--show-hidden" || flag === "--auto" || flag === "--billing-usage") {
      options.set(flag, "true");
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(command.toUpperCase() + "_OPTION_VALUE_REQUIRED:" + flag);
    }
    options.set(flag, value);
  }
  return options;
}
