import type { AppliedChange } from "../contracts/schema.ts";
import type { PatchStore } from "../patch/store.ts";
import { withDeadline } from "../support/deadline.ts";
import { StoreCorruptionError } from "../support/store-files.ts";
import type { ChangeEffect } from "./change-effect.ts";
import { suggestChangeSamples, type SelectedRunIds } from "./change-samples.ts";

export function workspaceSamples(store: Pick<PatchStore, "readHistoryEvidence">, change: AppliedChange,
  bindingId: string, selected?: SelectedRunIds) {
  let evidence;
  try {
    evidence = store.readHistoryEvidence(bindingId);
  } catch (error) {
    // Only explicit run IDs allow measurement without the stored history.
    if (!selected || !(error instanceof StoreCorruptionError)) throw error;
    evidence = null;
  }
  return suggestChangeSamples(change, evidence?.history ?? null, { historyReportId: evidence?.report.reportId, selected });
}

export async function measureWorkspaceChange(change: AppliedChange, options: {
  signal?: AbortSignal;
  collect(signal: AbortSignal): Promise<ChangeEffect>;
  readCurrent(): AppliedChange | null;
  publish(effect: ChangeEffect): void;
}) {
  const deadline = withDeadline(options.signal, 120_000, "measure");
  try {
    const effect = await options.collect(deadline.signal);
    options.signal?.throwIfAborted();
    const current = options.readCurrent();
    if (current?.state !== "APPLIED" || current.planDigest !== change.planDigest
      || current.updatedAt !== change.updatedAt) throw new Error("CHANGE_CHANGED_DURING_COLLECTION");
    options.publish(effect);
    return effect;
  } finally {
    deadline.dispose();
  }
}
