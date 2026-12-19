import { GitHubError } from "../../adapters/github/errors.ts";
import type { GhTransport } from "../../adapters/github/transport.ts";
import type { GitHubRepository } from "../../adapters/github/client.ts";
import { isMonthlyUsage, type MonthlyUsage } from "../../shared/monthly-usage.ts";
import { parseUsageDecimal, usageDecimal } from "./decimal.ts";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function amount(value: unknown): bigint | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return null;
  return parseUsageDecimal(String(value));
}

/** Only the current repository's minute-based Actions products, never account allowance or realized savings. */
export async function readMonthlyUsage(repository: GitHubRepository, now: Date,
  transport: Pick<GhTransport, "get">, signal: AbortSignal): Promise<MonthlyUsage> {
  signal.throwIfAborted();
  const collectedAt = now.toISOString();
  const base = { month: collectedAt.slice(0, 7), collectedAt };
  const unavailable = { ...base, status: "unavailable" } as const;
  const owner = repository.full_name.split("/")[0]!;
  const type = repository.owner?.type;
  if ((type !== "User" && type !== "Organization") || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository.full_name)) return unavailable;
  const year = now.getUTCFullYear(), month = now.getUTCMonth() + 1;
  let body: unknown;
  try {
    const response = await transport.get({
      path: "/" + (type === "User" ? "users" : "organizations") + "/" + owner + "/settings/billing/usage/summary",
      query: { product: "Actions", repository: repository.full_name, year: String(year), month: String(month) },
    }, "policyAndFiles");
    signal.throwIfAborted();
    if (response.status !== 200 || /rel="next"/i.test(response.headers.link ?? "")) return unavailable;
    body = response.body;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GitHubError && (error.code === "AUTH_REQUIRED" || error.code === "PERMISSION_DENIED")) {
      return { ...base, status: "permission" };
    }
    return unavailable;
  }
  const identity = type === "User" ? "user" : "organization";
  if (!record(body) || !record(body.timePeriod) || body.timePeriod.year !== year || body.timePeriod.month !== month
    || body.timePeriod.day != null || typeof body[identity] !== "string" || body[identity].toLowerCase() !== owner.toLowerCase()
    || !Array.isArray(body.usageItems)) return unavailable;
  let minutes = 0n, gross = 0n, discount = 0n, net = 0n, count = 0;
  for (const row of body.usageItems) {
    if (!record(row) || typeof row.product !== "string" || typeof row.unitType !== "string") return unavailable;
    if (row.product.toLowerCase() !== "actions" || row.unitType.toLowerCase() !== "minutes") continue;
    const quantity = amount(row.grossQuantity), price = amount(row.grossAmount);
    const reduction = amount(row.discountAmount), charge = amount(row.netAmount);
    if (quantity === null || price === null || reduction === null || charge === null) return unavailable;
    minutes += quantity;
    gross += price;
    discount += reduction;
    net += charge;
    count++;
  }
  if (count === 0) return { ...base, status: "empty" };
  const summary: MonthlyUsage = { ...base, status: "available", minutes: usageDecimal(minutes),
    grossUsd: usageDecimal(gross), discountUsd: usageDecimal(discount), netUsd: usageDecimal(net) };
  return isMonthlyUsage(summary) ? summary : unavailable;
}
