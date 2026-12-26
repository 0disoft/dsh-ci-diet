#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const { values } = parseArgs({ options: {
  tarball: { type: "string" }, playwright: { type: "string" }, browser: { type: "string" },
  dsh: { type: "string", default: "dsh" }, evidence: { type: "string" },
} });
if (!values.tarball || !values.playwright || !values.browser) {
  throw new Error("Pass --tarball <npm archive> --playwright <playwright-core/index.mjs> --browser <Chromium executable>");
}
const tarball = resolve(values.tarball);
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const scratch = mkdtempSync(join(tmpdir(), "ci-diet-native-dsh-"));
const dshHome = join(scratch, "dsh");
const workspace = join(scratch, "review-checkout");
const log = join(scratch, "boot.log");
const env = { ...process.env, DSH_HOME: dshHome, LOCALAPPDATA: join(scratch, "local-state"), LC_ALL: "C" };
let server;
let browser;

function run(command, args) {
  const result = spawnSync(command, args, { cwd: workspace, env, encoding: "utf8", timeout: 90_000 });
  assert.equal(result.status, 0, command + " " + args[0] + " failed\n" + result.stderr);
  return result.stdout;
}

try {
  const workflow = join(workspace, ".github", "workflows", "ci.yml");
  mkdirSync(dirname(workflow), { recursive: true });
  const source = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n      - run: npm ci\n";
  writeFileSync(workflow, source);
  writeFileSync(join(workspace, "package.json"), "{}\n");
  writeFileSync(join(workspace, "package-lock.json"), '{"lockfileVersion":3}\n');
  run("git", ["init", "--quiet"]);
  run("git", ["add", "package.json", "package-lock.json"]);

  const dshVersion = run(values.dsh, ["--version"]).trim();
  run(values.dsh, ["plugin", "--profile", "web", "add", tarball]);
  const pluginVersion = JSON.parse(readFileSync(join(dshHome, "profiles/web/node_modules/dsh-ci-diet/package.json"), "utf8")).version;
  const entries = run(values.dsh, ["plugin", "--profile", "web", "list"]);
  assert.ok(entries.includes("dsh-ci-diet@" + pluginVersion));
  const cli = join(dshHome, "profiles/web/node_modules/.bin/ci-diet");
  const report = JSON.parse(run(cli, ["scan", "--cwd", workspace, "--rules", "CD006", "--contract", "v1"])).data;

  const logFd = openSync(log, "w", 0o600);
  try {
    server = spawn(values.dsh, ["--profile", "web", "--host", "127.0.0.1", "--port", "0", "--no-open"], {
      cwd: workspace, env, stdio: ["ignore", logFd, logFd],
    });
  } finally { closeSync(logFd); }
  let url;
  for (let tries = 0; tries < 120 && url === undefined; tries++) {
    if (server.exitCode !== null) throw new Error("The native DSH host exited before browser startup");
    url = /http:\/\/127\.0\.0\.1:[0-9]+\/\?[^\s]+/.exec(readFileSync(log, "utf8"))?.[0];
    if (url === undefined) await delay(250);
  }
  assert.ok(url, "Native DSH did not advertise a loopback browser URL");
  browser = await chromium.launch({ executablePath: values.browser, headless: true, args: ["--no-sandbox", "--disable-background-networking"] });
  const page = await browser.newPage({ locale: "en-US" });
  await page.goto(url).catch(() => { throw new Error("Native DSH browser navigation failed"); });
  // On a fresh profile onboarding can appear after the plugin list is ready.
  const onboarding = ["Continue", "Close"].map(name => page.getByRole("button", { name, exact: true }));
  for (const button of onboarding) await page.addLocatorHandler(button, () => button.click(), { times: 1 });
  await page.getByText("Plugins", { exact: true }).first().click();
  const plugin = page.getByText("dsh-ci-diet", { exact: true }).first();
  await plugin.waitFor();
  const icon = readFileSync(join(dshHome, "profiles/web/node_modules/dsh-ci-diet/icon.svg"), "base64");
  const image = page.locator('img[src="data:image/svg+xml;base64,' + icon + '"]');
  await image.waitFor({ state: "visible" });
  await image.evaluate(element => element.decode());
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  for (const button of onboarding) await page.removeLocatorHandler(button);
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "CI Diet", exact: true }).click();
  await page.getByText("Allow approved local changes", { exact: true }).waitFor();
  const preview = page.locator("#ci-diet-preview");
  await preview.fill("git push --dry-run");
  await page.locator(".ci-diet-preflight [role=status]").getByText(/dry run/).waitFor();
  await preview.fill("git push origin main");
  await page.locator(".ci-diet-preflight [role=status]").getByText(/Eligible for a check/).waitFor();
  assert.equal(await page.locator(".ci-diet-save").isDisabled(), true);
  await page.locator("#ci-diet-tab-billing").click();
  await page.getByText("Automatic · No setup needed.", { exact: false }).waitFor();
  const usage = page.getByRole("switch", { name: "Read monthly GitHub usage", exact: true });
  assert.equal(await usage.getAttribute("aria-checked"), "false");
  await usage.click();
  assert.equal(await usage.getAttribute("aria-checked"), "true");
  const currency = page.locator("#ci-diet-displayCurrency");
  assert.equal(await currency.inputValue(), "auto");
  await currency.selectOption("KRW");
  await page.locator("#ci-diet-panel-billing").getByText(/ECB .*KRW/).waitFor();
  await page.locator(".ci-diet-save").click();
  await page.locator(".ci-diet-save:disabled").waitFor();
  assert.equal(await usage.getAttribute("aria-checked"), "true");
  const minutes = page.locator("#ci-diet-billingIncludedMinutes");
  assert.equal(await minutes.isVisible(), true);
  assert.equal(await page.locator("#ci-diet-panel-billing details").count(), 0);
  await minutes.waitFor();
  assert.equal(await minutes.inputValue(), "");
  assert.equal(await page.locator("#ci-diet-billingAccountMinutesUsed").inputValue(), "");
  await page.getByRole("button", { name: "CI Diet review", exact: true }).click();
  await page.getByRole("heading", { name: "Reports and changes", exact: true }).waitFor();

  // Use the real browser owner's cookie and the loopback DSH protocol. A blank
  // session gives the review route a real working directory without an LLM turn.
  const rpc = async (method, payload) => {
    const result = await page.evaluate(async ({ method, payload }) => {
      const response = await fetch("/api/" + method, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "client-request", rpcId: crypto.randomUUID(), method, payload }), signal: AbortSignal.timeout(6000) });
      return response.ok ? (await response.json()).result : { ok: false, error: { message: "HTTP " + response.status } };
    }, { method, payload });
    assert.equal(result?.ok, true, result?.error?.message);
    return result.value;
  };
  const { sessionId } = await rpc("session/create", { args: { request: { cwd: workspace } } });
  const review = (action, data = {}) => rpc("ci-diet-review", { action, sessionId, ...data });
  const initial = await review("load");
  assert.equal(initial.displayCurrency, "KRW");
  assert.equal(initial.report.reportId, report.reportId);
  const finding = initial.report.findings.find((row) => row.ruleId === "CD006");
  assert.ok(finding?.canPrepare);
  assert.equal(finding.priority.reason, "unquantified");
  assert.equal(finding.priority.score, null);
  await review("evaluate", { id: finding.id, reportId: report.reportId, verdict: "valid", reason: "Release fixture review" });
  const prepared = await review("prepare", { id: finding.id, reportId: report.reportId });
  const summary = await review("load", { compact: true });
  assert.equal(summary.pages.historyCount, 1);
  assert.deepEqual(summary.reviewHistory, []);
  assert.deepEqual(summary.plans.map(row => row.id), [prepared.planId]);
  assert.equal(summary.plans[0].deferred, true);
  assert.equal(summary.plans[0].diff, undefined);
  const expanded = await review("load", { compact: true, section: "plan", id: prepared.planId });
  const history = await review("load", { compact: true, section: "history" });
  const preparedView = await review("load");
  assert.deepEqual(expanded.plans[0].diff, preparedView.plans[0].diff);
  assert.equal(history.reviewHistory[0].evaluation.evaluationId, preparedView.reviewHistory[0].evaluation.evaluationId);
  const plan = preparedView.plans.find(({ id }) => id === prepared.planId);
  assert.ok(plan?.diff.some((line) => line.kind === "added" && line.text.includes("cache: npm")));
  assert.equal(preparedView.reviewHistory[0]?.evaluation.source, "human-ui");
  assert.equal((await review("apply", { id: plan.id })).state, "not_applied");
  assert.equal(readFileSync(workflow, "utf8"), source);
  await review("approve", { id: plan.id, confirmation: plan.digest.slice(-12) });
  const applied = await review("apply", { id: plan.id });
  assert.equal(applied.state, "applied");
  assert.match(readFileSync(workflow, "utf8"), /cache: npm/);
  const id = applied.change.changeId;
  const detail = await review("load", { compact: true, section: "change", id });
  const progress = await review("load", { compact: true, dashboard: true });
  assert.equal(progress.dashboard.applied, 1);
  assert.equal(progress.dashboard.collect, 1);
  assert.equal(progress.tasks.find(task => task.id === id)?.reason, "TRANSITION_REQUIRED");
  assert.equal(detail.changes[0]?.state, "APPLIED");
  assert.equal(detail.changes[0]?.measurement, null);
  assert.equal((await review("revert", { id, confirmation: id })).state, "REVERTED");
  assert.equal(readFileSync(workflow, "utf8"), source);
  assert.equal((await review("load")).changes.find(({ changeId }) => changeId === id)?.state, "REVERTED");

  assert.equal((await review("load", { compact: true, dashboard: true })).tasks.some(task => task.id === id), false);
  const diagnosis = await review("diagnose");
  assert.equal(diagnosis.diagnosis.status, "local");
  assert.equal(diagnosis.diagnosis.workflows, 1);
  assert.equal(diagnosis.report.mode, "static");
  assert.ok(diagnosis.priceVersion);
  assert.equal(readFileSync(workflow, "utf8"), source);

  // Exercise the new protocol against an actual scan in the isolated checkout.
  const job = source.slice(source.indexOf("  test:"));
  writeFileSync(workflow, "on: push\njobs:\n" + Array.from({ length: 31 }, (_, i) =>
    job.replace("  test:", "  test_" + i + ":")).join(""));
  const large = await review("diagnose", { candidates: true });
  assert.equal(large.report.page.total, 31);
  assert.equal(large.report.findings.length, 30);
  const candidates = { goal: "cost", showHidden: false, query: { rule: "", workflow: "", state: "", search: "" } };
  const pageRequest = { compact: true, section: "candidates", id: large.report.reportId, candidates };
  const finalPage = await review("load", { ...pageRequest, after: large.report.page.next });
  assert.equal(finalPage.candidates.findings.length, 1);
  const lastId = finalPage.candidates.findings[0].id;
  candidates.query.search = lastId;
  const match = await review("load", pageRequest);
  assert.deepEqual(match.candidates.findings.map(row => row.id), [lastId]);

  // Seed a local pending collection in the isolated profile without GitHub access.
  const installed = name => import(pathToFileURL(join(dshHome, "profiles/web/node_modules/dsh-ci-diet/dist/core", name + ".js")).href);
  const { PatchStore } = await installed("patch/store");
  const { portfolioProfile, collectionId } = await installed("portfolio/profile");
  const { DEFAULT_CONFIG } = await installed("data/default-config");
  const { defaultStateDir } = await installed("state/paths");
  const profile = portfolioProfile({ paths: [workspace], config: DEFAULT_CONFIG });
  const startedAt = new Date().toISOString();
  const end = Date.parse(startedAt.slice(0, 10));
  const window = { from: new Date(end - 7 * 86400000).toISOString(), to: new Date(end - 1000).toISOString() };
  const linked = collectionId(profile, window);
  PatchStore.open(defaultStateDir(env), DEFAULT_CONFIG.storage).portfolio.save({
    version: 1, id: linked, profile, window, startedAt, rows: [{ checkout: workspace, state: "pending" }],
  });
  const portfolio = await review("portfolio", { id: linked });
  assert.deepEqual(portfolio.portfolio.ranked, []);
  assert.equal(portfolio.portfolio.excluded[0].reason, "COLLECTION_PENDING");
  assert.ok(!JSON.stringify(portfolio).includes(workspace));

  const evidence = { pluginVersion, dshVersion, platform: process.platform, browser: browser.version(),
    archiveSha256: createHash("sha256").update(readFileSync(tarball)).digest("hex"),
    checks: ["native plugin install", "installed plugin icon", "native settings", "local deployment preview", "automatic costs and optional minutes", "profile currency in review", "optional monthly usage setting", "native review screen", "workspace diagnosis without GitHub", "browser owner finding evaluation and preview",
      "candidate pagination and global search", "progress dashboard", "linked offline portfolio", "compact review and on-demand details", "separate human approval", "local apply and byte-identical revert"] };
  const json = JSON.stringify(evidence, null, 2) + "\n";
  if (values.evidence) {
    const destination = resolve(values.evidence);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, json);
  }
  process.stdout.write(json);
} finally {
  await browser?.close();
  if (server !== undefined && server.exitCode === null && server.signalCode === null) {
    const closed = once(server, "exit");
    server.kill();
    const expired = await Promise.race([closed.then(() => false), delay(2500, true, { ref: false })]);
    if (expired) { server.kill("SIGKILL"); await closed; }
  }
  rmSync(scratch, { recursive: true, force: true });
}
