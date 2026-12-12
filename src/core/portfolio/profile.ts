import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sha256Hex } from "../../shared/cdj1.ts";
import { ConfigFileError, mergeConfig } from "../config/load.ts";
import type { Config } from "../contracts/schema.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import { RULE_IDS, type RuleId } from "../model/domain.ts";
import { DEFAULT_ENABLED_RULES } from "../rules/index.ts";
import { historyWindowKey, type HistoryWindow } from "../history/window.ts";

export const MAX_PORTFOLIO_CHECKOUTS = 200;
const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_TOTAL_REQUESTS = 100_000;
const MAX_REPOSITORY_CONCURRENCY = 8;

export interface PortfolioProfile {
  readonly paths: readonly string[];
  readonly config: Config;
  readonly rules: readonly RuleId[];
  readonly quality: boolean;
  readonly repositoryConcurrency: number;
  readonly totalMaxRequests: number;
}

export function portfolioProfile(input: {
  readonly paths: readonly string[];
  readonly config: Config;
  readonly rules?: readonly RuleId[];
  readonly quality?: boolean;
  readonly repositoryConcurrency?: number;
  readonly totalMaxRequests?: number;
}): PortfolioProfile {
  const paths = [...new Set(input.paths.map((path) => resolve(path)))];
  if (paths.length < 1 || paths.length > MAX_PORTFOLIO_CHECKOUTS) throw new Error("PORTFOLIO_CHECKOUT_LIMIT");
  const repositoryConcurrency = input.repositoryConcurrency ?? 3;
  const totalMaxRequests = input.totalMaxRequests ?? Math.min(MAX_TOTAL_REQUESTS, paths.length * input.config.history.maxRequests);
  if (!Number.isSafeInteger(repositoryConcurrency) || repositoryConcurrency < 1 || repositoryConcurrency > MAX_REPOSITORY_CONCURRENCY) {
    throw new Error("PORTFOLIO_INVALID_REPOSITORY_CONCURRENCY");
  }
  if (!Number.isSafeInteger(totalMaxRequests) || totalMaxRequests < 1 || totalMaxRequests > MAX_TOTAL_REQUESTS) {
    throw new Error("PORTFOLIO_INVALID_TOTAL_MAX_REQUESTS");
  }
  const enabled = input.rules ?? DEFAULT_ENABLED_RULES;
  return { paths, config: input.config, rules: RULE_IDS.filter((rule) => enabled.includes(rule)), quality: input.quality ?? false,
    repositoryConcurrency, totalMaxRequests };
}

export function loadPortfolioProfile(path: string, config: Config): PortfolioProfile {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) throw new Error("PROFILE_FILE_TOO_LARGE_OR_NOT_REGULAR");
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("PROFILE_OBJECT_REQUIRED");
    const { version, checkouts, history, rules, quality, repositoryConcurrency, totalMaxRequests, ...unknown } = value as Record<string, unknown>;
    if (version !== 1 || Object.keys(unknown).length > 0 || !Array.isArray(checkouts)
      || checkouts.length < 1 || checkouts.length > MAX_PORTFOLIO_CHECKOUTS
      || checkouts.some((entry) => typeof entry !== "string" || entry.trim() === "" || entry.includes("\0"))
      || (history !== undefined && (history === null || typeof history !== "object" || Array.isArray(history)))
      || (rules !== undefined && (!Array.isArray(rules) || rules.some((rule) => !RULE_IDS.includes(rule))))
      || (quality !== undefined && typeof quality !== "boolean")
      || (repositoryConcurrency !== undefined && typeof repositoryConcurrency !== "number")
      || (totalMaxRequests !== undefined && typeof totalMaxRequests !== "number")) throw new Error("INVALID_PROFILE_FIELDS");
    const merged = history === undefined ? config : mergeConfig(config, { history });
    assertValidDocument("Config", merged);
    return portfolioProfile({ paths: checkouts.map((entry) => resolve(dirname(path), entry)), config: merged,
      rules: rules as RuleId[] | undefined, quality, repositoryConcurrency, totalMaxRequests });
  } catch (error) {
    throw new ConfigFileError("PORTFOLIO_PROFILE_INVALID: " + path + ": " + (error instanceof Error ? error.message : String(error)));
  }
}

export const COLLECTION_ID = /^pc_[0-9a-f]{32}$/;

export function collectionId(profile: PortfolioProfile, window: HistoryWindow): string {
  // A canonical fixed window and the effective collection settings identify one journal.
  const { config, ...values } = profile;
  const stableConfig = { history: config.history, workflowMaxBytes: config.storage.workflowMaxBytes, billing: config.billing ?? null };
  return "pc_" + sha256Hex(JSON.stringify([stableConfig, values, historyWindowKey(window)])).slice(0, 32);
}

export function previousPortfolioWindow(window: HistoryWindow): HistoryWindow {
  const from = Date.parse(window.from), to = Date.parse(window.to);
  return { from: new Date(from - (to - from) - 1000).toISOString(), to: new Date(from - 1000).toISOString() };
}
