import test from "node:test";
import assert from "node:assert/strict";
import { diverseSamples } from "../../src/core/analysis/change-samples.ts";
import { emptyVerdicts, qualitySummary } from "../../src/core/review/quality-policy.ts";
test("zero observed errors does not mean a zero upper bound", () => {
  assert.equal(qualitySummary(emptyVerdicts()).interval95, null);
  const summary = qualitySummary({ ...emptyVerdicts(), valid: 30, deferred: 30 });
  assert.ok(summary.interval95!.upper > 0.1);
  assert.equal(summary.undecidedShare, 0.5);
});
test("distinct timing commits span the sample window without selecting on duration", () => {
  const runs = Array.from({ length: 60 }, (_, id) => ({ id, headSha: String(Math.floor(id / 2)), attempt: 1, conclusion: "success", createdAt: "" }));
  const picked = diverseSamples(runs);
  assert.equal(new Set(picked.map(r => r.headSha)).size, 20);
  assert.equal(picked[0]?.id, 0);
  assert.equal(picked.at(-1)?.id, 58);
});
