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
  const [whole, fraction = ""] = usd.split(".");
  const micros = BigInt(whole + fraction.padEnd(6, "0"));
  const digits = currency === "KRW" || currency === "JPY" ? 0 : 2;
  const divisor = 1_000_000n * BigInt(rates.USD);
  const units = (micros * BigInt(rates[currency]) * 10n ** BigInt(digits) + divisor / 2n) / divisor;
  const format = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "code" });
  const tiny = units === 0n && micros > 0n;
  const scale = 10n ** BigInt(digits);
  const displayed = tiny ? 1n : units;
  const amount = format.formatToParts(displayed / scale)
    .map(part => part.type === "fraction" ? String(displayed % scale).padStart(digits, "0") : part.value)
    .join("");
  return (tiny ? "< " : "≈ ") + amount;
}

export function rateNote(currency: Currency, locale: string): string {
  if (currency === "USD") return "";
  const rate = (rates[currency] / rates.USD).toLocaleString(locale, { maximumFractionDigits: 6 });
  return "ECB · " + RATE_DATE + " · 1 USD ≈ " + rate + " " + currency;
}
