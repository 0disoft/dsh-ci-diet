import { parseUsageTotal, usageDecimal } from "./decimal.ts";

interface Direct {
  repository: string;
  grossUsd: string;
  netUsd: string;
}

/** A single pool for the entire scope. Round cumulative shares so the residual is conserved. */
export function allocateCredit(rows: readonly Direct[], gross: bigint, credit: bigint) {
  const sorted = [...rows].sort((a, b) => a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0);
  if (gross < 0n || credit < 0n || new Set(rows.map(r => r.repository)).size !== rows.length) return null;
  const applied = credit < gross ? credit : gross;
  let used = 0n, allocated = 0n;
  const repositories = [];
  for (const row of sorted) {
    const weight = parseUsageTotal(row.grossUsd);
    if (weight < 0n || used + weight > gross) return null;
    used += weight;
    const share = gross === 0n ? 0n : (used * applied + gross / 2n) / gross;
    const portion = share - allocated;
    allocated = share;
    repositories.push({ repository: row.repository, directNetUsd: row.netUsd, grossUsd: row.grossUsd,
      allocatedCreditUsd: usageDecimal(portion), estimatedNetUsd: usageDecimal(weight - portion) });
  }
  return { method: "proportional-gross" as const, grossUsd: usageDecimal(gross), creditUsd: usageDecimal(credit),
    appliedUsd: usageDecimal(applied), unallocatedUsd: usageDecimal(applied - allocated),
    estimatedNetUsd: usageDecimal(gross - applied), repositories };
}
