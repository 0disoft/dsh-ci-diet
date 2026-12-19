import assert from "node:assert/strict";
import { test } from "node:test";
import { convertedUsd, displayCurrency, rateNote } from "../../src/shared/currency.ts";

test("automatic currency follows the UI language and explicit choices take precedence", () => {
  assert.deepEqual(["en", "ko", "zh-Hans", "fr", "es", "hi", "other"].map(locale => displayCurrency(locale)),
    ["USD", "KRW", "CNY", "EUR", "EUR", "INR", "USD"]);
  assert.equal(displayCurrency("ko", "USD"), "USD");
  assert.equal(displayCurrency("ko", "JPY"), "JPY");
  assert.equal(displayCurrency("ko", "invalid"), "KRW");
  assert.equal(rateNote("USD", "ko"), "");
  assert.match(rateNote("KRW", "ko"), /ECB · 2026-12-18 · 1 USD ≈ 1,345/);
});

test("cross rates round once, preserve small positive amounts and avoid false zeros", () => {
  assert.match(convertedUsd("1.070400", "JPY", "en"), /≈ JPY\s173/);
  assert.match(convertedUsd("1.070400", "INR", "hi"), /≈ INR\s98\.81/);
  assert.match(convertedUsd("1.070400", "CNY", "zh-Hans"), /≈ CNY\s7\.18/);
  assert.match(convertedUsd("0.005352", "EUR", "en"), /≈ EUR\s0\.01/);
  assert.match(convertedUsd("0.005351", "EUR", "en"), /< EUR\s0\.01/);
  assert.match(convertedUsd("0.000001", "KRW", "ko"), /< KRW\s1/);
  assert.match(convertedUsd("0.000000", "KRW", "ko"), /≈ KRW\s0/);
  assert.match(convertedUsd("10704000000000000.000000", "EUR", "en"), /10,000,000,000,000,000\.00/);
  for (const bad of ["", "null", "NaN", "1e3", "-1", "1.0000009"]) assert.equal(convertedUsd(bad, "KRW", "ko"), "");
  assert.equal(convertedUsd("1.000000", "USD", "en"), "");
});
