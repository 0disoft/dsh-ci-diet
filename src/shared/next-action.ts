type Axis = { status: string };
interface ActionContext {
  coverage: { workflowDefinitions: Axis; history: Axis };
  mode: "static" | "history" | "quality";
  network: boolean;
  findings: number;
}

export function nextAction({ coverage, mode, network, findings }: ActionContext) {
  if (coverage.workflowDefinitions.status !== "complete") return network ? "ci-diet diagnose" : "ci-diet scan --json";
  if (findings) return "ci-diet review list";
  if (mode === "static") return network ? "ci-diet analyze --network" : "ci-diet report --report static";
  if (network && coverage.history.status !== "complete") return "ci-diet doctor --network";
  return "ci-diet report --report history";
}
