import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { digestOf } from "../../shared/cdj1.ts";
import { runStaticScan } from "../../core/scan/scan.ts";
import { isPrConcurrencyCandidate } from "../../core/rules/cd001.ts";
import { findingTarget } from "../../core/patch/target.ts";
import type { RuleId } from "../../core/model/domain.ts";

/** Only literal commands; substitutions, heredocs, pipelines and script wrappers stay untouched. */
function commands(source: string): string[][] | null {
  if (source.length > 16_384) return null;
  const out: string[][] = [];
  let words: string[] = [], word = "", quote = "";
  const flushWord = () => { if (word !== "") { words.push(word); word = ""; } };
  const flush = () => { flushWord(); if (words.length > 0) out.push(words); words = []; };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote !== "") {
      if (ch === quote) { quote = ""; continue; }
      if ((quote === '"' && /[$`\\]/.test(ch)) || ch === "\n") return null;
      word += ch; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && word === "") { while (i < source.length && source[i] !== "\n") i += 1; flush(); continue; }
    if (/[$`\\<>|(){}]/.test(ch)) return null;
    if (ch === "&") { if (source[++i] !== "&") return null; flush(); continue; }
    if (ch === ";" || ch === "\n") { if (words[0] === "cd") return null; flush(); continue; }
    if (/\s/.test(ch)) { flushWord(); continue; }
    word += ch;
  }
  if (quote !== "") return null;
  flush(); return out;
}

/** Resolve explicit cd / git -C before a recognized publish command, without executing shell text. */
export function deploymentDirectories(command: string, cwd: string): string[] {
  const parsed = commands(command);
  if (parsed === null) return [];
  let current = cwd;
  const roots = new Set<string>();
  for (const words of parsed) {
    const [head, verb] = words;
    if (head === "cd") {
      if (words.length !== 2 || verb === "-" || verb === "~") return [];
      current = resolve(current, verb!); continue;
    }
    let args = words;
    let root = current;
    if (head === "git" && verb === "-C") {
      if (words[2] === undefined) return [];
      root = resolve(current, words[2]); args = ["git", ...words.slice(3)];
    }
    const publish = args[0] === "git" && args[1] === "push"
      || ["npm", "pnpm", "bun"].includes(args[0] ?? "") && args[1] === "publish"
      || args[0] === "yarn" && (args[1] === "publish" || args[1] === "npm" && args[2] === "publish")
      || args[0] === "wrangler" && args[1] === "deploy"
      || args[0] === "npx" && args[1] === "wrangler" && args[2] === "deploy"
      || ["npm", "pnpm", "bun"].includes(args[0] ?? "") && args[1] === "run" && args[2] === "deploy";
    if (publish && !args.some((a) => ["--dry-run", "-n", "--help", "-h", "--version"].includes(a))) roots.add(root);
    // A preceding arbitrary command could change directory or replace the workflow.
    // Do not pretend that an inspection before that command covers its output.
    if (!publish && head !== "git") return [];
    if (head === "git" && !publish && !["status", "diff", "log", "add", "commit"].includes(verb ?? "")) return [];
  }
  return roots.size <= 4 ? [...roots] : [];
}

export interface PreflightSettings {
  readonly enabled: boolean;
  readonly blocking?: boolean;
  readonly rules: readonly RuleId[];
  readonly maxWorkflowBytes: number;
}

interface Opportunity {
  readonly rule: "CD001" | "CD006";
  readonly workflow: string;
  readonly job?: string;
  readonly step?: number;
}

export function inspectPreflight(cwd: string, settings: PreflightSettings) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", windowsHide: true, timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }).trim();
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
