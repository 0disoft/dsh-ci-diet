export const MAX_CALL_DEPTH = 9;
export const MAX_CALLED_FILES = 64;
export const MAX_EXPANDED_JOBS = 4096;

/** Only repository-relative call paths have the same commit as the caller. */
export function localWorkflowCallPath(uses: string | null): string | null {
  const match = /^(?:\.|\$)\/(\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)$/.exec(uses ?? "");
  return match?.[1] ?? null;
}
