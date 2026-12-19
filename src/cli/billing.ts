import { parseUsageDecimal } from "../core/billing/decimal.ts";
import { reconcilePortfolio } from "../core/billing/portfolio.ts";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { billingAccountOf, GITHUB_USAGE_MAX_BYTES, readGithubUsage, repositorySlug } from "../core/billing/github-usage.ts";
import { reconcileGithubUsage } from "../core/billing/reconcile.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { PatchStore } from "../core/patch/store.ts";
import type { HistoryEvidence } from "../core/report/store.ts";
import { lookupGithubRemote } from "../core/scan/binding.ts";
import { actionOptions } from "./options.ts";
import { type CliContext, writeCommandError, writeNewOutput, workspacePaths } from "./context.ts";

const HELP = [
  "Usage: ci-diet billing reconcile --usage <csv> --account <organization|user|enterprise>:<slug>",
  "       --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--repository <owner/repo>] [--report <id>]",
  "       [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "       ci-diet billing portfolio --collection <id> [--previous <id>] [--included-usd <period-credit>] --usage <csv> --account <kind:slug>",
  "       [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "       ci-diet billing report --id <reconciliation-id> [--cwd <path>] [--state-dir <path>] [--out <json>]",
  "",
  "Dates are inclusive UTC days. Reconciliation and report retrieval run offline.",
].join("\n") + "\n";

const COMMON = ["--cwd", "--state-dir", "--out"];
const RECONCILE = [...COMMON, "--usage", "--account", "--from", "--to", "--repository", "--report"];

function readCsv(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("BILLING_CSV_FILE_REQUIRED");
    if (stat.size > GITHUB_USAGE_MAX_BYTES) throw new Error("BILLING_CSV_TOO_LARGE");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error("BILLING_CSV_CHANGED");
      offset += read;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0 || fstatSync(fd).mtimeMs !== stat.mtimeMs) {
      throw new Error("BILLING_CSV_CHANGED");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function findHistory(reader: PatchStore, root: string, reportId: string | undefined, selectedRepository: string | null):
  { repository: string; evidence: HistoryEvidence | null } {
  if (reportId !== undefined) {
    const report = reader.readReport(reportId);
    const candidate = report === null ? undefined
      : reader.historyCandidates(report.bindingId).find((entry) => entry.reportId === reportId);
    const evidence = report === null || candidate === undefined ? null : reader.readRetainedHistoryEvidence(report.bindingId, candidate);
    if (evidence === null) throw new Error("BILLING_HISTORY_REPORT_NOT_FOUND");
    if (realpathSync.native(evidence.binding.workspaceRoot) !== root) throw new Error("BILLING_REPORT_WORKSPACE_MISMATCH");
    const repository = evidence.binding.repositoryFullName.toLowerCase();
    if (selectedRepository !== null && selectedRepository !== repository) throw new Error("BILLING_MODEL_SCOPE_MISMATCH");
    return { repository, evidence };
  }
  const binding = reader.reports.findReportBindingByRoot(root);
  const bound = binding !== null && !binding.repositoryId.startsWith("local:") ? binding.repositoryFullName.toLowerCase() : null;
  const origin = selectedRepository === null ? lookupGithubRemote(root) : null;
  const repository = selectedRepository ?? (origin?.kind === "github" ? origin.remote.fullName.toLowerCase() : bound);
  if (repository === null) throw new Error("BILLING_REPOSITORY_REQUIRED:--repository");
  const evidence = binding !== null && repository === bound ? reader.readHistoryEvidence(binding.bindingId) : null;
  return { repository, evidence };
}

export function billingCommand(argv: readonly string[], context: CliContext): number {
  try {
    if (argv.includes("--help") || argv.includes("-h")) { context.stdout.write(HELP); return 0; }
    const action = argv[0];
    if (action !== "reconcile" && action !== "report" && action !== "portfolio") throw new Error("BILLING_ACTION_REQUIRED");
    const allowed = action === "reconcile" ? RECONCILE : action === "portfolio"
      ? [...COMMON, "--usage", "--account", "--collection", "--previous", "--included-usd"] : [...COMMON, "--id"];
    const options = actionOptions(argv, allowed, "billing");
    const { root, stateDir } = workspacePaths(context, options);
    const reader = new PatchStore(stateDir, DEFAULT_CONFIG.storage);
    let result;
    if (action === "report") {
      const id = options.get("--id");
      if (id === undefined) throw new Error("BILLING_RECONCILIATION_ID_REQUIRED");
      result = reader.billing.read(id);
      if (result === null) throw new Error("BILLING_RECONCILIATION_NOT_FOUND");
    } else if (action === "portfolio") {
      const account = billingAccountOf(options.get("--account") ?? "");
      const file = options.get("--usage"), id = options.get("--collection"), previous = options.get("--previous");
      if (!account || !file || !id) throw new Error("BILLING_USAGE_ACCOUNT_AND_COLLECTION_REQUIRED");
      const load = (key: string) => {
        const collection = reader.portfolio.read(key);
        if (!collection) throw new Error("PORTFOLIO_COLLECTION_NOT_FOUND");
        return collection;
      };
      const usage = readGithubUsage(readCsv(resolve(root, file)));
      const credit = options.get("--included-usd");
      const included = credit === undefined ? undefined : parseUsageDecimal(credit);
      if (included === null || (included !== undefined && included < 0n)) throw new Error("BILLING_INVALID_INCLUDED_USD");
      const reconciled = reconcilePortfolio(reader, usage, account, load(id), previous ? load(previous) : undefined, included);
      result = PatchStore.open(stateDir, DEFAULT_CONFIG.storage).billing.save(reconciled);
    } else {
      const file = options.get("--usage"), from = options.get("--from"), to = options.get("--to");
      const account = billingAccountOf(options.get("--account") ?? "");
      if (file === undefined || from === undefined || to === undefined || account === null) throw new Error("BILLING_USAGE_ACCOUNT_AND_DATES_REQUIRED");
      const selectedRepository = repositorySlug(options.get("--repository") ?? "");
      if (selectedRepository === null && options.has("--repository")) throw new Error("BILLING_REPOSITORY");
      const { repository, evidence } = findHistory(reader, root, options.get("--report"), selectedRepository);
      const usage = readGithubUsage(readCsv(resolve(root, file)));
      const reconciled = reconcileGithubUsage(usage, { account, repository, from, to }, evidence);
      result = PatchStore.open(stateDir, DEFAULT_CONFIG.storage).billing.save(reconciled);
    }
    const output = JSON.stringify(result, null, 2) + "\n";
    writeNewOutput(context, root, options.get("--out"), output, 0o600);
    return 0;
  } catch (error) {
    writeCommandError(context, error);
    return 1;
  }
}
