import assert from "node:assert/strict";
import { test } from "node:test";
import { PR_CHECK_RULES } from "../../src/core/analysis/pr-check.ts";
import { DEFAULT_CONFIG } from "../../src/core/data/default-config.ts";
import { RULE_IDS } from "../../src/core/model/domain.ts";
import { PATCH_RULES, policyKindForRule } from "../../src/core/patch/eligibility.ts";
import { DEFAULT_ENABLED_RULES, HISTORY_RULES, RULES } from "../../src/core/rules/index.ts";
import { collectionNeeds } from "../../src/core/rules/registry.ts";

test("registered implementations and capabilities match the published rule sets", () => {
  assert.deepEqual(RULES.map(rule => rule.id), RULE_IDS);
  assert.deepEqual(DEFAULT_ENABLED_RULES, ["CD001", "CD002", "CD004", "CD006", "CD008"]);
  assert.deepEqual(HISTORY_RULES, ["CD001", "CD002", "CD003", "CD005"]);
  assert.deepEqual(PR_CHECK_RULES, ["CD004", "CD006", "CD008"]);
  assert.deepEqual(PATCH_RULES, DEFAULT_CONFIG.apply.allowedRules);
  assert.deepEqual(PATCH_RULES.map(policyKindForRule), ["protection", null, null, "retention"]);
});

test("history collection requests only the additional evidence enabled rules need", () => {
  for (const id of RULE_IDS) {
    assert.deepEqual(collectionNeeds([id]), {
      wantsChangedFiles: id === "CD003",
      wantsProtection: id === "CD001" || id === "CD003",
      wantsRetention: id === "CD008",
    }, id);
  }
  assert.deepEqual(collectionNeeds(DEFAULT_ENABLED_RULES), {
    wantsChangedFiles: false, wantsProtection: true, wantsRetention: true,
  });
});

import { RULE_METADATA } from "../../src/core/rules/registry.ts";
import { ruleVersionOf } from "../../src/core/config/pr-policy.ts";
for (const rule of RULES) {
  test(rule.id + " exposes an independent detection version and consistent patch policy", () => {
    const spec = RULE_METADATA[rule.id];
    assert.equal(rule.version, spec.version);
    if (spec.pr) assert.equal(ruleVersionOf(rule.id), rule.version);
    if (spec.patch) assert.match(spec.patch.version, /^\d+\.\d+\.\d+$/);
  });
}
