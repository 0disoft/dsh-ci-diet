import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PricingSnapshot } from "../contracts/schema.ts";
import { assertValidDocument } from "../contracts/validate.ts";
import { loadPricingSnapshot, PRICING_SNAPSHOT } from "./index.ts";

function instant(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) throw new Error("INVALID_PRICE_DATE");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== (value.length === 20 ? value.slice(0, -1) + ".000Z" : value)) throw new Error("INVALID_PRICE_DATE");
  return time;
}

/** Validate the entire local catalog before selecting a single immutable model for a report. */
export function selectPricing(json: string, at: string): PricingSnapshot {
  const entries: unknown = JSON.parse(json);
  if (!Array.isArray(entries) || !entries.length) throw new Error("INVALID_PRICE_CATALOG");
  const ids = new Set<string>([PRICING_SNAPSHOT.pricingSnapshotId]);
  let lastEnd = -Infinity;
  const time = instant(at);
  let selected = PRICING_SNAPSHOT;
  for (const entry of entries) {
    const from = instant(entry?.from), to = instant(entry?.to);
    if (to <= from || from < lastEnd) throw new Error("INVALID_PRICE_WINDOW");
    lastEnd = to;
    assertValidDocument("PricingSnapshot", entry.snapshot);
    const snapshot = loadPricingSnapshot(JSON.stringify(entry.snapshot));
    const source = new URL(snapshot.sourceUrl);
    const skus = new Set(snapshot.rows.map(row => row.sku));
    if (source.protocol !== "https:" || source.hostname !== "docs.github.com" || source.username || source.password
      || ids.has(snapshot.pricingSnapshotId) || snapshot.rows.length !== skus.size
      || PRICING_SNAPSHOT.rows.some(row => !skus.has(row.sku))
      || snapshot.rows.some(row => !snapshot.sourceRefs.includes(row.evidenceRef))) throw new Error("INVALID_PRICE_SNAPSHOT");
    ids.add(snapshot.pricingSnapshotId);
    if (from <= time && time < to) selected = snapshot;
  }
  return selected;
}

export function pricingAt(stateDir: string, at: string): PricingSnapshot {
  const file = join(stateDir, "pricing-catalog.json");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return PRICING_SNAPSHOT;
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error("INVALID_PRICE_CATALOG");
  return selectPricing(readFileSync(file, "utf8"), at);
}
