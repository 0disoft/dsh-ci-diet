// ECB reference units per EUR scaled by 10,000. Update together with the date.
// https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html
export const RATE_DATE = "2026-12-18";
const rates = { USD: 10704, KRW: 14397400, EUR: 10000, CNY: 71757, INR: 988130, JPY: 1728700 };
export type Currency = keyof typeof rates;
export type CurrencyChoice = "auto" | Currency;
export const CURRENCY_CHOICES: readonly CurrencyChoice[] = ["auto", "USD", "KRW", "EUR", "CNY", "INR", "JPY"];

export function isCurrencyChoice(value: unknown): value is CurrencyChoice {
  return CURRENCY_CHOICES.some(choice => choice === value);
}

const defaults = new Map<string, Currency>([
  ["ko", "KRW"], ["zh-Hans", "CNY"], ["hi", "INR"], ["fr", "EUR"], ["es", "EUR"],
]);

export function displayCurrency(locale: string, choice: unknown = "auto"): Currency {
  return isCurrencyChoice(choice) && choice !== "auto" ? choice : defaults.get(locale) ?? "USD";
}

/** Display only. Keep all six USD decimals until rounding the target minor units. */
export function convertedUsd(usd: string, currency: Currency, locale: string): string {
  if (currency === "USD" || !/^\d{1,18}(?:\.\d{1,6})?$/.test(usd)) return "";
  return convertedUsageUsd(usd, currency, locale);
}

/** CSV totals can be signed and contain 35 integer digits and 18 decimals. Round only after conversion. */
export function convertedUsageUsd(usd: string, currency: Currency, locale: string): string {
  if (currency === "USD" || !/^-?\d{1,35}(?:\.\d{1,18})?$/.test(usd)) return "";
  const [whole, fraction = ""] = usd.replace(/^-/, "").split(".");
  const amountUnits = BigInt(whole + fraction);
  const digits = currency === "KRW" || currency === "JPY" ? 0 : 2;
  const divisor = 10n ** BigInt(fraction.length) * BigInt(rates.USD);
  const units = (amountUnits * BigInt(rates[currency]) * 10n ** BigInt(digits) + divisor / 2n) / divisor;
  const format = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "code" });
  const tiny = units === 0n && amountUnits > 0n;
  const scale = 10n ** BigInt(digits);
  const displayed = tiny ? 1n : units;
  const negative = usd.startsWith("-") && amountUnits !== 0n;
  const integer = displayed / scale;
  // Negative zero preserves the locale's sign placement for sub-unit amounts.
  const signed = negative ? (integer === 0n ? -0 : -integer) : integer;
  const amount = format.formatToParts(signed)
    .map(part => part.type === "fraction" ? String(displayed % scale).padStart(digits, "0") : part.value)
    .join("");
  return (tiny ? (negative ? "> " : "< ") : "≈ ") + amount;
}

export function rateNote(currency: Currency, locale: string): string {
  if (currency === "USD") return "";
  const rate = (rates[currency] / rates.USD).toLocaleString(locale, { maximumFractionDigits: 6 });
  return "ECB · " + RATE_DATE + " · 1 USD ≈ " + rate + " " + currency;
}
