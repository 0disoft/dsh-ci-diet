type Axis = { status: string };
export function nextAction(coverage: { workflowDefinitions: Axis; history: Axis }, network: boolean, findings: number) {
  if (coverage.workflowDefinitions.status !== "complete") return network ? "ci-diet diagnose" : "ci-diet scan --json";
  if (findings) return "ci-diet review list";
  if (!network) return "ci-diet analyze --network";
  return coverage.history.status !== "complete" ? "ci-diet doctor --network" : "ci-diet report";
}
