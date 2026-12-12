import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { rootIdentityHash } from "../core/scan/binding.ts";
import { prepareWorkspacePlan, savePreparedPlan } from "../core/patch/workspace-plan.ts";
import { renderEditDiff } from "../core/patch/diff.ts";
import { sourceHashOf } from "../core/patch/plan.ts";
import { claimsFromTokens, isPatchRule } from "../core/patch/eligibility.ts";
import { approvePlan, approvalConfirmation } from "../core/patch/approval.ts";
import { applyPlan, resolveWorkflowFile, revertChange } from "../core/patch/apply.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import type { Locale } from "../shared/i18n/index.ts";
import { EXIT_OK, EXIT_USAGE, EXIT_INCOMPLETE, EXIT_INVARIANT, EXIT_NONCE, EXIT_BACKUP } from "./exit.ts";
import type { Options } from "./options.ts";
import { UsageError } from "./options.ts";
import { type CliRuntime } from "./context.ts";

export async function planCommand(io: CliRuntime, options: Options, locale: Locale): Promise<number> {
  const t = createTranslator(locale);
  const rule = options.rule;
  if (rule === null || !isPatchRule(rule)) {
    io.writeErr(t("cli.plan.ruleRequired") + "\n");
    return EXIT_USAGE;
  }
  const stateDir = io.stateDirOf(options);
  if (rule !== "CD006" && !existsSync(stateDir)) {
    io.writeErr(t("cli.plan.syncRequired") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(stateDir, locale, options.config.storage);
  const requested = prepareWorkspacePlan(store, {
    root: realpathSync.native(options.cwd),
    config: options.config,
    rule,
    workflowPath: options.workflow,
    jobKey: options.job,
    stepIndex: options.step,
    minutes: options.minutes,
    claims: claimsFromTokens(options.claims),
    evidenceRef: "cli:plan:" + rule,
    issuedBy: { channel: "human-cli", subjectId: options.subject },
    now: io.now(),
  });
  if (!requested.ok) {
    switch (requested.blocker) {
      case "REPORT_REQUIRED":
      case "HISTORY_REQUIRED":
        io.writeErr(t("cli.plan.syncRequired") + "\n");
        return EXIT_USAGE;
      case "WORKFLOW_REQUIRED":
        throw new UsageError("MISSING_VALUE:--workflow");
      case "WORKFLOW_NOT_FOUND":
        throw new UsageError("INVALID_VALUE:--workflow");
      case "WORKFLOW_TOO_LARGE":
        io.writeErr(t("cli.plan.workflowTooLarge") + "\n");
        return EXIT_USAGE;
      case "WORKFLOW_UNSUPPORTED":
        io.writeErr(t("cli.plan.unsupported") + "\n");
        return EXIT_USAGE;
      case "EXISTING_CONCURRENCY":
        io.writeErr(t("cli.plan.existingConcurrency") + "\n");
        return EXIT_USAGE;
      case "JOB_REQUIRED":
        io.writeErr(t("cli.plan.jobRequired") + "\n");
        return EXIT_USAGE;
      case "STEP_REQUIRED":
        io.writeErr(t("cli.plan.stepRequired") + "\n");
        return EXIT_USAGE;
      case "RULE_NOT_ALLOWED":
        io.writeErr(t("cli.plan.ruleNotAllowed", { rule }) + "\n");
        return EXIT_USAGE;
      case "TARGET_REJECTED":
      case "NOT_ELIGIBLE":
        io.writeErr((requested.reasons.includes("FINDING_NOT_FOUND")
          ? t("cli.plan.notTarget", { rule, target: options.job ?? "workflow" })
          : t("cli.plan.notEligible", { rule })) + "\n");
        for (const reason of requested.reasons) io.writeErr("  - " + reason + "\n");
        if (requested.reasons.includes("WORKFLOW_HASH_MISMATCH")) io.writeErr(t("cli.plan.staleEvidence") + "\n");
        return EXIT_INCOMPLETE;
      default:
        io.writeErr((requested.reasons[0] ?? requested.blocker) + "\n");
        return EXIT_INCOMPLETE;
    }
  }
  const plan = savePreparedPlan(store, requested);
  const { binding, workflowPath, text } = requested;

  const lines: string[] = [];
  lines.push(t("cli.plan.created", { plan: plan.planId, workflow: workflowPath, rule }));
  lines.push(t("cli.plan.target", { path: join(binding.workspaceRoot, workflowPath) }));
  lines.push(t("cli.plan.diff"));
  for (const diffLine of renderEditDiff(text, plan.payload.edits)) {
    const marker = diffLine.kind === "removed" ? "- " : diffLine.kind === "added" ? "+ " : "  ";
    lines.push(marker + diffLine.text);
  }
  lines.push(t("cli.plan.digest", { digest: plan.planDigest }));
  lines.push(t("cli.plan.confirm", { confirmation: approvalConfirmation(plan) }));
  lines.push(t("cli.plan.next", { plan: plan.planId }));
  if (options.out !== null) lines.push(t("cli.scan.written", { path: resolve(io.context.cwd, options.out) }));
  io.reportText(JSON.stringify(plan, null, 2) + "\n", options, lines);
  return EXIT_OK;
}

export function approveCommand(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  if (options.plan === null || options.confirm === null) {
    io.writeErr(t("cli.approve.usage") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  const result = approvePlan({
    store,
    planId: options.plan,
    confirmation: options.confirm,
    subjectId: options.subject,
    channel: "human-cli",
    approvalTtlSeconds: options.config.apply.approvalTtlSeconds,
    now: io.now(),
  });
  for (const warning of result.warnings ?? []) io.writeErr(warning + "\n");
  const lines: string[] = [];
  lines.push(t("cli.approve.done", { plan: result.plan.planId }));
  if (options.out !== null) lines.push(t("cli.scan.written", { path: resolve(io.context.cwd, options.out) }));
  io.reportText(JSON.stringify(result.plan, null, 2) + "\n", options, lines);
  return EXIT_OK;
}

export async function applyCommand(io: CliRuntime, options: Options, locale: Locale): Promise<number> {
  const t = createTranslator(locale);
  if (options.plan === null) {
    io.writeErr(t("cli.apply.usage") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  const result = await applyPlan({
    store,
    planId: options.plan,
    now: io.now(),
    subjectId: options.subject,
    approvalTtlSeconds: options.config.apply.approvalTtlSeconds,
    policyMaxAgeSeconds: options.config.apply.policyMaxAgeSeconds,
    allowedRules: options.config.apply.allowedRules,
    ...(io.context.signal !== undefined ? { signal: io.context.signal } : {}),
  });
  for (const warning of result.warnings ?? []) io.writeErr(warning + "\n");
  const lines: string[] = [];
  if (result.state === "applied") {
    lines.push(t("cli.apply.done", { change: result.change?.changeId ?? "", workflow: result.change?.workflowPath ?? "" }));
  } else {
    lines.push(t("cli.apply.refused", { reasons: result.reasons.join(", ") }));
  }
  io.reportText(JSON.stringify({ state: result.state, reasons: result.reasons, change: result.change }, null, 2) + "\n", options, lines);
  if (result.state === "applied") return EXIT_OK;
  if (result.reasons.includes("NONCE_INVALID")) return EXIT_NONCE;
  if (result.reasons.includes("BACKUP_UNAVAILABLE")) return EXIT_BACKUP;
  return EXIT_INCOMPLETE;
}

export async function revertCommand(io: CliRuntime, options: Options, locale: Locale): Promise<number> {
  const t = createTranslator(locale);
  if (options.change === null) {
    io.writeErr(t("cli.revert.usage") + "\n");
    return EXIT_USAGE;
  }
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  const result = await revertChange({
    store,
    changeId: options.change,
    now: io.now(),
    ...(io.context.signal !== undefined ? { signal: io.context.signal } : {}),
  });
  for (const warning of result.warnings ?? []) io.writeErr(warning + "\n");
  const lines: string[] = [];
  if (result.state === "REVERTED") lines.push(t("cli.revert.done", { change: options.change }));
  else lines.push(t("cli.revert.refused", { state: result.state, reason: result.reason ?? "" }));
  io.reportText(JSON.stringify(result, null, 2) + "\n", options, lines);
  if (result.state === "REVERTED") return EXIT_OK;
  if (result.state === "RECOVERY_REQUIRED") return EXIT_INVARIANT;
  return EXIT_INCOMPLETE;
}

export function showChanged(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  const changes = store.listChanges();
  const lines: string[] = [];
  if (changes.length === 0) {
    lines.push(t("cli.list.empty"));
  } else {
    for (const change of changes) {
      lines.push(t("cli.list.item", {
        change: change.changeId,
        state: change.state,
        workflow: change.workflowPath,
        at: change.updatedAt,
      }));
    }
  }
  io.reportText(JSON.stringify(changes, null, 2) + "\n", options, lines);
  return EXIT_OK;
}

export function plansList(io: CliRuntime, options: Options, locale: Locale): number {
  const t = createTranslator(locale);
  const store = io.openStore(io.stateDirOf(options), locale, options.config.storage);
  if (options.plan !== null) {
    const stored = store.readPlan(options.plan);
    if (stored === null) {
      io.writeErr(t("cli.plan.notFound", { plan: options.plan }) + "\n");
      return EXIT_USAGE;
    }
    const payload = stored.plan.payload;
    const lines: string[] = [];
    lines.push(t("cli.plan.created", { plan: stored.plan.planId, workflow: payload.workflowPath, rule: payload.ruleIds.join(", ") }));
    lines.push(t("cli.plan.digest", { digest: stored.plan.planDigest }));
    const binding = store.readBinding(payload.bindingId);
    let source: string | null = null;
    if (binding !== null) {
      try {
        if (rootIdentityHash(binding.workspaceRoot) === binding.rootIdentityHash) {
          const file = resolveWorkflowFile(binding, payload.workflowPath);
          if (lstatSync(file).isFile()) source = readFileSync(file, "utf8");
        }
      } catch {
        source = null;
      }
    }
    if (source === null) {
      lines.push(t("cli.plan.diffUnavailable"));
      io.reportText(JSON.stringify(stored.plan, null, 2) + "\n", options, lines);
      return EXIT_INCOMPLETE;
    } else if (sourceHashOf(source) !== payload.sourceHash) {
      lines.push(t("cli.plan.sourceChanged"));
      io.reportText(JSON.stringify(stored.plan, null, 2) + "\n", options, lines);
      return EXIT_INCOMPLETE;
    } else {
      lines.push(t("cli.plan.target", { path: join(binding?.workspaceRoot ?? "", payload.workflowPath) }));
      lines.push(t("cli.plan.diff"));
      for (const diffLine of renderEditDiff(source, payload.edits)) {
        const marker = diffLine.kind === "removed" ? "- " : diffLine.kind === "added" ? "+ " : "  ";
        lines.push(marker + diffLine.text);
      }
    }
    io.reportText(JSON.stringify(stored.plan, null, 2) + "\n", options, lines);
    return EXIT_OK;
  }
  const plans = store.listPlans().map((entry) => ({
    planId: entry.plan.planId,
    state: entry.plan.status.state,
    workflowPath: entry.plan.payload.workflowPath,
    ruleIds: entry.plan.payload.ruleIds,
    createdAt: entry.plan.payload.createdAt,
    expiresAt: entry.plan.payload.expiresAt,
  }));
  const lines: string[] = [];
  if (plans.length === 0) lines.push(t("cli.list.empty"));
  else {
    for (const plan of plans) {
      lines.push(t("cli.list.plan", { plan: plan.planId, state: plan.state, workflow: plan.workflowPath, at: plan.createdAt }));
    }
  }
  io.reportText(JSON.stringify(plans, null, 2) + "\n", options, lines);
  return EXIT_OK;
}
