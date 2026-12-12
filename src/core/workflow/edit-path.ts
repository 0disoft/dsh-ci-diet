import type { ByteEdit } from "../contracts/schema.ts";

const stepSuffix = { cache: ".with.cache", bun: ".bun-cache", retention: ".with.retention-days" } as const;
type StepEdit = keyof typeof stepSuffix;

export function stepKey(index: number | string): string {
  return "steps[" + index + "]";
}

export function stepEditPath(job: string, index: number, kind: StepEdit): string {
  return "jobs." + job + "." + stepKey(index) + stepSuffix[kind];
}

export function jobKeyOf(edit: ByteEdit): string | undefined {
  return /^jobs\.([^.]+)\./.exec(edit.semanticPath)?.[1];
}

// Scope checks use the prefix and preserve the exact digits in the attested step key.
// Result checks also require the entire suffix to match the edit kind.
export function stepIndexOf(edit: ByteEdit, kind?: StepEdit): string | undefined {
  const prefix = /^jobs\.[^.]+\.steps\[(\d+)\]/.exec(edit.semanticPath);
  if (!prefix || (kind && edit.semanticPath.slice(prefix[0].length) !== stepSuffix[kind])) return undefined;
  return prefix[1];
}

export function isBunCachePath(edit: ByteEdit): boolean {
  return edit.semanticPath.endsWith(stepSuffix.bun);
}
