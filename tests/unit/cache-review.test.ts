import test from "node:test";
import assert from "node:assert/strict";
import { cacheVerdict, pipHints } from "../../src/core/rules/cd009.ts";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
test("cache verdict requires verified data and excludes unknown states from hit rate", () => {
  assert.equal(cacheVerdict(false, 3, 8, 8, 0, 8, 2, 1).reason, "MEASURE_MORE");
  assert.equal(cacheVerdict(true, 3, 8, 7, 0, 0, 2, 1).reductionSeconds, -5);
  assert.equal(cacheVerdict(true, 8, 3, 7, 0, 0, 0, 1).reason, "OBSERVED_GAIN");
  assert.equal(cacheVerdict(true, 8, 3, 7, 0, 7, 0, 1).reason, "LOW_REUSE");
});
test("pip hints only target an unconfigured setup preceding a literal install", () => {
  const yaml = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-python@v5\n      - run: pip install -r requirements.txt\n";
  assert.equal(pipHints(parseWorkflow("ci.yml", yaml)).length, 1);
  assert.equal(pipHints(parseWorkflow("ci.yml", yaml.replace("@v5", "@v5\n        with:\n          cache: pip"))).length, 0);
});

import { matchesCacheTarget } from "../../src/core/rules/cd009.ts";
test("cache reviews exclude untouched jobs and accept matching matrix legs", () => {
  assert.equal(matchesCacheTarget("test-old", ["test"]), false);
  assert.equal(matchesCacheTarget("test:sha256:" + "a".repeat(64), ["test"]), true);
  assert.equal(matchesCacheTarget("lint", ["test"]), false);
});
import { tier } from "../../src/shared/goals.ts";
test("ignore timestamp noise and qualify variable cache totals", () => {
  assert.equal(cacheVerdict(true, 10, 10.01, 7, 0, 0, 0, 1).reason, "NEGLIGIBLE");
  assert.equal(cacheVerdict(true, 10, 14, 8, 0, 0, 0, 1, { lower: -7, upper: 2 }).reason, "INCONCLUSIVE");
  assert.ok(tier("latency","CD004",{criticalShare:0,risk:"standard",patchability:"review-only",seconds:null}) < tier("latency","CD006"));
});

test("cache changes exactly at the percentage or seconds floor remain material", () => {
  const verdict = (before: number, after: number, percent = 5, seconds = 1) =>
    cacheVerdict(true, before, after, 8, 8, 0, 0, 2, { lower: before - after, upper: before - after },
      { seconds, relative: percent / 100 }).reason;
  assert.equal(verdict(100, 107, 7), "OBSERVED_REGRESSION");
  assert.equal(verdict(100, 93, 7), "OBSERVED_GAIN");
  assert.equal(verdict(100, 106.9995, 7), "NEGLIGIBLE");
  assert.equal(verdict(100, 107, 7.001), "NEGLIGIBLE");
  assert.equal(verdict(24, 25.2), "OBSERVED_REGRESSION");
  assert.equal(verdict(24, 25.1995), "NEGLIGIBLE");
  assert.equal(verdict(10, 11.2, 5, 1.2), "OBSERVED_REGRESSION");
  assert.equal(verdict(10, 11.1995, 5, 1.2), "NEGLIGIBLE");
});
