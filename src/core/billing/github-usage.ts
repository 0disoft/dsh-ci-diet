import { createHash } from "node:crypto";
import { parseUsageDecimal } from "./decimal.ts";

export const GITHUB_USAGE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 100_000;
const MAX_COLUMNS = 96;
const REQUIRED_COLUMNS = ["date", "product", "sku", "quantity", "unit_type",
  "gross_amount", "discount_amount", "net_amount", "repository"] as const;

export interface BillingAccount {
  readonly kind: "organization" | "user" | "enterprise";
  readonly name: string;
}

export function billingAccountOf(input: string): BillingAccount | null {
  const match = /^(organization|user|enterprise):([a-z0-9][a-z0-9-]{0,38})$/i.exec(input);
  return match === null ? null : { kind: match[1]!.toLowerCase() as BillingAccount["kind"], name: match[2]!.toLowerCase() };
}

export function billingDayOf(input: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return null;
  const instant = Date.parse(input + "T00:00:00Z");
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === input ? input : null;
}

export function repositorySlug(input: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(input)
    || [".", ".."].includes(input.split("/")[1]!)) return null;
  return input.toLowerCase();
}

export interface UsageRow {
  readonly line: number;
  readonly date: string;
  readonly product: string;
  readonly organization: string;
  readonly repository: string;
  readonly sku: string;
  readonly unit: string;
  readonly quantity: bigint;
  readonly gross: bigint;
  readonly discount: bigint;
  readonly net: bigint;
}

export interface GithubUsage {
  readonly sha256: string;
  readonly rows: readonly UsageRow[];
}

/** RFC 4180-style records with physical line numbers, including quoted newlines. */
function* csvRecords(text: string): Generator<{ line: number; fields: string[] }, void> {
  let fields: string[] = [], field = "";
  let line = 1, rowLine = 1;
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  const put = () => {
    fields.push(field);
    if (fields.length > MAX_COLUMNS) throw new Error("BILLING_CSV_TOO_MANY_COLUMNS");
    field = "";
    state = "start";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (state === "quoted") {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else state = "closed";
      } else {
        field += ch;
        if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line++;
      }
      continue;
    }
    if (ch === ",") { put(); continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      put();
      if (fields.length > 1 || fields[0]!.trim() !== "") yield { line: rowLine, fields };
      fields = [];
      rowLine = ++line;
      continue;
    }
    if (ch === '"' && state === "start") { state = "quoted"; continue; }
    if (ch === '"' || state === "closed") throw new Error("BILLING_CSV_QUOTING at line " + line);
    field += ch;
    state = "plain";
  }
  if (state === "quoted") throw new Error("BILLING_CSV_QUOTING at line " + rowLine);
  if (fields.length > 0 || state !== "start") {
    put();
    if (fields.length > 1 || fields[0]!.trim() !== "") yield { line: rowLine, fields };
  }
}

export function readGithubUsage(bytes: Buffer): GithubUsage {
  if (bytes.length > GITHUB_USAGE_MAX_BYTES) throw new Error("BILLING_CSV_TOO_LARGE");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("BILLING_CSV_NOT_UTF8");
  }
  const records = csvRecords(text);
  const first = records.next();
  const header = first.done ? undefined : first.value.fields.map((field) => field.trim().toLowerCase().replace(/[ -]+/g, "_"));
  if (header === undefined || new Set(header).size !== header.length || !REQUIRED_COLUMNS.every((column) => header.includes(column))) {
    throw new Error("BILLING_CSV_HEADERS");
  }
  const columns = new Map(header.map((name, index) => [name, index]));
  const rows: UsageRow[] = [];
  for (const { line, fields } of records) {
    if (rows.length >= MAX_ROWS) throw new Error("BILLING_CSV_TOO_MANY_ROWS");
    if (fields.length !== header.length) throw new Error("BILLING_CSV_COLUMNS at line " + line);
    const field = (name: string) => fields[columns.get(name) ?? -1]?.trim() ?? "";
    const date = billingDayOf(field("date"));
    if (date === null) throw new Error("BILLING_CSV_DATE at line " + line);
    if (columns.has("currency") && field("currency").toUpperCase() !== "USD") throw new Error("BILLING_CSV_CURRENCY at line " + line);
    const decimal = (name: string) => {
      const value = parseUsageDecimal(field(name));
      if (value === null) throw new Error("BILLING_CSV_NUMBER " + name + " at line " + line);
      return value;
    };
    rows.push({ line, date, product: field("product"), organization: field("organization"), repository: field("repository"),
      sku: field("sku"), unit: field("unit_type"), quantity: decimal("quantity"),
      gross: decimal("gross_amount"), discount: decimal("discount_amount"), net: decimal("net_amount") });
  }
  return { sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"), rows };
}
