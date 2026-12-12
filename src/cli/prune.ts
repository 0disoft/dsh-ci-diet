import { existsSync } from "node:fs";
import { appliedBackupConfirmToken, PatchStore } from "../core/patch/store.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import type { Locale } from "../shared/i18n/index.ts";
import { EXIT_OK, EXIT_USAGE } from "./exit.ts";
import type { Options } from "./options.ts";
import { type CliRuntime } from "./context.ts";

function pruneAppliedBackups(io: CliRuntime, store: PatchStore, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const candidates = store.appliedBackupCandidates();
  const changeIds = candidates.map((candidate) => candidate.changeId);
  const token = appliedBackupConfirmToken(candidates);
  if (options.confirm === null) {
    if (options.json) {
      io.writeOut(JSON.stringify({ candidates, token, automaticPruning: false }, null, 2) + "\n");
      return EXIT_OK;
    }
    if (candidates.length === 0) {
      io.writeOut(t("cli.prune.backups.none") + "\n");
      return EXIT_OK;
    }
    io.writeOut(t("cli.prune.backups.list", { count: candidates.length }) + "\n");
    for (const candidate of candidates) {
      io.writeOut(
        t("cli.prune.backups.item", {
          change: candidate.changeId,
          state: candidate.state,
          workflow: candidate.workflowPath,
          bytes: candidate.bytes,
          path: candidate.backupPath,
        }) + "\n",
      );
    }
    io.writeOut(t("cli.prune.backups.manual") + "\n");
    io.writeOut(t("cli.prune.backups.token", { token }) + "\n");
    return EXIT_OK;
  }
  if (options.confirm !== token) {
    io.writeErr(t("cli.prune.backups.invalidToken") + "\n");
    return EXIT_USAGE;
  }
  const cleanup = store.pruneAppliedBackups(changeIds, options.confirm);
  if (options.json) io.writeOut(JSON.stringify({ removedChangeIds: changeIds, ...cleanup }, null, 2) + "\n");
  else io.writeOut(t("cli.prune.backups.deleted", { count: cleanup.removedBackups, bytes: cleanup.bytesFreed }) + "\n");
  return EXIT_OK;
}

export function pruneCommand(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const stateDir = io.stateDirOf(options);
  if (!existsSync(stateDir)) {
    if (options.appliedBackups) io.writeOut(t("cli.prune.backups.none") + "\n");
    else io.writeOut(t("cli.prune.done", { reports: 0, plans: 0, cache: 0 }) + "\n");
    return EXIT_OK;
  }
  const store = io.openStore(stateDir, locale, options.config.storage);
  if (options.appliedBackups) return pruneAppliedBackups(io, store, options, locale);
  const result = store.prune(io.now(), {
    reportDays: options.config.storage.reportDays,
    planDays: options.config.storage.planDays,
    cacheDays: options.config.storage.cacheDays,
    cacheMaxBytes: options.config.storage.cacheMaxBytes,
  });
  if (options.json) io.writeOut(JSON.stringify(result, null, 2) + "\n");
  else {
    io.writeOut(t("cli.prune.done", {
      reports: result.removedReports,
      plans: result.removedPlans,
      cache: result.removedCacheEntries,
    }) + "\n");
    io.writeOut(t("cli.prune.freed", { bytes: result.bytesFreed }) + "\n");
  }
  const status = store.storageStatus();
  if (status.blocked) io.writeErr(t("error.STORAGE_QUOTA_EXCEEDED") + "\n");
  return EXIT_OK;
}
