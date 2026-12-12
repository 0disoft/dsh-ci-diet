import { PR_CHECK_RULES } from "../rules/registry.ts";
import { RULES } from "../rules/index.ts";
import { ConfigFileError } from "./load.ts";

type Rule = typeof PR_CHECK_RULES[number];
export type Severity = "off" | "notice" | "warning" | "error";
export interface Exception { ruleId: Rule; file: string; reason: string; expires: string }
export interface Debt {
  key: string; file: string; ruleId: Rule; ruleVersion: string; count: number; peak: number;
}

function invalid(): never { throw new ConfigFileError("INVALID_PR_POLICY_OR_BASELINE"); }
function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function rule(value: unknown): Rule {
  return PR_CHECK_RULES.find(id => id === value) ?? invalid();
}
function file(value: unknown) {
  if (typeof value !== "string" || !/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(value)) invalid();
  return value;
}

export function prSettings(raw: { policy?: unknown; baseline?: unknown }, today: string) {
  const levels = new Map<Rule, Severity>();
  const exceptions = new Map<string, Exception>();
  const baseline = new Map<string, Debt>();
  if (raw.policy !== undefined) {
    const policy = fields(raw.policy, ["version", "rules", "exceptions"]);
    if (policy.version !== 1) invalid();
    for (const [id, level] of Object.entries(fields(policy.rules, [...PR_CHECK_RULES]))) {
      if (level !== "off" && level !== "notice" && level !== "warning" && level !== "error") invalid();
      levels.set(rule(id), level);
    }
    if (policy.exceptions !== undefined && !Array.isArray(policy.exceptions)) invalid();
    for (const item of policy.exceptions ?? []) {
      const entry = fields(item, ["ruleId", "file", "expires", "reason"]);
      const ruleId = rule(entry.ruleId), path = file(entry.file);
      const { expires, reason } = entry;
      if (typeof expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expires)
        || !Number.isFinite(Date.parse(expires)) || new Date(expires).toISOString().slice(0, 10) !== expires
        || typeof reason !== "string" || !reason.trim() || reason.length > 1000 || exceptions.has(ruleId + path)) invalid();
      exceptions.set(ruleId + path, { ruleId, file: path, expires, reason });
    }
  }
  if (raw.baseline !== undefined) {
    const saved = fields(raw.baseline, ["version", "commit", "entries"]);
    if (saved.version !== 1 || typeof saved.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.commit)
      || !Array.isArray(saved.entries)) invalid();
    for (const item of saved.entries) {
      const row = fields(item, ["key", "ruleId", "ruleVersion", "file", "count", "peak"]);
      const { key, ruleVersion, count, peak } = row;
      if (typeof key !== "string" || !/^sha256:[a-f0-9]{64}$/.test(key) || baseline.has(key)
        || typeof ruleVersion !== "string" || !ruleVersion || typeof count !== "number" || !Number.isSafeInteger(count)
        || typeof peak !== "number" || !Number.isSafeInteger(peak) || count < 0 || peak < Math.max(1, count)) invalid();
      baseline.set(key, { key, ruleId: rule(row.ruleId), file: file(row.file), ruleVersion, count, peak });
    }
  }
  return { levels, baseline, approved: raw.baseline !== undefined,
    expired: [...exceptions.values()].filter(row => row.expires < today),
    decision(id: string, path: string) {
      const exception = exceptions.get(id + path);
      const exempt = exception && exception.expires >= today ? exception : null;
      const configured = levels.get(rule(id));
      return { severity: exempt ? "off" as const : configured ?? "warning" as const, exception: exempt,
        configured: configured !== undefined };
    } };
}

export function ruleVersionOf(id: string) {
  return RULES.find(item => item.id === id)?.version ?? invalid();
}

export function baselineEntry(key: string, ruleId: string, path: string): Debt {
  return { key, ruleId: rule(ruleId), file: path, ruleVersion: ruleVersionOf(ruleId), count: 0, peak: 0 };
}
