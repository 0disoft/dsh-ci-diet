import { RULE_IDS } from "../model/domain.ts";
import { RULE_METADATA } from "./registry.ts";

// The v2 report enumeration is frozen. Supplemental rows use a separate envelope.
export const supplemental = {
  CD010: { id: "CD010", version: "0.1.0", source: "history", patch: false },
  CD009: { id: "CD009", version: "0.2.0", source: "measurement", patch: false },
} as const;
export type Advisory = keyof typeof supplemental;
export function isAdvisory(id: string): id is Advisory {
  return Object.hasOwn(supplemental, id);
}
export const catalog = [
  ...RULE_IDS.map((id) => ({ id, ...RULE_METADATA[id], contract: "report-v2" })),
  ...Object.values(supplemental).map((rule) => ({ ...rule, contract: "advisory-v1" })),
];
