/** Only repository-relative call paths have the same commit as the caller. */
export function localWorkflowCallPath(uses: string | null): string | null {
  const match = /^(?:\.|\$)\/(\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)$/.exec(uses ?? "");
  return match?.[1] ?? null;
}
