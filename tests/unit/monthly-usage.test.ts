import assert from "node:assert/strict";
import test from "node:test";
import { GhTransport } from "../../src/adapters/github/transport.ts";
import { RequestBudget } from "../../src/adapters/github/budget.ts";
import { renderPath } from "../../src/adapters/github/endpoints.ts";
import { readMonthlyUsage } from "../../src/core/billing/monthly-usage.ts";
import { usageLine } from "../../src/shared/monthly-usage.ts";
import { parseArgs } from "../../src/cli/options.ts";
import { processContext } from "../../src/cli/context.ts";

const now = new Date("2026-12-31T23:30:00-05:00");
const repository = { id: 123, default_branch: "main", full_name: "Team/work", private: true };
const row = { product: "Actions", unitType: "minutes", grossQuantity: 10, grossAmount: 0.1, discountAmount: 0.03, netAmount: 0.07 };
const period = { year: 2027, month: 1 };

for (const type of ["Organization", "User"]) {
  test("reads one repository and UTC month with the real transport for " + type, async () => {
    const calls: string[][] = [];
    const budget = new RequestBudget({ discovery: 1, jobs: 1, definitions: 1, policyAndFiles: 1 });
    const body = { [type.toLowerCase()]: "team", timePeriod: period, usageItems: [row,
      { ...row, grossAmount: 0.2, netAmount: 0.17 }, { ...row, product: "Copilot" }, { ...row, unitType: "GB-hours" }] };
    const transport = new GhTransport({ budget, runner: async args => {
      calls.push([...args]);
      return { exitCode: 0, stdout: "HTTP/2 200 OK\r\n\r\n" + JSON.stringify(body), stderr: "" };
    } });
    const result = await readMonthlyUsage({ ...repository, owner: { type } }, now, transport, new AbortController().signal);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.at(-1), "/" + type.toLowerCase() + "s/Team/settings/billing/usage/summary?month=1&product=Actions&repository=Team%2Fwork&year=2027");
    assert.equal(calls[0]![calls[0]!.indexOf("--method") + 1], "GET");
    assert.deepEqual(result, { status: "available", month: "2027-01", collectedAt: now.toISOString(), minutes: "20",
      grossUsd: "0.3", discountUsd: "0.06", netUsd: "0.24" });
    assert.match(usageLine(result, "ko", "KRW"), /0\.24 USD · ≈ KRW/);
  });
}

test("a partial or mismatched summary never becomes a bill or a false zero", async () => {
  const body = { timePeriod: period, user: "Team", usageItems: [row] };
  const run = (data: unknown, headers: Record<string, string> = {}) =>
    readMonthlyUsage({ ...repository, owner: { type: "User" } }, now,
      { get: async () => ({ status: 200, body: data, headers, etag: null, notified304: false }) }, new AbortController().signal);
  for (const data of [null, { ...body, user: "Other" }, { ...body, timePeriod: { year: 2027 } },
    { ...body, timePeriod: { ...period, day: 1 } }, { ...body, usageItems: [row, { ...row, netAmount: null }] }]) {
    assert.equal((await run(data)).status, "unavailable");
  }
  assert.equal((await run(body, { link: '<next>; rel="next"' })).status, "unavailable");
  const empty = await run({ ...body, usageItems: [] });
  assert.equal(empty.status, "empty");
  assert.doesNotMatch(usageLine(empty, "ko", "KRW"), /USD|KRW/);
  const free = await run({ ...body, usageItems: [{ ...row, discountAmount: 0.1, netAmount: 0 }] });
  assert.ok(free.status === "available" && free.netUsd === "0");
});

test("no owner guess, no unscoped read and cancellation is propagated", async () => {
  const controller = new AbortController();
  let calls = 0;
  const transport = { get: async () => { calls++; controller.abort(new Error("stop")); throw new Error("cancel"); } };
  assert.equal((await readMonthlyUsage(repository, now, transport, controller.signal)).status, "unavailable");
  assert.equal(calls, 0);
  await assert.rejects(readMonthlyUsage({ ...repository, owner: { type: "User" } }, now, transport, controller.signal), /stop/);
  const path = "/users/Team/settings/billing/usage/summary";
  assert.throws(() => renderPath({ path }));
  assert.throws(() => renderPath({ path, query: { product: "Actions", year: "2027", month: "1", repository: "Else/work" } }));
});

test("CLI only enables billing reads for explicitly networked sync", () => {
  const args = (flags: string[]) => parseArgs(processContext(), flags);
  assert.equal(args(["sync", "--network"]).billingUsage, false);
  assert.equal(args(["sync", "--network", "--billing-usage"]).billingUsage, true);
  assert.throws(() => args(["sync", "--billing-usage"]));
  assert.throws(() => args(["scan", "--network", "--billing-usage"]));
});

test("monthly usage converts sub-microdollar precision without rounding USD first", async () => {
  const usage = await readMonthlyUsage({ ...repository, owner: { type: "User" } }, now, {
    get: async () => ({ status: 200, headers: {}, etag: null, notified304: false,
      body: { user: "team", timePeriod: period, usageItems: [
        { ...row, grossAmount: 0.1234567, discountAmount: 0, netAmount: 0.1234567 },
      ] } }),
  }, new AbortController().signal);
  assert.ok(usage.status === "available");
  assert.match(usageLine(usage, "ko", "KRW"), /0\.1234567 USD · ≈ KRW\s166/);
  const tiny = { ...usage, netUsd: "0.005351999999999999" };
  assert.match(usageLine(tiny, "en", "EUR"), /< EUR\s0\.01/);
  assert.doesNotMatch(usageLine(tiny, "en", "USD"), /≈|</);
});
