#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const { values } = parseArgs({ options: { tarball: { type: "string" }, evidence: { type: "string" }, offline: { type: "boolean" } } });
const repository = fileURLToPath(new URL("..", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const version = readJson(join(repository, "package.json")).version;
const scratch = mkdtempSync(join(tmpdir(), "ci-diet-package-"));
const installation = join(scratch, "installed package");
const checkout = join(scratch, "checkout with spaces");
const state = join(scratch, "state");
const env = { ...process.env, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
const checks = [];

function run(command, args, cwd, expected = 0) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 90_000, windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, command + " " + args.join(" ") + "\n" + result.stderr + result.stdout);
  return result.stdout;
}

const npmCli = [process.env.npm_execpath, join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")]
  .find((entry) => entry && /[/\\]npm-cli\.js$/.test(entry) && existsSync(entry));
function npm(args, cwd, code) {
  if (npmCli !== undefined) return run(process.execPath, [npmCli, ...args], cwd, code);
  if (process.platform === "win32") throw new Error("Run the Windows package smoke through npm run smoke:package");
  return run("npm", args, cwd, code);
}

function packArchive() {
  const result = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], repository));
  // npm 10 and 11 return an array. npm 12 keys the result by package name.
  const entry = Array.isArray(result) ? result[0] : result["dsh-ci-diet"];
  assert.equal(entry?.name, "dsh-ci-diet");
  assert.equal(entry.version, version);
  return join(scratch, entry.filename);
}

try {
  const archive = values.tarball ? resolve(values.tarball) : packArchive();
  mkdirSync(installation);
  writeFileSync(join(installation, "package.json"), JSON.stringify({
    name: "ci-diet-installed-fixture", private: true, scripts: { fixture: "ci-diet" },
  }));
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", ...(values.offline ? ["--offline"] : []), archive], installation);
  const pkg = join(installation, "node_modules", "dsh-ci-diet");
  const manifest = readJson(join(pkg, "package.json"));
  assert.equal(manifest.version, version);
  assert.equal(manifest.icon, "./icon.svg");
  assert.equal(readFileSync(join(pkg, manifest.icon), "utf8"), readFileSync(join(repository, "icon.svg"), "utf8"));
  const installedRequire = createRequire(join(installation, "package.json"));
  assert.ok(existsSync(installedRequire.resolve("dsh-ci-diet/client")));
  assert.ok(existsSync(installedRequire.resolve("dsh-ci-diet")));
  assert.ok(existsSync(join(pkg, "cordis.patch.yml")));
  const bin = join(installation, "node_modules", ".bin", "ci-diet");
  const cli = (args, code = 0) => process.platform === "win32"
    ? npm(["run", "--silent", "fixture", "--", ...args], installation, code) : run(bin, args, checkout, code);
  const runCi = (args, code) => cli([...args, "--cwd", checkout, "--state-dir", state], code);
  const json = (args, code) => JSON.parse(runCi(args, code));

  const requirePkg = createRequire(join(pkg, "package.json"));
  const Ajv = requirePkg("ajv/dist/2020").default;
  const ajv = new Ajv({ strict: false, allowUnionTypes: true });
  requirePkg("ajv-formats").default(ajv);
  const data = installedRequire("dsh-ci-diet/contracts/ci-diet.schema.json");
  ajv.addSchema(data);
  const contract = installedRequire("dsh-ci-diet/contracts/output-v1.schema.json");
  const baseline = readJson(join(repository, "scripts/output-baseline.json"));
  const hash = schema => createHash("sha256").update(JSON.stringify(schema)).digest("hex");
  assert.equal(hash(contract), baseline.output, "Review changes to the v1 output schema");
  assert.equal(hash(data), baseline.data, "Review changes to the v1 data schema");
  assert.deepEqual(contract["x-exit-codes"], baseline.exitCodes);
  checks.push("output schemas and exit map match " + baseline.version);
  ajv.addKeyword("x-exit-codes");
  const validate = ajv.compile(contract);
  const validateOutput = (value, kind, view) => {
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    assert.equal(value.kind, kind);
    assert.equal(value.view, view);
    return value.data;
  };
  const noPrivate = (value) => {
    const serialized = JSON.stringify(value);
    for (const marker of ["sensitive-fixture", "private-branch", "private-ref", "private-runner", "private-step", checkout]) {
      assert.ok(!serialized.includes(marker), "summary contained " + marker);
    }
  };
  const importBuilt = (path) => import(pathToFileURL(join(pkg, "dist", path)).href);
  const exits = await importBuilt("cli/exit.js");
  assert.deepEqual(contract["x-exit-codes"], {
    success: exits.EXIT_OK, usageOrFailure: exits.EXIT_USAGE, invalidSchema: exits.EXIT_SCHEMA, incomplete: exits.EXIT_INCOMPLETE,
    policyOrRecovery: exits.EXIT_INVARIANT, invalidApproval: exits.EXIT_NONCE, backupUnavailable: exits.EXIT_BACKUP,
    storageQuota: exits.EXIT_STORAGE, cancelled: exits.EXIT_CANCELLED,
  });
  checks.push("installed CLI, plugin and schema entrypoints");

  const workflowPath = ".github/workflows/sensitive-fixture.yml";
  mkdirSync(join(checkout, ".github/workflows"), { recursive: true });
  assert.equal(cli(["--version"]).trim(), "ci-diet " + version);
  const git = (args) => run("git", args, checkout).trim();
  const commit = (message) => git(["-c", "user.name=CI Diet", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message]);
  git(["init", "--quiet"]);
  writeFileSync(join(checkout, "package.json"), "{}\n");
  writeFileSync(join(checkout, "package-lock.json"), '{"lockfileVersion":3}\n');
  git(["add", "package.json", "package-lock.json"]);
  commit("Base fixture");
  const base = git(["rev-parse", "HEAD"]);
  const workflowFile = join(checkout, workflowPath);
  const before = [
    "name: sensitive-fixture", "on: push", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:",
    "      - uses: actions/checkout@v4", "      - uses: actions/setup-node@v4", "      - run: npm ci", "",
  ].join("\n");
  writeFileSync(workflowFile, before);
  git(["add", workflowPath]);
  commit("Candidate workflow");

  const doctor = json(["doctor", "--json"]);
  assert.equal(doctor.checks.find(check => check.name === "auth")?.status, "unchecked");
  assert.equal(doctor.checks.find(check => check.name === "reports")?.detail, "none");
  const scanned = validateOutput(json(["scan", "--rules", "CD006", "--contract", "v1"]), "report", "full");
  assert.equal(json(["doctor", "--json"]).checks.find(check => check.name === "reports")?.detail, "static");
  assert.equal(json(["review", "list", "--json"]).reports[0].findings[0].priority.reason, "unquantified");
  assert.equal(json(["review", "dashboard", "--json"]).counts.candidates, 1);
  assert.equal(json(["review", "list", "--goal", "quick-wins", "--json"]).reports[0].findings[0].ruleId, "CD006");
  assert.deepEqual(json(["review", "cache", "--json"]).rows, []);
  assert.equal(json(["next","--json"]).tasks.length,1);
  assert.equal(json(["impact","--period","quarterly","--json"]).verifiedCausalSavings,false);
  assert.ok(json(["review","rules","--json"]).catalog.some(rule => rule.id === "CD010"));
  checks.push("offline dashboard, goal ranking and cache review");
  assert.ok(scanned.findings.some(({ workflowPath: file }) => file === workflowPath));
  const reportSummary = json(["report", "--report", "static", "--contract", "summary-v1"]);
  assert.equal(validateOutput(reportSummary, "report", "summary").findings.CD006, 1);
  noPrivate(reportSummary);
  assert.equal(validate({ ...reportSummary, data: { ...reportSummary.data, checkout } }), false);
  assert.equal(json(["report", "--report", "static", "--json"]).reportId, scanned.reportId);
  checks.push("first report and path-free summary");

  const prArgs = ["pr-check", "--base", base, "--head", "HEAD", "--fail-on-new"];
  assert.equal(validateOutput(json([...prArgs, "--contract", "v1"], exits.EXIT_INVARIANT), "pr-check", "full").introduced[0]?.ruleId, "CD006");
  const prSummary = json([...prArgs, "--contract", "summary-v1"], exits.EXIT_INVARIANT);
  assert.equal(validateOutput(prSummary, "pr-check", "summary").introduced.CD006, 1);
  noPrivate(prSummary);
  const missing = json(["pr-check", "--base", "private-ref-missing", "--contract", "summary-v1", "--fail-on-new"], exits.EXIT_INCOMPLETE);
  assert.equal(validateOutput(missing, "pr-check", "summary").baseAvailable, false);
  noPrivate(missing);
  const annotations = join(scratch, "annotations.json");
  assert.match(runCi([...prArgs, "--format", "github", "--json-out", annotations, "--contract", "summary-v1"], exits.EXIT_INVARIANT), /::warning /);
  validateOutput(readJson(annotations), "pr-check", "summary");
  noPrivate(readJson(annotations));
  checks.push("PR policy exit, incomplete precedence and Actions artifact");

  const { PatchStore } = await importBuilt("core/patch/store.js");
  const { buildHistoryReport } = await importBuilt("core/analysis/report.js");
  const { reportIdFor } = await importBuilt("core/analysis/report-id.js");
  const { DEFAULT_CONFIG } = await importBuilt("core/data/default-config.js");
  const store = new PatchStore(state);
  const binding = store.readBinding(scanned.bindingId);
  const at = scanned.generatedAt;
  const complete = { status: "complete", scope: "sensitive-fixture scope", fetched: 0, expected: 0, reasons: [], missingScopes: [] };
  const history = { repositoryId: binding.repositoryId, repositoryFullName: binding.repositoryFullName, defaultBranch: "private-branch",
    requestedFrom: new Date(Date.parse(at) - 86_400_000).toISOString(), requestedTo: at, runs: [], pulls: new Map(), workflows: [],
    artifacts: [], retention: null, protection: null, missingScopes: [],
    coverage: Object.fromEntries(["history", "workflowDefinitions", "changedFiles", "protectionRules", "retentionPolicy"].map((axis) => [axis, complete])) };
  const { report: { reportId: _oldId, ...oldReport } } = buildHistoryReport({ binding, history, workflows: [], generatedAt: at,
    config: DEFAULT_CONFIG, enabledRules: [] });
  const legacy = { ...oldReport, engineVersion: "0.12.0" };
  store.saveHistory(binding.bindingId, history);
  store.saveReport({ ...legacy, reportId: reportIdFor(legacy) });
  assert.equal(validateOutput(json(["report", "--report", "history", "--contract", "v1"]), "report", "full").engineVersion, "0.12.0");
  const portfolio = json(["portfolio", "--checkout", checkout, "--contract", "summary-v1"]);
  assert.equal(validateOutput(portfolio, "portfolio", "summary").repositoryCount, 1);
  noPrivate(portfolio);
  validateOutput(json(["portfolio", "--checkout", checkout, "--contract", "v1"]), "portfolio", "full");
  assert.equal(json(["report","--focus","retries","--json"]).observedRetrySeconds,0);
  checks.push("legacy history layout, portfolio replay, retry report, next and impact");

  const plan = json(["plan", "--rule", "CD006", "--workflow", workflowPath, "--job", "test", "--step", "1", "--json"]);
  json(["apply", "--plan", plan.planId, "--json"], exits.EXIT_NONCE);
  assert.equal(readFileSync(workflowFile, "utf8"), before);
  runCi(["approve", "--plan", plan.planId, "--confirm", plan.planDigest.slice(-12)]);
  const { change } = json(["apply", "--plan", plan.planId, "--json"]);
  assert.match(readFileSync(workflowFile, "utf8"), /cache: npm/);

  const { legacyChangeEffect, legacyV3ChangeEffect, legacyV4ChangeEffect } = await importBuilt("core/analysis/change-effect.js");
  const sample = (id, hash, seconds) => ({ id, attempt: 1, conclusion: "success", workflowHash: hash,
    observation: { id, attempt: 1, repository: "sensitive-fixture/repo", workflow: workflowPath, branch: "private-branch",
      event: "push", sha: "a".repeat(40), jobs: [{ name: "test", labels: ["private-runner"], seconds, steps: [{ name: "private-step", seconds }] }] } });
  const samples = [[sample(101, change.before.hash, 60)], [sample(102, change.after.hash, 40)]];
  const effect = legacyChangeEffect(change, ...samples);
  const cache = join(state, "cache", "effect-" + change.changeId + ".json");
  mkdirSync(dirname(cache), { recursive: true });
  for (const old of [{ ...effect, schemaVersion: 1 }, effect, legacyV3ChangeEffect(change, ...samples, "manual"),
    legacyV4ChangeEffect(change, ...samples, "manual", null)]) {
    writeFileSync(cache, JSON.stringify({ bindingId: change.bindingId, measuredAt: at, effect: old }));
    const full = validateOutput(json(["measure", "--change", change.changeId, "--saved", "--contract", "v1"]), "measurement", "full");
    assert.equal(full.schemaVersion, 5);
    const summary = json(["measure", "--change", change.changeId, "--saved", "--contract", "summary-v1"]);
    assert.equal(validateOutput(summary, "measurement", "summary").observedReductionSeconds, 20);
    noPrivate(summary);
    assert.equal(readJson(cache).effect.schemaVersion, old.schemaVersion, "replay should leave the cached generation intact");
  }
  const suggested = json(["measure", "--change", change.changeId, "--suggest", "--contract", "summary-v1"], exits.EXIT_INCOMPLETE);
  validateOutput(suggested, "measurement-selection", "summary");
  validateOutput(json(["measure", "--change", change.changeId, "--suggest", "--contract", "v1"], exits.EXIT_INCOMPLETE),
    "measurement-selection", "full");
  noPrivate(suggested);
  assert.equal(json(["revert", "--change", change.changeId, "--confirm", change.changeId, "--json"]).state, "REVERTED");
  assert.equal(readFileSync(workflowFile, "utf8"), before);
  checks.push("legacy effect caches v1–v4, separate approval, apply and byte-identical revert");

  const evidence = { version, npm: npm(["--version"], installation).trim(), node: process.versions.node, platform: process.platform, architecture: process.arch,
    archiveSha256: createHash("sha256").update(readFileSync(archive)).digest("hex"), checks };
  if (values.evidence) {
    const destination = resolve(values.evidence);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, JSON.stringify(evidence, null, 2) + "\n");
  }
  process.stdout.write(JSON.stringify(evidence, null, 2) + "\n");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
