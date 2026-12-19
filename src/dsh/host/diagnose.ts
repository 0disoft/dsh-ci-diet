import { GitHubError } from "../../adapters/github/errors.ts";
import type { EngineSettings } from "../../core/config/plugin-settings.ts";
import { collectWorkspaceHistory } from "../../core/history/workspace-sync.ts";
import { PatchStore } from "../../core/patch/store.ts";
import { runStaticScan } from "../../core/scan/scan.ts";
import { lookupGithubRemote } from "../../core/scan/binding.ts";
import { DeadlineExceededError } from "../../core/support/deadline.ts";

/** First visit is a local preview. Only an explicit diagnosis saves data or contacts GitHub. */
export async function diagnoseWorkspace(root: string, stateDir: string, engine: EngineSettings, billing: boolean,
  signal: AbortSignal, preview: boolean, collect = collectWorkspaceHistory) {
  signal.throwIfAborted();
  const now = new Date();
  const scan = runStaticScan({ workspaceRoot: root, stateDir, generatedAt: now.toISOString(),
    enabledRules: engine.enabledRules, maxWorkflowBytes: engine.config.storage.workflowMaxBytes });
  const summary = { workflows: scan.report.coverage.workflowDefinitions.fetched, skipped: scan.skipped.length, findings: scan.report.findings.length };
  const result = (status: string) => ({ ...summary, status });
  if (preview) {
    if (!summary.workflows) return result("empty");
    if (scan.warnings.includes("GITHUB_REMOTE_UNAVAILABLE")) return result("gitUnavailable");
    return result(scan.binding.repositoryId.startsWith("git:") ? "ready" : "local");
  }
  signal.throwIfAborted();
  const store = PatchStore.open(stateDir, engine.config.storage);
  store.saveBinding(scan.binding);
  store.saveReport(scan.report);
  if (!summary.workflows) return result("empty");
  if (!engine.networkEnabled) return result("offline");
  const lookup = lookupGithubRemote(root, { signal });
  signal.throwIfAborted();
  if (lookup.kind === "error") return result("gitUnavailable");
  if (lookup.kind === "none") return result("local");
  const { owner, repository: repo, fullName } = lookup.remote;
  let synced;
  try {
    synced = await collect(root, scan.workflows, {
      owner, repo, stateDir, config: engine.config, now, signal, enabledRules: engine.enabledRules,
      billingUsage: billing, usageCache: store.billing.usage,
      checkpoint: store.syncCheckpoint(root, fullName, engine.config.storage.cacheDays),
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DeadlineExceededError) return result("failed");
    if (!(error instanceof GitHubError)) throw error;
    if (error.code === "GH_NOT_INSTALLED") return result("missing");
    if (error.code === "AUTH_REQUIRED" || error.code === "PERMISSION_DENIED") return result("denied");
    return result("failed");
  }
  signal.throwIfAborted();
  const { binding, history, report } = synced;
  if (!store.saveHistorySnapshot(binding, history, report)) return result("newer");
  return result(history.coverage.history.status === "complete" ? "synced" : "partial");
}
