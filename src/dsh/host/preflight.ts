import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { matchDeployment, PREFLIGHT_RULES } from "../../shared/deployment.ts";
import { digestOf } from "../../shared/cdj1.ts";
import { runStaticScan } from "../../core/scan/scan.ts";
import { isPrConcurrencyCandidate } from "../../core/rules/cd001.ts";
import { findingTarget } from "../../core/patch/target.ts";
import type { RuleId } from "../../core/model/domain.ts";

export function deploymentDirectories(command: string, cwd: string): string[] {
  return matchDeployment(command, cwd, resolve);
}

export interface PreflightSettings {
  readonly enabled: boolean;
  readonly blocking?: boolean;
  readonly rules: readonly RuleId[];
  readonly maxWorkflowBytes: number;
}

interface Opportunity {
  readonly rule: typeof PREFLIGHT_RULES[number];
  readonly workflow: string;
  readonly job?: string;
  readonly step?: number;
}

export function inspectPreflight(cwd: string, settings: PreflightSettings) {
  const output = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true, timeout: 2000, stdio: ["ignore", "pipe", "pipe"] });
  const root = output.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
  const directory = join(root, ".github", "workflows");
  if (existsSync(directory) && readdirSync(directory).length > 32) throw new Error("preflight workflow budget exceeded");
  const scan = runStaticScan({ workspaceRoot: root, enabledRules: settings.rules.includes("CD006") ? ["CD006"] : [],
    maxWorkflowBytes: Math.min(settings.maxWorkflowBytes || 524288, 524288), maxTotalBytes: 2 * 1024 * 1024 });
  const opportunities: Opportunity[] = [];
  const cacheIds: string[] = [];
  for (const finding of scan.report.findings) {
    const target = findingTarget(finding);
    if (finding.ruleId !== "CD006" || target?.jobKey == null || target.stepIndex === null) continue;
    opportunities.push({ rule: "CD006", workflow: finding.workflowPath, job: target.jobKey, step: target.stepIndex });
    cacheIds.push(finding.findingId);
  }
  const prWorkflows = settings.rules.includes("CD001") ? scan.workflows.filter(isPrConcurrencyCandidate) : [];
  for (const workflow of prWorkflows) opportunities.push({ rule: "CD001", workflow: workflow.path });
  const fingerprint = digestOf({ cacheIds, prWorkflows: prWorkflows.map((workflow) => [workflow.path, workflow.sha256]) });
  return { root: scan.binding.workspaceRoot, opportunities, fingerprint };
}

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "ci-diet-preflight": { readonly kind: "ci-diet-preflight"; readonly form: "notice"; readonly summary: string };
  }
}

type Notice = NonNullable<ToolExecutionResult["additionalContexts"]>[number];

/** Applies only to deployment commands admitted by the host's ordinary policies. */
export function registerPreflight(ctx: Context, settings: () => PreflightSettings, notice: (blocking: boolean) => string): void {
  const seen = new WeakMap<object, Map<string, string>>();
  const advisory = new WeakMap<ToolExecution["token"], string>();
  ctx.on("tools/pre-execute", async (exec, next) => {
    const decision = await next();
    if (decision.kind !== "allow" || exec.name !== "bash" || exec.agent === undefined || exec.signal.aborted) return decision;
    const args = exec.arguments as { command?: unknown; workdir?: unknown } | null;
    if (typeof args?.command !== "string") return decision;
    const definition = ctx.tools.get("bash", exec.agent);
    const parameters = definition?.parameters as { properties?: Record<string, unknown> } | undefined;
    if (parameters?.properties?.workdir === undefined) return decision;
    try {
      const config = settings();
      if (!config.enabled) return decision;
      const service = ctx.get("workingDirectory") as { get(session: unknown): string } | undefined;
      const base = service?.get(exec.agent.session);
      const cwd = typeof args.workdir === "string" && isAbsolute(args.workdir) ? args.workdir
        : base === undefined ? null : resolve(base, typeof args.workdir === "string" ? args.workdir : ".");
      if (cwd === null) return decision;
      const notices = [];
      const previous = new Map(seen.get(exec.agent));
      const blocking = config.blocking === true;
      for (const directory of deploymentDirectories(args.command, cwd)) {
        const report = inspectPreflight(directory, config);
        const fingerprint = (blocking ? "block:" : "advise:") + report.fingerprint;
        if (report.opportunities.length === 0 || previous.get(report.root) === fingerprint) continue;
        if (previous.size >= 64) previous.delete(previous.keys().next().value!);
        previous.set(report.root, fingerprint);
        notices.push({ cwd: report.root, opportunities: report.opportunities.slice(0, 8), total: report.opportunities.length });
      }
      if (exec.signal.aborted || notices.length === 0) return decision;
      const text = notice(blocking) + "\n" + JSON.stringify(notices);
      seen.set(exec.agent, previous);
      if (blocking) return { kind: "deny", reason: text };
      advisory.set(exec.token, text);
      return decision;
    } catch {
      // Inspection failures must never lock users out of deploying.
      return decision;
    }
  });
  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const decision = await next();
    const text = advisory.get(exec.token);
    advisory.delete(exec.token);
    if (text === undefined || exec.signal.aborted) return decision;
    const context: Notice = { id: randomUUID() as Notice["id"], role: "user",
      source: { kind: "ci-diet-preflight", form: "notice", summary: notice(false) },
      content: [{ type: "text", text }] };
    return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), context] };
  });
}
