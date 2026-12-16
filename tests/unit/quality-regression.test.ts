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
import { continuityKey, findingFingerprint } from "../../src/core/analysis/fingerprint.ts";
import { catalog } from "../../src/core/rules/catalog.ts";
test("continuity never replaces exact review identity", () => {
  const row = {ruleId:"CD006" as const,ruleVersion:"1",workflowPath:"ci.yml",identity:{},evidenceRefs:["workflow:ci.yml#jobs.build.steps[1]"],
    message:{titleKey:"a",textKey:"b",params:{job:"build",manager:"npm"}}};
  assert.ok(continuityKey(row));
  assert.notEqual(continuityKey(row),continuityKey({...row,ruleVersion:"2"}));
  assert.notEqual(findingFingerprint({...row,workflowHash:"a"}),findingFingerprint({...row,workflowHash:"b"}));
  assert.equal(new Set(catalog.map(r => r.id)).size,catalog.length);
});

import { portfolioQuality } from "../../src/core/review/portfolio-quality.ts";
test("supplemental retry quality stays advisory even with sufficient evidence", () => {
  const result = portfolioQuality(Array.from({length:30},(_,i)=>({repositoryId:String(i%5),repository:"repo"+i%5,
    ruleId:"CD010",ruleVersion:"0.1.0",verdict:"valid" as const,fingerprint:String(i)})),0,0);
  assert.equal(result.rules.find(r=>r.ruleId==="CD010")?.recommendation,"observe");
});
