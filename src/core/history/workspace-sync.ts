import { pricingAt } from "../data/pricing-catalog.ts";
import type { RuleId } from "../model/domain.ts";
import { createLocalBinding } from "../scan/binding.ts";
import { DEFAULT_ENABLED_RULES } from "../rules/index.ts";
import { buildHistoryReport } from "../analysis/report.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";
import { syncRepositoryHistory, type SyncOptions } from "./sync.ts";

export async function collectWorkspaceHistory(workspaceRoot: string, workflows: readonly WorkflowDefinition[],
  options: Omit<SyncOptions, "enabledRules"> & { readonly stateDir?: string; readonly enabledRules?: readonly RuleId[]; readonly reviewQuality?: boolean }, generatedAt = options.now.toISOString()) {
  const pricingSnapshot = options.stateDir ? pricingAt(options.stateDir, options.window?.to ?? options.now.toISOString()) : undefined;
  const synced = await syncRepositoryHistory(options.reviewQuality === true
    ? { ...options, enabledRules: [...new Set([...(options.enabledRules ?? DEFAULT_ENABLED_RULES), "CD003"])] }
    : options);
  options.signal?.throwIfAborted();
  const history = { ...synced.history, requestBudget: synced.budget.snapshot() };
  const { binding } = createLocalBinding(workspaceRoot, generatedAt, { repositoryFullName: history.repositoryFullName });
  const { report } = buildHistoryReport({ pricingSnapshot, binding, workflows, history, config: options.config, generatedAt,
    enabledRules: options.enabledRules });
  return { synced, binding, history, report };
}
