/** Human-readable metric bases shared with saved reports and CLI output. */
export const RUNNER_COST = {
  free: "public repository at sync, standard GitHub-hosted runners",
  standard: "non-public repository, standard runners at list price, allowance unknown",
  selfHosted: "self-hosted runner infrastructure cost unknown",
  larger: "larger runner rate unavailable",
  uncertain: "repository visibility or runner type unconfirmed",
  mixed: "mixed runner categories, total charge unknown",
} as const;
export type RunnerCost = keyof typeof RUNNER_COST;
