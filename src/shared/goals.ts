export const GOALS = ["cost", "latency", "storage", "quick-wins", "reliability"] as const;
export type Goal = typeof GOALS[number];
export function parseGoal(value?: string): Goal {
  if (value === undefined) return "cost";
  const goal = GOALS.find(item => item === value);
  if (!goal) throw new Error("INVALID_GOAL");
  return goal;
}

// Ordinal groups only. Never add scores or compare seconds and bytes.
export function tier(goal: Goal, id: string, priority?: { modeledMicroUsd?: number | null; criticalShare?: number | null; risk: string; patchability: string; seconds: number | null } | null) {
  if (goal === "reliability") return id === "CD010" ? 2 : id === "CD005" ? 1 : 0;
  if (goal === "cost") return priority?.risk === "blocked" ? 0 : priority?.modeledMicroUsd ?? 0;
  if (goal === "storage") return id === "CD008" ? 2 : 0;
  if (goal === "latency") {
    if (priority?.criticalShare != null) return priority.criticalShare > 0 ? 4 + priority.criticalShare : -1;
    return id === "CD004" ? 3 : id === "CD006" ? 2 : id === "CD005" ? 1 : 0;
  }
  if (priority?.risk !== "standard" || priority.patchability !== "eligible") return 0;
  return priority.seconds === null ? 1 : 2;
}
