const PLACES = 18;
const UNIT = 10n ** BigInt(PLACES);

/** CSV decimals and modeled microdollar rates share an exact fixed-point scale. */
export function parseUsageDecimal(text: string): bigint | null {
  return parseDecimal(text, 30);
}

/** Up to 100,000 CSV rows can add five integer digits to a serialized total. */
export function parseUsageTotal(text: string): bigint {
  const value = parseDecimal(text, 35);
  if (value === null) throw new Error("INVALID_USAGE_TOTAL");
  return value;
}

function parseDecimal(text: string, maxIntegerDigits: number): bigint | null {
  if (text.length > 64) return null;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d{1,2}))?$/i.exec(text);
  if (match === null) return null;
  const whole = match[2]!, fraction = match[3] ?? "";
  if (whole.length === 0 && fraction.length === 0) return null;
  const digits = (whole + fraction).replace(/^0+/, "").replace(/0+$/, "");
  if (digits === "") return 0n;
  const trailingZeros = (whole + fraction).length - (whole + fraction).replace(/0+$/, "").length;
  const exponent = Number(match[4] ?? 0) - fraction.length + trailingZeros;
  if (exponent < -PLACES || digits.length + exponent > maxIntegerDigits) return null;
  const value = BigInt(digits) * (10n ** BigInt(PLACES + exponent));
  return match[1] === "-" ? -value : value;
}

export function usageDecimal(value: bigint): string {
  const magnitude = value < 0n ? -value : value;
  const whole = magnitude / UNIT;
  const fraction = (magnitude % UNIT).toString().padStart(PLACES, "0").replace(/0+$/, "");
  return (value < 0n ? "-" : "") + whole.toString() + (fraction === "" ? "" : "." + fraction);
}

export function wholeMinutes(value: number): bigint {
  return BigInt(value) * UNIT;
}

export function costAtRate(minutes: number, rateMicroUsd: number): string {
  return usageDecimal(BigInt(minutes) * BigInt(rateMicroUsd) * (UNIT / 1_000_000n));
}
