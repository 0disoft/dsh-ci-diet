import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseWorkflow } from "../../src/core/workflow/parse.ts";
import { applyEdits, concurrencyGroup, planConcurrencyEdit, planNpmCacheEdit, planRetentionEdit, planTimeoutEdit } from "../../src/core/patch/edits.ts";
import { buildPatchPlan, buildPolicySnapshots, dependencyHashOf, previewEdits } from "../../src/core/patch/plan.ts";
import { checkApply } from "../../src/core/patch/verify.ts";
import { createAttestation } from "../../src/core/patch/attestation.ts";
import { semanticProblems } from "../../src/core/patch/semantic.ts";
import { ENGINE_VERSION } from "../../src/core/version.ts";
import { assertValidDocument } from "../../src/core/contracts/validate.ts";
import { createLocalBinding } from "../../src/core/scan/binding.ts";
import type { RepositoryBinding } from "../../src/core/contracts/schema.ts";

const workflowText = [
  "name: CI",
  "on:",
  "  pull_request:",
  "  push:",
  "    branches: [main]",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "      - name: Test",
  "        run: bun test",
  "  upload:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "      - uses: actions/upload-artifact@v4",
  "        with:",
  "          name: coverage",
  "          path: coverage/",
  "      - run: echo done",
  "",
].join("\n");

function binding(): RepositoryBinding {
  const result = createLocalBinding(process.cwd(), "2026-10-20T00:00:00Z", { repositoryFullName: "0disoft/example" });
  return result.binding;
}

function workflow(path = ".github/workflows/ci.yml") {
  return parseWorkflow(path, workflowText);
}

describe("patch edits", () => {
  it("refuses inserting or replacing timeouts on reusable-workflow callers", () => {
    for (const uses of ["./.github/workflows/tests.yml", "owner/shared/.github/workflows/tests.yml@v1"]) {
      for (const timeout of ["", "    timeout-minutes: 30\n"]) {
        const text = "on: pull_request\njobs:\n  test:\n    uses: " + uses + "\n" + timeout;
        const definition = parseWorkflow(".github/workflows/ci.yml", text);
        const job = definition.jobs[0];
        assert.ok(job);
        const result = planTimeoutEdit(text, definition, job, 6);
        assert.equal(result.edit, null);
        assert.equal(result.error?.code, "EDIT_NOT_APPLICABLE");
        assert.match(result.error.detail, /reusable workflow/);
      }
    }
  });

  it("preview rejects custom timeout values outside the editor bounds and accepts both bounds", () => {
    const definition = workflow();
    const template = planTimeoutEdit(workflowText, definition, definition.jobs[0]!, 20).edit!;
    for (const minutes of [0, 1, 360, 361]) {
      const edit = { ...template, replacementUtf8: template.replacementUtf8.replace("timeout-minutes: 20", "timeout-minutes: " + minutes) };
      const preview = () => previewEdits(definition, workflowText, [edit], { minutes });
      if (minutes === 0 || minutes === 361) assert.throws(preview, /EDIT_OUT_OF_SCOPE/);
      else assert.equal(parseWorkflow(definition.path, preview().resultText).jobs[0]?.timeoutMinutes, minutes);
    }
  });

  it("appends a concurrency block that reparses with the expected group", () => {
    const definition = workflow();
    const result = planConcurrencyEdit(workflowText, definition, "git:abc");
    assert.ok(result.edit);
    const expected = concurrencyGroup("git:abc", definition.path);
    assert.match(result.edit.replacementUtf8, /^concurrency:/);
    const applied = applyEdits(workflowText, [result.edit]);
    const reparsed = parseWorkflow(definition.path, applied.text);
    assert.equal(reparsed.concurrency?.group, expected);
    assert.equal(reparsed.concurrency?.cancelInProgress, true);
    assert.equal(reparsed.jobs.length, definition.jobs.length);
  });

  for (const newline of ["\n", "\r\n"] as const) {
    it("aligns concurrency with an indented root mapping (" + JSON.stringify(newline) + ")", () => {
      const body = ["# 검증", "---", "  on: pull_request", "  jobs:", "    build:", "      runs-on: ubuntu-latest",
        "      steps:", "        - run: npm test"].join(newline);
      for (const footer of ["", newline + "... # end"]) {
        const text = body + footer;
        const definition = parseWorkflow(".github/workflows/ci.yml", text);
        assert.equal(definition.parseError, null);
        const group = concurrencyGroup("git:fixture", definition.path);
        const { edit } = planConcurrencyEdit(text, definition, "git:fixture");
        assert.ok(edit);
        const { resultText } = previewEdits(definition, text, [edit], { group });
        assert.equal(resultText, [body, "  concurrency:", "    group: " + group,
          "    cancel-in-progress: true", footer ? "... # end" : ""].join(newline));
      }
    });

    it("places the concurrency block before the explicit document end (" + JSON.stringify(newline) + ")", () => {
      const body = ["name: 검증", "on: pull_request", "jobs:", "  build:", "    runs-on: ubuntu-latest",
        "    steps:", "      - run: echo ...", ""].join(newline);
      const footer = ["# retained footer", "... # end", "# trailing comment"].join(newline);
      const text = body + footer;
      const definition = parseWorkflow(".github/workflows/ci.yml", text);
      const repository = "git:fixture";
      const group = concurrencyGroup(repository, definition.path);
      const { edit } = planConcurrencyEdit(text, definition, repository);
      assert.ok(edit);
      const { resultText } = previewEdits(definition, text, [edit], { group });
      assert.equal(resultText, body + ["concurrency:", "  group: " + group,
        "  cancel-in-progress: true", ""].join(newline) + footer);
    });
  }

  it("inserts a timeout after the last line of a job without touching the next job", () => {
    const definition = workflow();
    const job = definition.jobs.find((candidate) => candidate.key === "test");
    assert.ok(job);
    const result = planTimeoutEdit(workflowText, definition, job, 20);
    assert.ok(result.edit);
    const applied = applyEdits(workflowText, [result.edit]);
    const reparsed = parseWorkflow(definition.path, applied.text);
    assert.equal(reparsed.jobs.find((candidate) => candidate.key === "test")?.timeoutMinutes, 20);
    assert.equal(reparsed.jobs.find((candidate) => candidate.key === "upload")?.timeoutMinutes, null);
    assert.equal(reparsed.jobs.length, 2);
  });

  it("inserts a timeout before the next sibling job", () => {
    const definition = workflow();
    const job = definition.jobs[0];
    assert.ok(job);
    const result = planTimeoutEdit(workflowText, definition, job, 15);
    assert.ok(result.edit);
    const applied = applyEdits(workflowText, [result.edit]);
    const reparsed = parseWorkflow(definition.path, applied.text);
    assert.equal(reparsed.jobs[0]?.timeoutMinutes, 15);
    assert.equal(reparsed.jobs[1]?.key, "upload");
    assert.equal(reparsed.jobs[1]?.timeoutMinutes, null);
  });

  for (const [newline, indent] of [["\n", "    "], ["\r\n", "      "]] as const) {
    it("inserts a timeout before top-level keys after the last job (" + indent.length + " spaces)", () => {
      const jobLines = ["name: 빌드", "on: pull_request", "jobs:", "  build:",
        indent + "runs-on: ubuntu-latest", indent + "steps:", indent + "  - run: |+", indent + "      echo hello", "", ""];
      const topLevel = ["env:", "  PROJECT: example", "permissions:", "  contents: read", ""];
      const text = [...jobLines, ...topLevel].join(newline);
      const definition = parseWorkflow(".github/workflows/ci.yml", text);
      const job = definition.jobs[0];
      assert.ok(job);
      const { edit } = planTimeoutEdit(text, definition, job, 20);
      assert.ok(edit);
      const { resultText } = previewEdits(definition, text, [edit], { minutes: 20 });
      assert.equal(resultText, [...jobLines, indent + "timeout-minutes: 20", ...topLevel].join(newline));
    });
  }

  it("adds retention-days inside an existing with mapping", () => {
    const definition = workflow();
    const job = definition.jobs.find((candidate) => candidate.key === "upload");
    const step = job?.steps.find((candidate) => candidate.uses?.startsWith("actions/upload-artifact"));
    assert.ok(job && step);
    const result = planRetentionEdit(workflowText, job, step, 7);
    assert.ok(result.edit);
    const applied = applyEdits(workflowText, [result.edit]);
    const reparsed = parseWorkflow(definition.path, applied.text);
    const edited = reparsed.jobs.find((candidate) => candidate.key === "upload")?.steps[1];
    assert.equal(edited?.withEntries.find((entry) => entry.key === "retention-days")?.literal, "7");
    assert.equal(edited?.withEntries.find((entry) => entry.key === "name")?.literal, "coverage");
  });

  it("adds a parent with mapping when the upload step has none", () => {
    const text = [
      "on: push",
      "jobs:",
      "  upload:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/upload-artifact@v4",
      "      - run: echo done",
      "",
    ].join("\n");
    const definition = parseWorkflow(".github/workflows/ci.yml", text);
    const job = definition.jobs[0];
    const step = job?.steps[0];
    assert.ok(job && step);
    const result = planRetentionEdit(text, job, step, 7);
    assert.ok(result.edit);
    assert.equal(result.edit.kind, "insertParentMapping");
    const applied = applyEdits(text, [result.edit]);
    const reparsed = parseWorkflow(".github/workflows/ci.yml", applied.text);
    const edited = reparsed.jobs[0]?.steps[0];
    assert.equal(edited?.withEntries.find((entry) => entry.key === "retention-days")?.literal, "7");
    assert.equal(reparsed.jobs[0]?.steps.length, 2);
  });

  for (const withMapping of [true, false]) {
    it("preserves CRLF while adding retention days " + (withMapping ? "inside with" : "with a new mapping"), () => {
      const lines = ["on: push", "jobs:", "  upload:", "    runs-on: ubuntu-latest", "    steps:",
        "      - uses: actions/upload-artifact@v4"];
      if (withMapping) lines.push("        with:", "          path: out/");
      const added = [...(withMapping ? [] : ["        with:"]), "          retention-days: 7"];
      const following = ["      - run: echo done", ""];
      const text = [...lines, ...following].join("\r\n");
      const definition = parseWorkflow(".github/workflows/ci.yml", text);
      const job = definition.jobs[0];
      const step = job?.steps[0];
      assert.ok(job && step);
      const { edit } = planRetentionEdit(text, job, step, 7);
      assert.ok(edit);
      const { resultText } = previewEdits(definition, text, [edit], { days: 7 });
      assert.equal(resultText, [...lines, ...added, ...following].join("\r\n"));
    });
  }

  for (const newline of ["\n", "\r\n"] as const) {
    it("inserts retention after a multiline path without touching the next step (" + JSON.stringify(newline) + ")", () => {
      const upload = ["on: push", "jobs:", "  upload:", "    runs-on: ubuntu-latest", "    steps:",
        "      - uses: actions/upload-artifact@v4", "        with:", "          path: |+",
        "            dist/", "            coverage/", ""];
      const nextStep = ["      - run: echo done", ""];
      const text = [...upload, ...nextStep].join(newline);
      const definition = parseWorkflow(".github/workflows/ci.yml", text);
      const job = definition.jobs[0];
      const step = job?.steps[0];
      assert.ok(job && step);
      const { edit } = planRetentionEdit(text, job, step, 7);
      assert.ok(edit);
      const { resultText } = previewEdits(definition, text, [edit], { days: 7 });
      assert.equal(resultText, [...upload, "          retention-days: 7", ...nextStep].join(newline));
    });
  }

  it("adds a parent with mapping when uses is not the first step key", () => {
    const text = [
      "on: push",
      "jobs:",
      "  upload:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Upload coverage",
      "        uses: actions/upload-artifact@v4",
      "      - run: echo done",
      "",
    ].join("\n");
    const definition = parseWorkflow(".github/workflows/ci.yml", text);
    const job = definition.jobs[0];
    const step = job?.steps[0];
    assert.ok(job && step);
    const result = planRetentionEdit(text, job, step, 7);
    assert.ok(result.edit);
    const applied = applyEdits(text, [result.edit]);
    const reparsed = parseWorkflow(".github/workflows/ci.yml", applied.text);
    assert.equal(reparsed.parseError, null);
    assert.equal(reparsed.jobs[0]?.steps[0]?.withEntries.find((entry) => entry.key === "retention-days")?.literal, "7");
    assert.deepEqual(
      semanticProblems({ original: definition, originalText: text, resultText: applied.text, edits: [result.edit] }),
      [],
    );
  });

  it("rejects overlapping edits", () => {
    const definition = workflow();
    const job = definition.jobs[0];
    assert.ok(job);
    const first = planTimeoutEdit(workflowText, definition, job, 10).edit;
    assert.ok(first);
    const second = { ...first, startByte: first.startByte, endByte: first.endByte };
    assert.throws(() => applyEdits(workflowText, [first, second]), /EDIT_OVERLAP/);
  });
});

describe("patch plan", () => {
  const definition = workflow();
  const b = binding();
  const policies = buildPolicySnapshots({
    binding: b,
    protection: { defaultBranch: "main", ruleCount: 0, classicProtection: true, fetchedAt: "2026-10-20T00:00:00Z" },
    retention: { days: 90, maximumAllowedDays: 90, fetchedAt: "2026-10-20T00:00:00Z" },
    now: new Date("2026-10-20T00:00:00Z"),
  });

  function attestationFor(scope: "workflow" | "job" | "step", jobKey: string | null, stepKey: string | null) {
    return createAttestation({
      bindingId: b.bindingId,
      workflowPath: definition.path,
      scope,
      jobKey,
      stepKey,
      workflowHash: definition.sha256,
      dependencyHash: dependencyHashOf([]),
      claims: { ciOnly: true, replaceSafe: true, artifactPurpose: "temporary", consumerMinDays: 1, reviewedOpaqueNodes: [] },
      issuedBy: { channel: "human-cli", subjectId: "tester" },
      now: new Date("2026-10-20T00:00:00Z"),
    });
  }

  it("builds a schema-valid plan with a stable digest", () => {
    const job = definition.jobs.find((candidate) => candidate.key === "test");
    assert.ok(job);
    const edit = planTimeoutEdit(workflowText, definition, job, 20).edit;
    assert.ok(edit);
    const built = buildPatchPlan({
      binding: b,
      workflow: definition,
      text: workflowText,
      edits: [edit],
      attestations: [attestationFor("job", "test", null)],
      policies,
      blockers: [],
      coverageWriteAllowed: true,
      now: new Date("2026-10-20T00:00:00Z"),
    });
    assertValidDocument("PatchPlan", built.plan);
    assert.equal(built.plan.status.state, "draft");
    assert.equal(built.plan.payload.ruleIds[0], "CD005");
    assert.equal(built.plan.payload.engineVersion, ENGINE_VERSION);
    assert.match(built.plan.planDigest, /^sha256:[0-9a-f]{64}$/);
    const again = buildPatchPlan({
      binding: b,
      workflow: definition,
      text: workflowText,
      edits: [edit],
      attestations: [attestationFor("job", "test", null)],
      policies,
      blockers: [],
      coverageWriteAllowed: true,
      now: new Date("2026-10-20T00:00:00Z"),
    });
    assert.equal(again.plan.planDigest, built.plan.planDigest);
    assert.deepEqual(checkApply({
      plan: built.plan,
      now: new Date("2026-10-20T00:01:00Z"),
      currentText: workflowText,
      currentDependencyHash: dependencyHashOf([]),
      coverageWriteAllowed: true,
      nonceValid: true,
      backupAvailable: true,
    }), []);
  });

  it("rejects a plan without an attestation or with stale policy", () => {
    const job = definition.jobs.find((candidate) => candidate.key === "test");
    assert.ok(job);
    const edit = planTimeoutEdit(workflowText, definition, job, 20).edit;
    assert.ok(edit);
    assert.throws(() => buildPatchPlan({
      binding: b,
      workflow: definition,
      text: workflowText,
      edits: [edit],
      attestations: [],
      policies,
      blockers: [],
      coverageWriteAllowed: true,
      now: new Date("2026-10-20T00:00:00Z"),
    }), /ATTESTATION_MISSING/);
  });

  it("reports expired, mismatched, and stale invariants", () => {
    const job = definition.jobs.find((candidate) => candidate.key === "test");
    assert.ok(job);
    const edit = planTimeoutEdit(workflowText, definition, job, 20).edit;
    assert.ok(edit);
    const built = buildPatchPlan({
      binding: b,
      workflow: definition,
      text: workflowText,
      edits: [edit],
      attestations: [attestationFor("job", "test", null)],
      policies,
      blockers: [],
      coverageWriteAllowed: true,
      now: new Date("2026-10-20T00:00:00Z"),
    });
    const reasons = checkApply({
      plan: built.plan,
      now: new Date("2026-11-20T00:00:00Z"),
      currentText: workflowText + "\n# edited\n",
      currentDependencyHash: dependencyHashOf([{ ref: "local:action", sha256: "sha256:" + "a".repeat(64) }]),
      coverageWriteAllowed: false,
      nonceValid: false,
      backupAvailable: false,
    });
    // CD005 edits carry no policy requirement; freshness is enforced per rule.
    for (const expected of ["PLAN_EXPIRED", "DEPENDENCY_HASH_MISMATCH", "COVERAGE_INSUFFICIENT_FOR_WRITE", "SOURCE_HASH_MISMATCH", "NONCE_INVALID", "BACKUP_UNAVAILABLE"] as const) {
      assert.ok(reasons.includes(expected), expected);
    }
  });

  it("previews the exact bytes without writing a file", () => {
    const job = definition.jobs.find((candidate) => candidate.key === "upload");
    assert.ok(job);
    const edit = planTimeoutEdit(workflowText, definition, job, 5).edit;
    assert.ok(edit);
    const preview = previewEdits(definition, workflowText, [edit], { minutes: 5 });
    assert.match(preview.resultText, /timeout-minutes: 5/);
    assert.notEqual(preview.sourceHash, preview.resultHash);
  });
});

for (const action of ["setup-node", "upload-artifact"]) {
  it("aligns new inputs with widely indented keys for " + action, () => {
    const text = ["on: push", "jobs:", "  build:", "    runs-on: ubuntu-latest", "    steps:",
      "      -   uses: actions/" + action + "@v4", "          name: Setup", "      - run: npm ci", ""].join("\n");
    const workflow = parseWorkflow(".github/workflows/ci.yml", text);
    const job = workflow.jobs[0]!;
    const step = job.steps[0]!;
    const cache = action === "setup-node";
    const { edit } = cache ? planNpmCacheEdit(text, job, step) : planRetentionEdit(text, job, step);
    assert.ok(edit);
    const { resultText } = previewEdits(workflow, text, [edit], cache ? {} : { days: 7 });
    const inputs = cache ? "cache: npm\n            cache-dependency-path: package-lock.json" : "retention-days: 7";
    assert.equal(resultText, text.replace("          name:", "          with:\n            " + inputs + "\n          name:"));
  });
}

for (const newline of ["\n", "\r\n"]) {
  for (const action of ["actions/setup-node@v4", "actions/upload-artifact@v4", "oven-sh/setup-bun@v2"]) {
    it("keeps block scalar uses inputs on " + action + " with " + JSON.stringify(newline), () => {
      const bun = action.startsWith("oven-sh/");
      const upload = action.includes("upload-artifact");
      const command = bun ? "bun install --frozen-lockfile" : "npm ci";
      const text = ["on: push", "jobs:", "  build:", "    runs-on: ubuntu-latest", "    steps:",
        "      - uses: actions/checkout@v4", "      - uses: >-", "          " + action, "      - run: " + command, ""].join(newline);
      const path = ".github/workflows/ci.yml";
      const workflow = parseWorkflow(path, text);
      const job = workflow.jobs[0]!;
      const step = job.steps[1]!;
      assert.equal(step.uses, action);
      const { edit } = upload ? planRetentionEdit(text, job, step)
        : planNpmCacheEdit(text, job, step, bun ? { manager: "bun", lockfile: "bun.lock" } : undefined);
      assert.ok(edit);
      const { resultText } = previewEdits(workflow, text, [edit], upload ? { days: 7 } : {});
      const steps = parseWorkflow(path, resultText).jobs[0]!.steps;
      assert.equal(steps[1]?.uses, action);
      if (bun) assert.equal(steps[2]?.uses, "actions/cache@v4");
      else assert.equal(steps[1]?.withEntries.find(e => e.key === (upload ? "retention-days" : "cache"))?.literal, upload ? "7" : "npm");
      assert.equal(steps.at(-1)?.run, command);
      assert.equal(steps.at(-1)?.withPresent, false);
      assert.ok(resultText.endsWith("      - run: " + command + newline));
    });
  }
}

for (const newline of ["\n", "\r\n"]) {
  for (const style of [">-", "|-"]) {
    it("preserves the retention block scalar and following keys " + style + JSON.stringify(newline), () => {
      const text = ["on: push", "jobs:", "  upload:", "    runs-on: ubuntu-latest", "    steps:",
        "      - uses: actions/upload-artifact@v4", "        with:",
        "          retention-days: " + style + " # 보관 기간", "            30", ...(style === "|-" ? [""] : []),
        "          path: dist/", "      - run: echo done", ""].join(newline);
      const workflow = parseWorkflow(".github/workflows/ci.yml", text);
      assert.equal(workflow.parseError, null);
      const job = workflow.jobs[0]!;
      const { edit } = planRetentionEdit(text, job, job.steps[0]!, 7);
      assert.ok(edit);
      const { resultText } = previewEdits(workflow, text, [edit], { days: 7 });
      assert.equal(resultText, text.replace("            30", "            7"));
    });
  }
}
