/** Domain vocabulary shared by the analysis pipeline and the frozen contracts. */

export const RULE_IDS = ["CD001", "CD002", "CD003", "CD004", "CD005", "CD006", "CD008"] as const;
export type RuleId = (typeof RULE_IDS)[number];

export type AxisName =
  | "history"
  | "workflowDefinitions"
  | "changedFiles"
  | "protectionRules"
  | "retentionPolicy";

export const AXIS_NAMES: readonly AxisName[] = [
  "history",
  "workflowDefinitions",
  "changedFiles",
  "protectionRules",
  "retentionPolicy",
];

export type DimensionStatus = "complete" | "partial" | "unavailable";

export type CoverageLevel = "full" | "subset" | "degrade" | "skip";
