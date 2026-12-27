import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { before } from "node:test";
import vm from "node:vm";
import { RULE_CHOICES, SETTINGS_FIELDS, collectSettingsEdits } from "../../src/client/fields.ts";
import { DICTIONARIES, NS } from "../../src/client/i18n.ts";
import { CSS_TEXT, STYLE_ATTRIBUTE, installStyles } from "../../src/client/styles.ts";
import { REVIEW_DICTIONARIES, REVIEW_NS } from "../../src/client/review-i18n.ts";

const ROOT = join(import.meta.dirname, "..", "..");

// Every case loads a fresh VM and form state from the same immutable bundle.
// Compile it once for this suite rather than rebuilding identical inputs per case.
before(() => {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-client.mjs")], { cwd: ROOT, stdio: "ignore" });
});

interface SectionRegistration {
  readonly options: Record<string, unknown>;
  readonly component: unknown;
}

interface LoadedBundle {
  readonly id: string;
  readonly plugin: { readonly inject: readonly string[]; apply(ctx: unknown): void };
  readonly sections: SectionRegistration[];
  readonly registrations: { namespace: string; dictionaries: unknown }[];
  readonly languages: { id: string; label: string; fallback: string }[];
}

interface FakeElement {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

function fakeReact(): { react: Record<string, unknown>; values: unknown[] } {
  const values: unknown[] = [];
  let index = 0;
  const react = {
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): FakeElement {
      const merged: Record<string, unknown> = { ...props };
      if (children.length > 0) merged.children = children.length === 1 ? children[0] : children;
      return { type, props: merged };
    },
    useState<T>(initial: T): [T, (next: T | ((current: T) => T)) => void] {
      const slot = index++;
      if (slot >= values.length) values[slot] = initial;
      const set = (next: T | ((current: T) => T)): void => {
        const current = values[slot] as T;
        values[slot] = typeof next === "function" ? (next as (value: T) => T)(current) : next;
      };
      return [values[slot] as T, set];
    },
    useSyncExternalStore(_subscribe: unknown, get: () => unknown): unknown {
      return get();
    },
    reset(): void {
      index = 0;
    },
  };
  return { react, values };
}

function renderPage(react: Record<string, unknown>, component: unknown, props: Record<string, unknown>): FakeElement {
  (react.reset as () => void)();
  return (component as (input: Record<string, unknown>) => FakeElement)(props);
}

function findElement(node: unknown, predicate: (element: FakeElement) => boolean): FakeElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (node === null || typeof node !== "object") return undefined;
  const element = node as FakeElement;
  if (predicate(element)) return element;
  return findElement(element.props.children, predicate);
}

function loadBundle(fake?: Record<string, unknown>, settings?: { configForms: unknown; connection: unknown }): LoadedBundle {
  const captured: { id: string; factory(require: (id: string) => unknown): unknown }[] = [];
  const sandbox = { window: { __ModuleLoader__: { load(entry: unknown) { captured.push(entry as never); } } } };
  Object.assign(sandbox, { setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, AbortController, AbortSignal });
  vm.runInNewContext(readFileSync(join(ROOT, "client", "index.js"), "utf8"), sandbox);
  assert.equal(captured.length, 1);
  const entry = captured[0]!;
  const sections: SectionRegistration[] = [];
  const registrations: { namespace: string; dictionaries: unknown }[] = [];
  const languages: { id: string; label: string; fallback: string }[] = [];
  const form = { getSnapshot: () => ({ status: "ready", writable: true }), subscribe: () => () => {}, mutate: async () => true, unset: async () => true };
  const plugin = entry.factory((id: string) => {
    if (id === "react") return fake ?? { createElement: () => null, useState: () => [undefined, () => {}], useSyncExternalStore: () => ({ status: "loading", writable: false }) };
    throw new Error("unexpected require " + id);
  }) as LoadedBundle["plugin"];
  const ctx = {
    slots: {
      inject(name: string, run: () => unknown) {
        assert.equal(name, "settings.section");
        return run();
      },
      register(options: Record<string, unknown>, component: unknown) {
        sections.push({ options, component });
        return "registered";
      },
    },
    locale: {
      bind() {
        return (key: string) => (key === "nav" ? "CI Diet" : key);
      },
      register(namespace: string, dictionaries: unknown) {
        registrations.push({ namespace, dictionaries });
        return () => {};
      },
      getLocale() {
        return { locales: [{ id: "en" }, { id: "zh" }] };
      },
      addLanguage(language: { id: string; label: string; fallback: string }) {
        languages.push(language);
        return () => {};
      },
    },
    configForms: settings?.configForms ?? { get: () => form },
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: "current-dsh-session" }), subscribe: () => () => {} } } },
    connection: settings?.connection ?? { rpc: { call: async () => ({ ok: true, value: null }) } },
    effect(run: () => unknown) { return run(); },
  };
  plugin.apply(ctx);
  return { id: entry.id, plugin, sections, registrations, languages };
}

test("unloading CI Diet removes only its own language registrations across repeated activations", () => {
  const { plugin } = loadBundle();
  const existing = ["en", "zh", "es", "fr"];
  const languages = new Set(existing);
  for (let activation = 0; activation < 2; activation++) {
    const cleanup: (() => void)[] = [];
    plugin.apply({
      slots: { inject: (_slot: string, run: () => void) => run(), register: () => {} },
      locale: {
        bind: () => (key: string) => key,
        register: () => () => {},
        getLocale: () => ({ locales: [...languages].map(id => ({ id })) }),
        addLanguage({ id }: { id: string }) {
          assert.equal(languages.has(id), false);
          languages.add(id);
          return () => languages.delete(id);
        },
      },
      effect(run: () => void | (() => void)) {
        const dispose = run();
        if (dispose) cleanup.push(dispose);
      },
    });
    assert.deepEqual([...languages], [...existing, "ko", "hi"]);
    for (const dispose of cleanup.reverse()) dispose();
    assert.deepEqual([...languages], existing);
  }
});

test("the client bundle registers settings and browser review sections", () => {
  const loaded = loadBundle();
  assert.equal(loaded.id, "dsh-ci-diet");
  assert.deepEqual(Array.from(loaded.plugin.inject), ["slots", "locale", "configForms", "connection", "uiSession"]);
  assert.equal(loaded.sections.length, 2);
  const options = loaded.sections[0]!.options;
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "ci-diet");
  assert.equal(options.order, 91);
  assert.equal(options.locale, NS);
  assert.equal((options.label as () => string)(), "CI Diet");
  const injected = (options.inject as () => { form: unknown })();
  assert.equal(typeof injected.form, "object");
  assert.equal(loaded.registrations.length, 2);
  assert.equal(loaded.registrations[0]!.namespace, NS);
  assert.equal(typeof loaded.sections[0]!.component, "function");
  assert.equal(loaded.sections[1]!.options.id, "ci-diet-reports");
  assert.equal(loaded.registrations[1]!.namespace, REVIEW_NS);
  assert.deepEqual(loaded.languages.map((language) => language.id), ["ko", "hi", "es", "fr"]);
  assert.ok(loaded.languages.every((language) => language.fallback === "en"));
});

test("review dictionaries have the same complete nonempty key set", () => {
  const keys = Object.keys(REVIEW_DICTIONARIES.en).sort();
  for (const [locale, dictionary] of Object.entries(REVIEW_DICTIONARIES)) {
    assert.deepEqual(Object.keys(dictionary).sort(), keys, locale);
    assert.ok(Object.values(dictionary).every((text) => text.trim().length > 0));
  }
});

test("the bundled settings page discovers a nonstandard installation ID and saves through its form", async () => {
  const fake = fakeReact();
  const selected: string[] = [];
  const mutations: unknown[] = [];
  const hostForm = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 17, value: { networkEnabled: false } }),
    subscribe: () => () => {},
    mutate: async (ops: unknown, revision: number) => { mutations.push({ ops, revision }); return true; },
  };
  const loaded = loadBundle(fake.react, {
    configForms: { get: (id: string) => { selected.push(id); return hostForm; } },
    connection: { rpc: { call: async (channel: string, endpoint: string, payload: unknown) => {
      assert.equal(channel, "/api"); assert.equal(endpoint, "pluginInventory/list");
      assert.equal(JSON.stringify(payload), '{"args":{}}');
      return { ok: true, value: { entries: [{ entryId: "plugin.random-install-id", moduleName: "dsh-ci-diet", enabled: true, fiberPhase: "active" }] } };
    } } },
  });
  const form = (loaded.sections[0]!.options.inject as () => { form: unknown })().form;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(selected, ["plugin.random-install-id"]);
  const render = () => renderPage(fake.react, loaded.sections[0]!.component, { form });
  const toggle = findElement(render(), (e) => e.props.role === "switch" && e.props["aria-label"] === DICTIONARIES.en["field.networkEnabled"])!;
  (toggle.props.onClick as () => void)();
  await (findElement(render(), (e) => e.props.className === "ci-diet-save")!.props.onClick as () => Promise<void>)();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)), [{ ops: [{ op: "set", path: ["networkEnabled"], value: true }], revision: 17 }]);
});

test("settings connection failures display the cause and entry IDs with a retry action", () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  let retries = 0;
  const form = {
    getSnapshot: () => ({ status: "unavailable", writable: false, issue: "multiple", entryIds: ["ci.one", "ci.two"] }),
    subscribe: () => () => {}, retry: () => { retries++; },
  };
  const tree = renderPage(fake.react, loaded.sections[0]!.component, { form });
  assert.equal(tree.props.role, "alert");
  assert.ok(findElement(tree, (e) => e.type === "p" && String(e.props.children).includes("ci.one, ci.two")));
  const retry = findElement(tree, (e) => e.type === "button" && e.props.children === DICTIONARIES.en["connection.retry"])!;
  (retry.props.onClick as () => void)();
  assert.equal(retries, 1);
  assert.equal(findElement(tree, (e) => e.props.className === "ci-diet-save"), undefined);
});

test("review reads current session from the public UI scope adapter", () => {
  const loaded = loadBundle(fakeReact().react);
  const injected = (loaded.sections[1]!.options.inject as () => { ctx: { useSessionId(): string | undefined } })();
  assert.equal(injected.ctx.useSessionId(), "current-dsh-session");
});

function reviewHarness(call: (payload: Record<string, unknown>) => Promise<unknown>, dictionary?: Record<string, string>) {
  const fake = fakeReact();
  let effectIndex = 0;
  const effects: { deps: readonly unknown[]; cleanup?: void | (() => void) }[] = [];
  const pending: (() => void)[] = [];
  fake.react.useRef = (initial: unknown) => (fake.react.useState as (value: unknown) => unknown[])({ current: initial })[0];
  fake.react.useEffect = (run: () => void | (() => void), deps: readonly unknown[]) => {
    const index = effectIndex++;
    const previous = effects[index];
    if (previous !== undefined && deps.every((dep, i) => dep === previous.deps[i])) return;
    pending.push(() => { previous?.cleanup?.(); effects[index] = { deps, cleanup: run() }; });
  };
  const component = loadBundle(fake.react).sections[1]!.component;
  let session = "session-one";
  const ctx = { locale: dictionary ? { bind: () => (key: string) => dictionary[key] } : undefined,
    useSessionId: () => session, connection: { rpc: { call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
    assert.equal(endpoint, "ci-diet-review"); return { ok: true, value: await call(payload) };
  } } } };
  return {
    render() { effectIndex = 0; return renderPage(fake.react, component, { ctx }); },
    async settle() { while (pending.length > 0) pending.shift()!(); await new Promise((resolve) => setImmediate(resolve)); },
    session(next: string) { session = next; },
  };
}

const REVIEW_PLAN = { id: "p_review", digest: "sha256:123456789abc", workflowPath: ".github/workflows/ci.yml", ruleId: "CD001",
  state: "preview", expiresAt: "2099-01-01T00:00:00Z", sourceValid: true, blockers: [], diff: [{ kind: "added", text: "concurrency: ci" }] };

test("a selected plan state remains visible and removable after its last match is approved", async () => {
  let state = "draft";
  const h = reviewHarness(async () => ({
    root: "/repo", bindingId: "binding", report: null, changes: [], plans: [{ ...REVIEW_PLAN, state }],
  }));
  const en = REVIEW_DICTIONARIES.en;
  const filter = () => findElement(h.render(), e => e.type === "select" && e.props["aria-label"] === en["view.state"])!;
  const select = (value: string) => (filter().props.onChange as (event: unknown) => void)({ target: { value } });
  const plan = () => findElement(h.render(), e => e.props.id === "ci-diet-plan-p_review");
  h.render(); await h.settle();
  select("draft");
  assert.ok(plan());
  state = "approved";
  const refresh = findElement(h.render(), e => e.type === "button" && e.props.children === en["page.refresh"])!;
  (refresh.props.onClick as () => void)();
  await h.settle();
  assert.equal(plan(), undefined);
  assert.equal(filter().props.value, "draft");
  for (const value of ["", "draft", "approved"]) {
    assert.ok(findElement(filter(), e => e.type === "option" && e.props.value === value), value);
  }
  select("");
  assert.ok(plan());
});

test("review UI sends typed approval separately from apply and disables stale plans", async () => {
  const calls: Record<string, unknown>[] = [];
  let stale = false;
  const h = reviewHarness(async (payload) => {
    calls.push(payload);
    if (payload.action !== "load") return { state: "approved" };
    return { root: "C:/workspace", bindingId: "b_one", localApplyEnabled: true, report: null,
      plans: [{ ...REVIEW_PLAN, sourceValid: !stale, blockers: stale ? ["SOURCE_HASH_MISMATCH"] : [] }], changes: [] };
  });
  h.render(); await h.settle();
  let tree = h.render();
  const input = findElement(tree, (element) => element.props.id === "ci-diet-confirm-p_review")!;
  assert.ok(input);
  (input.props.onChange as (event: unknown) => void)({ target: { value: "123456789abc" } });
  tree = h.render();
  const approve = findElement(tree, (element) => element.type === "button" && element.props.children === REVIEW_DICTIONARIES.en["plan.approve"])!;
  assert.ok(approve);
  assert.equal(approve.props.disabled, false);
  (approve.props.onClick as () => void)(); await h.settle();
  assert.equal(calls.filter((call) => call.action === "approve").length, 1);
  assert.equal(calls.some((call) => call.action === "apply"), false);
  assert.equal(calls.find((call) => call.action === "approve")!.confirmation, "123456789abc");
  stale = true;
  const refresh = findElement(h.render(), (element) => element.type === "button" && element.props.children === REVIEW_DICTIONARIES.en["page.refresh"])!;
  (refresh.props.onClick as () => void)(); await h.settle();
  const staleApprove = findElement(h.render(), (element) => element.type === "button" && element.props.children === REVIEW_DICTIONARIES.en["plan.approve"])!;
  assert.equal(staleApprove.props.disabled, true);
});

test("review discards an older session response when current chat changes", async () => {
  let finish: (value: unknown) => void = () => {};
  const h = reviewHarness(async (payload) => payload.sessionId === "session-one"
    ? new Promise((resolve) => { finish = resolve; })
    : { root: "new-workspace", bindingId: null, localApplyEnabled: false, report: null, plans: [], changes: [] });
  h.render(); await h.settle();
  h.session("session-two"); h.render(); await h.settle();
  finish({ root: "old-workspace", bindingId: null, localApplyEnabled: false, report: null, plans: [], changes: [] });
  await h.settle();
  const rendered = JSON.stringify(h.render());
  assert.ok(rendered.includes("new-workspace"));
  assert.equal(rendered.includes("old-workspace"), false);
});

test("the action bar sits outside the scrolling page body", () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value: { rules: ["CD001"], stateDir: "" } }),
    subscribe: () => () => {},
    mutate: async () => true,
  };
  const tree = renderPage(fake.react, loaded.sections[0]!.component, { form, t: (key: string) => key });
  const page = findElement(tree, (element) => element.props.className === "ci-diet-page ci-diet-settings-page");
  assert.ok(page !== undefined, "the page frame is missing");
  const children = page.props.children as FakeElement[];
  assert.ok(Array.isArray(children), "the page frame needs its body and footer");
  const bodyIndex = children.findIndex((child) => child.props.className === "ci-diet-body");
  const actionsIndex = children.findIndex((child) => child.props.className === "ci-diet-actions");
  assert.ok(bodyIndex >= 0, "the scrolling body is missing");
  assert.equal(actionsIndex, bodyIndex + 1, "the action bar must be a sibling after the body");
  assert.equal(findElement(children[bodyIndex], (element) => element.props.className === "ci-diet-actions"), undefined);
});

test("the page saves against the revision it started editing", async () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  let revision = 1;
  const calls: { ops: readonly unknown[]; revision: number | undefined }[] = [];
  let unsetCalls = 0;
  const form = {
    getSnapshot: () => ({
      status: "ready",
      writable: true,
      revision,
      value: { rules: ["CD001", "CD002", "CD004"], stateDir: "" },
      user: { stateDir: "D:/legacy" },
    }),
    subscribe: () => () => {},
    mutate: async (ops: readonly unknown[], expected?: number) => { calls.push({ ops, revision: expected }); return true; },
    unset: async () => { unsetCalls += 1; return true; },
  };
  const component = loaded.sections[0]!.component;
  const props = { form, t: (key: string) => key };
  let tree = renderPage(fake.react, component, props);
  const rule = findElement(tree, (element) => element.props["aria-label"] === "field.ruleCD005");
  assert.ok(rule !== undefined, "the rule checkbox is missing");
  (rule.props.onChange as () => void)();
  tree = renderPage(fake.react, component, props);
  revision = 2;
  tree = renderPage(fake.react, component, props);
  const reset = findElement(tree, (element) => element.type === "button" && element.props.children === "page.reset");
  assert.ok(reset !== undefined, "the reset button is missing");
  (reset.props.onClick as () => void)();
  tree = renderPage(fake.react, component, props);
  const save = findElement(tree, (element) => element.type === "button" && element.props.children === "page.save");
  assert.ok(save !== undefined, "the save button is missing");
  (save.props.onClick as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.revision, 1);
  assert.equal(unsetCalls, 0);
  const ops = calls[0]!.ops as { op: string; path: readonly string[]; value: unknown }[];
  const set = ops.find((op) => op.path[0] === "rules");
  assert.deepEqual(Array.from(set?.value as readonly string[]), ["CD001", "CD002", "CD004", "CD005"]);
  const unset = ops.find((op) => op.op === "unset");
  assert.equal(unset?.op, "unset");
  assert.deepEqual(Array.from(unset?.path as string[]), ["stateDir"]);
});

test("editing a field replaces its staged reset", async () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  const calls: { ops: readonly unknown[] }[] = [];
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value: { stateDir: "" }, user: { stateDir: "D:/legacy" } }),
    subscribe: () => () => {},
    mutate: async (ops: readonly unknown[]) => { calls.push({ ops }); return true; },
  };
  const component = loaded.sections[0]!.component;
  const props = { form, t: (key: string) => key };
  let tree = renderPage(fake.react, component, props);
  const reset = findElement(tree, (element) => element.type === "button" && element.props.children === "page.reset");
  assert.ok(reset !== undefined, "the reset button is missing");
  (reset.props.onClick as () => void)();
  tree = renderPage(fake.react, component, props);
  const input = findElement(tree, (element) => element.type === "input" && element.props["aria-label"] === "field.stateDir");
  assert.ok(input !== undefined, "the state directory input is missing");
  (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "D:/new" } });
  tree = renderPage(fake.react, component, props);
  const save = findElement(tree, (element) => element.type === "button" && element.props.children === "page.save");
  assert.ok(save !== undefined, "the save button is missing");
  (save.props.onClick as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.length, 1);
  const ops = calls[0]!.ops as { op: string; path: readonly string[]; value: unknown }[];
  assert.equal(ops.some((op) => op.op === "unset"), false);
  assert.deepEqual(Array.from(ops, (op) => [op.op, Array.from(op.path), op.value]), [["set", ["stateDir"], "D:/new"]]);
});

test("the draft batch stages resets as unset operations in field order", () => {
  const message = (key: string) => key;
  assert.deepEqual(collectSettingsEdits({}, message, ["historyMaxRuns", "stateDir"]).ops, [
    { op: "unset", path: ["stateDir"] },
    { op: "unset", path: ["historyMaxRuns"] },
  ]);
  assert.deepEqual(collectSettingsEdits({ rules: ["CD001"] }, message, ["stateDir"]).ops, [
    { op: "unset", path: ["stateDir"] },
    { op: "set", path: ["rules"], value: ["CD001"] },
  ]);
});

test("all six languages expose the same non-empty keys", () => {
  const expected = Object.keys(DICTIONARIES.en).sort();
  assert.ok(expected.length >= 40, "dictionary is unexpectedly small: " + expected.length);
  for (const code of ["ko", "zh", "zh-Hans", "hi", "es", "fr"] as const) {
    const dictionary = DICTIONARIES[code] as Record<string, string>;
    assert.deepEqual(Object.keys(dictionary).sort(), expected, code + " has a different key set");
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, "string", code + "." + key);
      assert.ok(value.trim().length > 0, code + "." + key + " is empty");
      assert.equal(value, value.trim(), code + "." + key + " has surrounding whitespace");
    }
  }
});

test("every field and rule label has a dictionary entry", () => {
  const dictionary = DICTIONARIES.en as Record<string, string>;
  for (const field of SETTINGS_FIELDS) {
    assert.ok(dictionary["field." + field.key] !== undefined, "missing label for " + field.key);
  }
  for (const id of RULE_CHOICES) {
    assert.ok(dictionary["field.rule" + id] !== undefined, "missing rule label for " + id);
  }
});

test("field descriptors cover every live setting under a known group", () => {
  const keys = SETTINGS_FIELDS.map((field) => field.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const key of ["networkEnabled", "stateDir", "rules", "historyLookbackDays", "historyConcurrentRequests", "storageStoreMaxBytes", "storageReportDays", "billingIncludedMinutes", "billingAccountMinutesUsed"]) {
    assert.ok(keys.includes(key), "missing descriptor " + key);
  }
  for (const field of SETTINGS_FIELDS) {
    assert.ok(["general", "rules", "history", "storage", "billing"].includes(field.group));
    if (field.kind === "rules") assert.equal(field.key, "rules");
    if (field.kind === "number") assert.equal(typeof field.min, "number", field.key);
  }
});

test("the draft batch rejects contract violations before any write", () => {
  const message = (key: string, params: Record<string, string | number> = {}) => key + JSON.stringify(params);
  const batch = collectSettingsEdits({ historyLookbackDays: "31" }, message);
  assert.equal(batch.ops.length, 0);
  assert.match(batch.errors.historyLookbackDays!, /page\.tooLarge\{"max":30\}/);

  assert.equal(collectSettingsEdits({ historyConcurrentRequests: "0" }, message).errors.historyConcurrentRequests!.startsWith("page.tooSmall"), true);
  assert.equal(collectSettingsEdits({ historyConcurrentRequests: "2.5" }, message).errors.historyConcurrentRequests!.startsWith("page.invalidInteger"), true);
  assert.equal(collectSettingsEdits({ historyMaxRuns: "" }, message).errors.historyMaxRuns!.startsWith("page.invalidNumber"), true);
  assert.equal(collectSettingsEdits({ historyMaxRuns: "many" }, message).errors.historyMaxRuns!.startsWith("page.invalidNumber"), true);
  assert.deepEqual(collectSettingsEdits({ notASetting: "1" }, message).ops, []);
  assert.equal(collectSettingsEdits({ rules: [] }, message).errors.rules!.startsWith("page.noRules"), true);
  assert.match(collectSettingsEdits({ rules: ["CD999"] }, message).errors.rules!, /page\.unknownRule\{"rule":"CD999"\}/);
});

test("the draft batch keeps valid edits in field order and preserves switches", () => {
  const batch = collectSettingsEdits({ networkEnabled: true, rules: ["CD004", "CD001"], stateDir: "D:/state", historyMaxRuns: 50, billingIncludedMinutes: 2000 }, (key) => key);
  assert.deepEqual(batch.errors, {});
  assert.deepEqual(batch.ops, [
    { op: "set", path: ["networkEnabled"], value: true },
    { op: "set", path: ["stateDir"], value: "D:/state" },
    { op: "set", path: ["rules"], value: ["CD001", "CD004"] },
    { op: "set", path: ["historyMaxRuns"], value: 50 },
    { op: "set", path: ["billingIncludedMinutes"], value: 2000 },
  ]);
});

test("account input edits distinguish missing values from explicit zero", () => {
  const batch = collectSettingsEdits({ billingIncludedMinutes: "", billingAccountMinutesUsed: "0", billingEnabled: true }, key => key);
  assert.deepEqual(batch.errors, {});
  assert.deepEqual(batch.ops, [
    { op: "set", path: ["billingIncludedMinutes"], value: null },
    { op: "set", path: ["billingAccountMinutesUsed"], value: 0 },
  ]);
  assert.equal(SETTINGS_FIELDS.some(field => field.key === "billingEnabled"), false);
  assert.equal(collectSettingsEdits({ billingIncludedMinutes: "9007199254740992" }, key => key).ops.length, 0);
  assert.deepEqual(collectSettingsEdits({ billingIncludedMinutes: null }, key => key).ops[0], batch.ops[0]);
});

test("account setup saves without a switch and clearing or resetting returns to automatic mode", async () => {
  const fake = fakeReact();
  const component = loadBundle(fake.react).sections[0]!.component;
  const value: Record<string, unknown> = { billingIncludedMinutes: null, billingAccountMinutesUsed: null };
  const user: Record<string, unknown> = {};
  const calls: { ops: unknown; revision: unknown }[] = [];
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 7, value, user }),
    subscribe: () => () => {},
    mutate: async (ops: { op: string; path: string[]; value?: unknown }[], revision: number) => {
      calls.push({ ops, revision });
      for (const op of ops) { value[op.path[0]!] = op.op === "unset" ? null : op.value; user[op.path[0]!] = op.value; }
      return true;
    },
  };
  const render = () => renderPage(fake.react, component, { form, t: (key: string) => key });
  const input = (key: string) => findElement(render(), e => e.props.id === "ci-diet-" + key)!;
  const type = (key: string, text: string) => (input(key).props.onChange as (event: unknown) => void)({ target: { value: text } });
  const save = async () => {
    (findElement(render(), e => e.props.className === "ci-diet-save")!.props.onClick as () => void)();
    await new Promise(resolve => setImmediate(resolve));
  };
  const advanced = findElement(render(), e => e.type === "section" && e.props.className === "ci-diet-account")!;
  assert.ok(advanced);
  assert.equal(findElement(input("panel-billing"), e => e.type === "details"), undefined);
  assert.ok(JSON.stringify(advanced).includes("billing.advanced"));
  for (const key of ["billingIncludedMinutes", "billingAccountMinutesUsed"]) {
    assert.equal(findElement(advanced.props.children, e => e.props.id === "ci-diet-" + key)!.props.value, "");
  }
  assert.equal(input("billingIncludedMinutes").props.value, "");
  assert.ok(JSON.stringify(render()).includes("billing.auto"));
  type("billingIncludedMinutes", "0");
  assert.ok(JSON.stringify(render()).includes("billing.partial"));
  assert.ok(JSON.stringify(render()).includes("billing.auto"));
  type("billingAccountMinutesUsed", "0");
  assert.ok(JSON.stringify(render()).includes("billing.ready"));
  assert.ok(JSON.stringify(render()).includes("billing.remaining · 0"));
  await save();
  assert.equal(value.billingIncludedMinutes, 0);
  assert.equal(value.billingAccountMinutesUsed, 0);
  type("billingAccountMinutesUsed", "");
  assert.ok(JSON.stringify(render()).includes("billing.auto"));
  await save();
  assert.equal(value.billingAccountMinutesUsed, null);
  type("billingAccountMinutesUsed", "2100");
  assert.ok(JSON.stringify(render()).includes("billing.over · 2,100"));
  await save();
  const row = findElement(render(), e => e.props.className === "ci-diet-row" && !!findElement(e.props.children, c => c.props.id === "ci-diet-billingIncludedMinutes"))!;
  (findElement(row.props.children, e => e.props.className === "ci-diet-reset")!.props.onClick as () => void)();
  assert.equal(input("billingIncludedMinutes").props.value, "");
  assert.ok(JSON.stringify(render()).includes("billing.auto"));
  await save();
  assert.equal(value.billingIncludedMinutes, null);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { ops: [{ op: "unset", path: ["billingIncludedMinutes"] }], revision: 7 });
});

test("review shows uncertain savings instead of a zero dollar estimate", async () => {
  const h = reviewHarness(async () => ({ root: "C:/workspace", bindingId: "b_one", report: {
    reportId: "report_one", findings: [], metrics: {
      observedRunnerSeconds: { status: "known", value: 62, basis: "observed", reason: null },
      estimatedMarginalUsd: { status: "unknown", value: null, basis: "allowance_unknown", reason: "BILLING_ESTIMATE_UNCONFIGURED" },
    },
  }, plans: [], changes: [] }));
  h.render(); await h.settle();
  const tree = JSON.stringify(h.render());
  assert.ok(tree.includes(REVIEW_DICTIONARIES.en["metric.allowanceUnknown"]));
  assert.ok(tree.includes("62 s"));
  assert.equal(tree.includes("0.000000"), false);
});

test("overview explains a shared history gap once and keeps known zero durations visible", async () => {
  const missing = { status: "unknown", value: null, basis: "static", reason: "NO_HISTORY" };
  const h = reviewHarness(async () => ({ root: "/repo", bindingId: "b", report: {
    mode: "static", reportId: "report_one", findings: [], metrics: {
      observedRunnerSeconds: { status: "known", value: 0, basis: "observed", reason: null },
      queueSeconds: missing, executionSpanSeconds: missing,
    },
  }, plans: [], changes: [] }));
  h.render(); await h.settle();
  const tree = h.render();
  const list = findElement(tree, e => e.type === "dl" && e.props.className === "ci-diet-missing");
  assert.ok(list);
  const text = JSON.stringify(list.props.children, ["children", "props"]);
  assert.ok(text.includes(REVIEW_DICTIONARIES.en["metric.queueSeconds"]));
  assert.ok(text.includes(REVIEW_DICTIONARIES.en["metric.executionSpanSeconds"]));
  assert.equal(text.split(REVIEW_DICTIONARIES.en["cost.needHistory"]).length, 2);
  assert.ok(findElement(tree, e => e.props.className === "ci-diet-metric-val" && e.props.children === "0 s"));
});

test("the section styles follow the host theme instead of a local palette", () => {
  assert.match(CSS_TEXT, /\.ci-diet-body \{[^}]*flex: 1 1 auto[^}]*overflow-y: auto/);
  assert.match(CSS_TEXT, /\.ci-diet-actions \{[^}]*flex: 0 0 auto/);
  assert.equal(/position:\s*(sticky|fixed)/.test(CSS_TEXT), false, "the page must not stick to the settings viewport");
  assert.match(CSS_TEXT, /settings-card-fill/);
  assert.match(CSS_TEXT, /settings-card-stroke/);
  assert.match(CSS_TEXT, /button-primary-fill/);
  assert.match(CSS_TEXT, /label-primary-foreground/);
  assert.match(CSS_TEXT, /border-l2/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(CSS_TEXT), false, "the stylesheet must not carry fallback colours");
});

test("the stylesheet installs once and cleans up its own tag", () => {
  const installed: { textContent: string; readonly attributes: Record<string, string>; removed: boolean; remove(): void; setAttribute(name: string, value: string): void } = {
    textContent: "",
    attributes: {},
    removed: false,
    remove() { this.removed = true; },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  let current: typeof installed | null = null;
  const doc = {
    head: { appendChild(node: typeof installed) { current = node; } },
    querySelector() { return current; },
    createElement() { return installed; },
  };
  const cleanup = installStyles(doc);
  assert.equal(current, installed);
  assert.equal(installed.textContent, CSS_TEXT);
  assert.ok(STYLE_ATTRIBUTE in installed.attributes);
  const secondCleanup = installStyles(doc);
  assert.equal(installed.removed, false);
  cleanup();
  assert.equal(installed.removed, true);
  secondCleanup();
});

test("the draft discard action is named as a discarding action in every language", () => {
  assert.equal(DICTIONARIES.en["page.discard"], "Discard changes");
  assert.equal(DICTIONARIES.ko["page.discard"], "변경 취소");
  assert.notEqual(DICTIONARIES.ko["page.discard"], "되돌리기");
  assert.equal(DICTIONARIES.zh["page.discard"], "放弃更改");
  assert.equal(DICTIONARIES["zh-Hans"]["page.discard"], "放弃更改");
});


test("tabs keep edits across groups and save one batch against the first revision", async () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  let revision = 7;
  const calls: { ops: unknown[]; revision: number | undefined }[] = [];
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision,
      value: { stateDir: "", historyMaxRuns: 100, storageReportDays: 90 } }),
    subscribe: () => () => {},
    mutate: async (ops: unknown[], expected?: number) => { calls.push({ ops, revision: expected }); return false; },
  };
  const render = () => renderPage(fake.react, loaded.sections[0]!.component, { form, t: (key: string) => key });
  const clickTab = (group: string) => {
    const tab = findElement(render(), (e) => e.props.id === "ci-diet-tab-" + group)!;
    (tab.props.onClick as () => void)();
  };
  const edit = (key: string, value: string) => {
    const input = findElement(render(), (e) => e.props.id === "ci-diet-" + key)!;
    (input.props.onChange as (event: unknown) => void)({ target: { value } });
  };
  clickTab("history"); edit("historyMaxRuns", "50");
  revision = 8;
  clickTab("storage"); edit("storageReportDays", "30");
  clickTab("history");
  let tree = render();
  assert.equal(findElement(tree, (e) => e.props.id === "ci-diet-historyMaxRuns")!.props.value, "50");
  for (const group of ["general", "rules", "history", "storage", "billing"]) {
    const panel = findElement(tree, (e) => e.props.id === "ci-diet-panel-" + group)!;
    assert.equal(panel.props.hidden, group !== "history");
    assert.equal(panel.props["aria-labelledby"], "ci-diet-tab-" + group);
  }
  const save = findElement(tree, (e) => e.props.className === "ci-diet-save")!;
  await (save.props.onClick as () => void)(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.revision, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0]!.ops)), [
    { op: "set", path: ["historyMaxRuns"], value: 50 },
    { op: "set", path: ["storageReportDays"], value: 30 },
  ]);
  tree = render();
  assert.ok(findElement(tree, (e) => e.props.children === "page.conflict"));
  clickTab("storage");
  assert.equal(findElement(render(), (e) => e.props.id === "ci-diet-storageReportDays")!.props.value, "30");
  const discard = findElement(render(), (e) => e.props.className === "ci-diet-discard")!;
  (discard.props.onClick as () => void)();
  assert.equal(findElement(render(), (e) => e.props.id === "ci-diet-storageReportDays")!.props.value, "90");
});

test("saving an invalid field in another tab opens that tab and makes no mutation", () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  let writes = 0;
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value: { historyLookbackDays: 7 } }),
    subscribe: () => () => {}, mutate: async () => { writes++; return true; },
  };
  const render = () => renderPage(fake.react, loaded.sections[0]!.component, { form, t: (key: string) => key });
  const input = findElement(render(), (e) => e.props.id === "ci-diet-historyLookbackDays")!;
  (input.props.onChange as (event: unknown) => void)({ target: { value: "31" } });
  const save = findElement(render(), (e) => e.props.className === "ci-diet-save")!;
  (save.props.onClick as () => void)();
  const tree = render();
  assert.equal(writes, 0);
  assert.equal(findElement(tree, (e) => e.props.id === "ci-diet-panel-history")!.props.hidden, false);
  assert.equal(findElement(tree, (e) => e.props.id === "ci-diet-historyLookbackDays")!.props["aria-invalid"], true);
  assert.ok(findElement(tree, (e) => e.props.id === "ci-diet-error-historyLookbackDays"));
});

test("tab keyboard navigation wraps and focuses the selected tab", () => {
  const fake = fakeReact();
  const loaded = loadBundle(fake.react);
  const form = { getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value: {} }),
    subscribe: () => () => {}, mutate: async () => true };
  const render = () => renderPage(fake.react, loaded.sections[0]!.component, { form, t: (key: string) => key });
  let focused = -1;
  let prevented = 0;
  const tabs = Array.from({ length: 5 }, (_, index) => ({ focus: () => { focused = index; } }));
  const send = (id: string, key: string) => {
    const tab = findElement(render(), (e) => e.props.id === "ci-diet-tab-" + id)!;
    (tab.props.onKeyDown as (event: unknown) => void)({ key, preventDefault: () => { prevented++; },
      currentTarget: { parentElement: { querySelectorAll: () => tabs } } });
  };
  send("general", "ArrowLeft");
  assert.equal(focused, 4);
  assert.equal(findElement(render(), (e) => e.props.id === "ci-diet-tab-billing")!.props["aria-selected"], true);
  send("billing", "Home"); assert.equal(focused, 0);
  send("general", "End"); assert.equal(focused, 4);
  assert.equal(prevented, 3);
});

test("review displays observed spans, the modeled bottleneck switch and matched cache costs separately", async () => {
  const phase = (id: number, runner: number, span: number) => ({
    selectedRuns: 1, successes: 1, reliabilitySamples: 1, timingSamples: 1, successRate: 1, rerunRate: 0,
    meanSuccessfulRunnerSeconds: runner, medianSuccessfulRunnerSeconds: runner, observedExecutionSpan: { samples: 1, medianSeconds: span },
    runs: [{ id, observation: { jobs: [{ seconds: runner }] } }],
  });
  const cache = (install: number) => ({ samples: 1, medianSetupSeconds: 5, medianInstallSeconds: install, medianCacheSeconds: 9,
    medianTotalSeconds: install + 14, medianRestoreSeconds: 4, medianSaveSeconds: 5, restoreSamples: 1, saveSamples: 1 });
  const empty = { samples: 0, medianSetupSeconds: null, medianInstallSeconds: null, medianCacheSeconds: null, medianTotalSeconds: null,
    medianRestoreSeconds: null, medianSaveSeconds: null, restoreSamples: 0, saveSamples: 0 };
  const before = cache(20), after = cache(10);
  const h = reviewHarness(async () => ({
    root: "C:/workspace", bindingId: "b_one", localApplyEnabled: false, networkEnabled: false, report: null, plans: [],
    changes: [{ changeId: "change_one", workflowPath: ".github/workflows/ci.yml", state: "APPLIED", measurement: {
      measuredAt: "2026-10-25T01:00:00Z", effect: { changeId: "change_one", comparable: true, comparisonStatus: "verified-transition",
        transition: { lastBefore: { createdAt: "2026-10-24T23:00:00Z" }, firstAfter: { createdAt: "2026-10-25T00:20:00Z" },
          historyThrough: "2026-10-25T01:00:00Z" },
        observedReductionSeconds: 55, observedMedianReductionSeconds: 55, before: phase(1, 220, 190), after: phase(2, 165, 160),
        confidence: { environmentMatchRate: 1, medianReductionInterval: null, reason: "SEVEN_TIMINGS_PER_PHASE_REQUIRED",
          before: { q1Seconds: 220, q3Seconds: 220, outlierRunIds: [] }, after: { q1Seconds: 165, q3Seconds: 165, outlierRunIds: [] } },
        criticalPathScenario: { status: "known", baselineSeconds: 130, scenarioSeconds: 100, reductionSeconds: 30,
          beforeSamples: 1, afterSamples: 1, pathChanged: true, baselineJobs: ["build"], scenarioJobs: ["lint"],
          baselineJobCount: 1, scenarioJobCount: 1 },
        cacheCount: 1, cache: [{ jobIdentity: "build", jobName: "Build", manager: "npm", directory: ".",
          before: { ...before, warm: before, cold: empty, unknown: empty }, after: { ...after, warm: after, cold: empty, unknown: empty },
          states: [{ state: "warm", before, after, reductionSeconds: 10 }, { state: "cold", before: empty, after: empty, reductionSeconds: null },
            { state: "unknown", before: empty, after: empty, reductionSeconds: null }] }], blockers: [], warnings: [],
      } } }],
  }));
  h.render(); await h.settle();
  const tree = h.render();
  assert.equal(findElement(tree, e => e.type === "details"), undefined);
  for (const [label, beforeValue, afterValue] of [
    ["Q1–Q3", "220.0–220.0 s", "165.0–165.0 s"],
    ["Observed execution span", "190.0 s (n=1)", "160.0 s (n=1)"],
    ["Install", "20.0 s", "10.0 s"],
    ["Restore step", "4.0 s (n=1)", "4.0 s (n=1)"],
    ["Save step", "5.0 s (n=1)", "5.0 s (n=1)"],
  ]) {
    const row = findElement(tree, e => e.type === "tr" && !!findElement(e.props.children,
      c => c.type === "th" && c.props.children === label));
    assert.ok(row, label);
    const cells = row.props.children;
    assert.ok(Array.isArray(cells));
    assert.deepEqual(Array.from(cells, c => c.props.children), [label, beforeValue, afterValue]);
  }
  const rendered = JSON.stringify(tree);
  for (const text of ["Comparable run pairs 100.0%", "Need 7 timings per phase", "Observed runner time reduction",
    "130.0 s → 100.0 s", "Critical path changed", "build → lint"]) {
    assert.ok(rendered.includes(text), text);
  }
});

test("portfolio review requires an explicit collection and clears results on session change", async () => {
  const id = "pc_" + "a".repeat(32);
  const calls: Record<string, unknown>[] = [];
  const window = { from: "2026-12-03T00:00:00Z", to: "2026-12-09T23:59:59Z" };
  const h = reviewHarness(async payload => {
    calls.push(payload);
    if (payload.action === "portfolio") return { portfolio: { id, asOf: window.to, window, priorWindow: window,
      ranked: [{ repository: "owner/one", deltaSeconds: 12, newFindings: 1, recurring: 0 }],
      excluded: [{ repository: "owner/two", reason: "INCOMPLETE_HISTORY", previous: false }] } };
    return { root: "/repo", bindingId: null, plans: [], changes: [], report: null };
  });
  h.render(); await h.settle();
  const open = () => findElement(h.render(), e => e.type === "button" && e.props.children === "View collection")!;
  assert.equal(open().props.disabled, true);
  const input = findElement(h.render(), e => e.props["aria-label"] === "Collection ID")!;
  (input.props.onChange as (event: unknown) => void)({ target: { value: id } });
  assert.equal(open().props.disabled, false);
  assert.equal(calls.length, 1);
  await (open().props.onClick as () => Promise<void>)();
  assert.equal(calls[1]?.action, "portfolio");
  assert.equal(calls[1]?.id, id);
  assert.match(JSON.stringify(h.render()), /owner\/one.*INCOMPLETE_HISTORY/);
  h.session("session-two"); h.render(); await h.settle();
  assert.doesNotMatch(JSON.stringify(h.render()), /owner\/one/);
  assert.equal(calls.filter(c => c.action === "portfolio").length, 1);
});

test("dashboard links to the selected change and prefills suggested runs without measuring", async () => {
  const calls: Record<string, unknown>[] = [];
  let available = true;
  const h = reviewHarness(async payload => {
    calls.push(payload);
    if (payload.action === "suggest" && !available) return {
      state: "no-comparable-samples", verified: null, before: [], after: [], scope: null, historyThrough: null,
      excluded: [{ id: "21", phase: "after", reason: "DUPLICATE_COMMIT" }], excludedCount: 1,
    };
    if (payload.action === "suggest") return {
      state: "ready", verified: { proposalId: "sha256:" + "b".repeat(64), transition: {
        lastBefore: { createdAt: "2026-10-24T23:50:00Z" }, firstAfter: { createdAt: "2026-10-25T00:02:00Z" },
        historyThrough: "2026-10-25T00:30:00Z",
      } }, before: [{ id: 10, attempt: 1, conclusion: "success" }], after: [{ id: 20, attempt: 1, conclusion: "success" }],
      excluded: [], excludedCount: 0, scope: { branch: "main", event: "push", pullRequest: null }, historyThrough: null,
    };
    return { root: "/repo", bindingId: "b_one", networkEnabled: true, report: null, plans: [],
      pages: { planCount: 0, changeCount: 1, historyCount: 0 },
      dashboard: { remeasure: 1 }, tasks: [{ stage: "remeasure", id: "c_task", file: "ci.yml", reason: "NEW_SAMPLES" }],
      changes: payload.section === "change" ? [{ changeId: "c_task", workflowPath: "ci.yml", state: "APPLIED", measurement: null }] : [] };
  });
  h.render(); await h.settle();
  const link = findElement(h.render(), e => e.type === "button" && e.props.children === "Remeasure · ci.yml");
  assert.ok(link);
  (link.props.onClick as () => void)(); await h.settle();
  assert.deepEqual(calls.map(p => [p.action, p.section, p.id]), [
    ["load", undefined, undefined], ["load", "change", "c_task"], ["suggest", undefined, "c_task"],
  ]);
  assert.ok(findElement(h.render(), e => e.type === "input" && e.props.value === "20"));
  assert.ok(findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["measure.action"] && !e.props.disabled));
  available = false;
  const suggest = () => findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["measure.suggest"])!;
  (suggest().props.onClick as () => void)(); await h.settle();
  assert.ok(!findElement(h.render(), e => e.type === "input" && e.props.value === "20"));
  assert.ok(findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["measure.action"] && !!e.props.disabled));
  assert.match(JSON.stringify(h.render()), /Another run already represents this commit/);
  const manual = findElement(h.render(), e => e.type === "input" && e.props["aria-label"] === "After c_task")!;
  (manual.props.onChange as (event: unknown) => void)({ target: { value: "19" } });
  (suggest().props.onClick as () => void)(); await h.settle();
  assert.ok(findElement(h.render(), e => e.type === "input" && e.props.value === "19"));
  assert.ok(!calls.some(call => call.action === "measure"));
});

test("review measurement shows signed samples and only collects explicitly selected runs", async () => {
  const calls: Record<string, unknown>[] = [];
  let blocked = false;
  const summary = (id: number, seconds: number) => ({ selectedRuns: 1, timingSamples: blocked ? 0 : 1, reliabilitySamples: 1, successes: 1, failures: 0, otherConclusions: 0,
    successRate: 1, rerunRate: 0, meanSuccessfulRunnerSeconds: blocked ? null : seconds, medianSuccessfulRunnerSeconds: blocked ? null : seconds, runs: [{ id, observation: { jobs: [{ seconds }] } }] });
  const h = reviewHarness(async (payload) => {
    calls.push(payload);
    if (payload.action === "suggest") return {
      state: "ready", verified: { proposalId: "sha256:" + "a".repeat(64), transition: {
        lastBefore: { createdAt: "2026-10-24T23:50:00Z" }, firstAfter: { createdAt: "2026-10-25T00:02:00Z" },
        historyThrough: "2026-10-25T00:30:00Z",
      } }, before: [{ id: 10, attempt: 1, conclusion: "success" }], after: [{ id: 20, attempt: 2, conclusion: "success" }],
      excluded: [{ id: "30", phase: "after", reason: "WORKFLOW_HASH_MISMATCH" }], excludedCount: 1,
      scope: { branch: "main", event: "push", pullRequest: null }, historyThrough: "2026-10-25T00:00:00Z",
    };
    if (payload.action !== "load") return { state: "measured" };
    return { root: "C:/workspace", bindingId: "b_one", localApplyEnabled: false, networkEnabled: true, report: null, plans: [],
      changes: [{ changeId: "change_one", workflowPath: ".github/workflows/ci.yml", state: "APPLIED", measurement: {
        measuredAt: "2026-10-25T00:00:00Z", effect: { changeId: "change_one", comparable: !blocked, transition: null, comparisonStatus: blocked ? "blocked" : "exploratory",
          observedReductionSeconds: blocked ? null : -5, observedMedianReductionSeconds: blocked ? null : -5, cache: [], cacheCount: 0, before: summary(1, 30), after: summary(2, 35),
          blockers: blocked ? ["DIFFERENT_JOBS_OR_RUNNERS"] : [], warnings: ["USER_SELECTED_SAMPLES_MAY_BE_BIASED"] } } }] };
  });
  h.render(); await h.settle();
  let tree = h.render();
  assert.ok(JSON.stringify(tree).includes("-5.0"));
  assert.ok(JSON.stringify(tree).includes("USER_SELECTED_SAMPLES_MAY_BE_BIASED"));
  assert.equal(findElement(tree, e => e.type === "details"), undefined);
  assert.ok(findElement(tree, e => e.type === "table"));
  assert.ok(findElement(tree, (e) => e.type === "svg"));
  const measureButton = () => findElement(h.render(), (e) => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["measure.action"])!;
  assert.equal(measureButton().props.disabled, true);
  for (const [phase, value] of [["before", "1"], ["after", "2"]]) {
    const input = findElement(h.render(), (e) => e.type === "input" && e.props["aria-label"] === REVIEW_DICTIONARIES.en[("measure." + phase) as keyof typeof REVIEW_DICTIONARIES.en] + " change_one")!;
    (input.props.onChange as (event: unknown) => void)({ target: { value } });
  }
  assert.equal(calls.filter((p) => p.action === "measure").length, 0);
  assert.equal(measureButton().props.disabled, false, "read-only measurement works while local apply is off");
  (measureButton().props.onClick as () => void)(); await h.settle();
  const request = calls.find((p) => p.action === "measure")!;
  assert.deepEqual([...request.beforeRuns as number[]], [1]);
  assert.deepEqual([...request.afterRuns as number[]], [2]);
  assert.equal(calls.some((p) => p.action === "approve" || p.action === "apply"), false);
  const suggest = findElement(h.render(), (e) => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["measure.suggest"])!;
  (suggest.props.onClick as () => void)(); await h.settle();
  assert.ok(JSON.stringify(h.render()).includes("Candidates filled in"));
  assert.ok(JSON.stringify(h.render()).includes("Added vs saved #20 (attempt 2)"));
  assert.ok(JSON.stringify(h.render()).includes("Removed vs saved #2 (attempt 1)"));
  assert.equal(calls.filter((p) => p.action === "measure").length, 1);
  (measureButton().props.onClick as () => void)(); await h.settle();
  const guided = calls.filter((p) => p.action === "measure")[1]!;
  assert.deepEqual([...guided.beforeRuns as number[]], [10]);
  assert.deepEqual([...guided.afterRuns as number[]], [20]);
  assert.equal(guided.proposalId, "sha256:" + "a".repeat(64));
  assert.ok(JSON.stringify(h.render()).includes("Observed transition bounds"));
  assert.ok(JSON.stringify(h.render()).includes("Exploratory comparison"));

  blocked = true;
  const refresh = findElement(h.render(), (e) => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["page.refresh"])!;
  (refresh.props.onClick as () => void)(); await h.settle();
  tree = h.render();
  assert.ok(JSON.stringify(tree).includes("DIFFERENT_JOBS_OR_RUNNERS"));
  assert.equal(findElement(tree, (e) => e.type === "svg"), undefined);
  assert.equal(JSON.stringify(tree).includes(REVIEW_DICTIONARIES.en["measure.delta"]), false);
});

test("review hides active findings until requested and links history to measurements", async () => {
  const calls: Record<string, unknown>[] = [];
  const record = {
    evaluation: { evaluationId: "e_one", verdict: "deferred", reason: "Wait for migration", at: "2026-12-10T00:00:00Z" },
    suppression: { expiresAt: "2099-01-01T00:00:00Z" },
    workflowPath: ".github/workflows/ci.yml", ruleId: "CD006",
    lifecycle: { planIds: ["p_review"], changes: [{ changeId: "c_review", state: "APPLIED", measuredAt: "2026-12-10T12:00:00Z" }] },
  };
  const h = reviewHarness(async (payload) => {
    calls.push(payload);
    const report = { reportId: "r_1", findings: [{ id: "f_one", ruleId: "CD006", title: "Hidden test candidate",
      suppression: "active", record, lifecycle: record.lifecycle }] };
    return { root: "C:/workspace", bindingId: "b_one", report, reviewHistory: [record],
      qualityReport: payload.quality === true ? { mode: "quality", reportId: "quality_report", findings: [] } : null,
      qualityRules: [{ ruleId: "CD005", candidates: 2, decided: 1, falsePositiveRate: 1, reasons: { COHORT_BELOW_5: 3 } }],
      plans: [REVIEW_PLAN], changes: [{ changeId: "c_review", state: "APPLIED" }] };
  });
  h.render(); await h.settle();
  const byText = (label: string) => findElement(h.render(), (element) => element.props.children === label);
  const candidates = () => (byText(REVIEW_DICTIONARIES.en["view.candidates"])!.props.onClick as () => void)();
  candidates();
  assert.equal(byText("Hidden test candidate"), undefined);
  const showHidden = byText("Show hidden findings (1)")!;
  assert.ok(showHidden);
  (showHidden.props.onClick as () => void)();
  assert.ok(byText("Hidden test candidate"));
  const measure = findElement(h.render(), (element) => element.props.href === "#ci-diet-effect-c_review");
  assert.ok(measure);
  (measure.props.onClick as () => void)();
  assert.ok(findElement(h.render(), (element) => element.props.id === "ci-diet-effect-c_review"));
  candidates();
  const quality = byText(REVIEW_DICTIONARIES.en["review.quality"])!;
  (quality.props.onClick as () => void)(); await h.settle();
  assert.equal(calls.at(-1)?.quality, true);
  assert.ok(byText("CD005 · 2 candidates · 1 decided · false-positive rate 100.0%"));
});

test("review loads a compact page, requests the selected plan and appends older rows", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = reviewHarness(async payload => {
    calls.push(payload);
    const base = { root: "/repo", bindingId: "b_one", localApplyEnabled: true, changes: [],
      pages: { plans: null, changes: null, history: null, planCount: 2, changeCount: 0, historyCount: 0 } };
    if (payload.section === "plan") return { ...base, plans: [REVIEW_PLAN] };
    if (payload.section === "plans") return { ...base, plans: [{ id: "p_old", deferred: true }] };
    return { ...base, pages: { ...base.pages, plans: "100:p_review" }, plans: [{ id: REVIEW_PLAN.id, deferred: true }] };
  });
  h.render(); await h.settle();
  const button = (label: string) => findElement(h.render(), e => e.type === "button" && e.props.children === label);
  const click = async (label: string) => {
    (button(label)!.props.onClick as () => void)();
    await h.settle();
  };
  assert.equal(calls[0]?.compact, true);
  assert.ok(!button(REVIEW_DICTIONARIES.en["plan.approve"]));
  await click(REVIEW_DICTIONARIES.en["prepare.view"]);
  assert.equal(calls[1]?.id, REVIEW_PLAN.id);
  assert.ok(button(REVIEW_DICTIONARIES.en["plan.approve"]));
  await click(REVIEW_DICTIONARIES.en["page.more"]);
  assert.equal(calls[2]?.after, "100:p_review");
  assert.ok(findElement(h.render(), e => e.props.id === "ci-diet-plan-p_old"));
  assert.ok(button(REVIEW_DICTIONARIES.en["plan.approve"]));
  assert.ok(!button(REVIEW_DICTIONARIES.en["page.more"]));
});

test("review separates recommendations and filters by rule, workflow, state and free text", async () => {
  const h = reviewHarness(async () => ({ root: "/repo", bindingId: "b", report: { reportId: "r",
    findings: [
      { id: "f1", title: "Cancel outdated CI", workflowPath: "ci.yml", ruleId: "CD001",
        priority: { score: 120, seconds: 160, runs: 1, evidenceLevel: "observed", level: "full", risk: "elevated", patchability: "eligible" } },
      { id: "f2", title: "Cache dependencies", workflowPath: "build.yml", ruleId: "CD006",
        priority: { score: null, seconds: null, risk: "standard", patchability: "review-only" } },
    ] } }));
  h.render(); await h.settle();
  const label = (value: string) => findElement(h.render(), e => e.props.children === value);
  (label("Candidates")!.props.onClick as () => void)();
  assert.ok(label("Recommended first"));
  assert.ok(label("Needs review"));
  assert.ok(label("Cache dependencies"));
  const select = (name: string, value: string) => {
    const element = findElement(h.render(), e => e.props["aria-label"] === name)!;
    (element.props.onChange as (event: unknown) => void)({ target: { value } });
  };
  for (const [key, value] of [["All rules", "CD001"], ["All workflows", "ci.yml"], ["All states", "eligible"], ["Search", "OUTDATED"]] as const) {
    select(key, value);
    assert.ok(label("Cancel outdated CI"));
    assert.ok(!label("Cache dependencies"));
    select(key, "");
    assert.ok(label("Cache dependencies"));
  }
  select("Search", "no-match");
  assert.ok(label("No matches"));
  (label("Results")!.props.onClick as () => void)();
  assert.ok(!label("Cancel outdated CI"));
  (label("Candidates")!.props.onClick as () => void)();
  assert.ok(label("Cancel outdated CI"));
});

test("currency preferences apply to review values without converting missing amounts", async () => {
  assert.deepEqual(collectSettingsEdits({ displayCurrency: "KRW" }, key => key).ops,
    [{ op: "set", path: ["displayCurrency"], value: "KRW" }]);
  assert.equal(collectSettingsEdits({ displayCurrency: "unknown" }, key => key).ops.length, 0);
  const h = reviewHarness(async () => ({ root: "/workspace", bindingId: "b", displayCurrency: "KRW", report: {
    reportId: "report_one", findings: [], metrics: {
      listPriceUsd: { status: "known", value: "1.070400", basis: "list", reason: null },
      estimatedMarginalUsd: { status: "unknown", value: null, basis: "allowance_unknown", reason: "BILLING_ESTIMATE_UNCONFIGURED" },
    },
  }, plans: [], changes: [] }));
  h.render(); await h.settle();
  const tree = JSON.stringify(h.render());
  assert.match(tree, /1\.070400 USD/);
  assert.match(tree, /≈ KRW\s1,440/);
  assert.match(tree, /ECB · 2026-12-18/);
  assert.doesNotMatch(tree, /KRW\s0/);
});

test("Korean review converts an existing report with no currency preference", async () => {
  const h = reviewHarness(async () => ({ root: "/workspace", bindingId: "b", report: {
    reportId: "report_one", findings: [], metrics: {
      listPriceUsd: { status: "known", value: "0.000001", basis: "list", reason: null },
    },
  }, plans: [], changes: [] }), REVIEW_DICTIONARIES.ko);
  h.render(); await h.settle();
  const tree = JSON.stringify(h.render());
  assert.match(tree, /0\.000001 USD/);
  assert.match(tree, /< KRW\s1/);
});

test("review separates GitHub monthly net usage from the modeled savings and reports missing access", async () => {
  for (const status of ["available", "permission"]) {
    const h = reviewHarness(async () => ({ root: "/workspace", bindingId: "b",
      monthlyUsage: { status, month: "2026-12", collectedAt: "2026-12-19T00:00:00Z",
        minutes: "600", grossUsd: "5", discountUsd: "2", netUsd: "3" },
      report: { reportId: "report_one", findings: [], metrics: {
        estimatedMarginalUsd: { status: "known", value: "0.000000", basis: "free", reason: null },
      } }, plans: [], changes: [] }), REVIEW_DICTIONARIES.ko);
    h.render(); await h.settle();
    const tree = JSON.stringify(h.render());
    assert.ok(tree.includes("0.000000 USD"));
    if (status === "available") {
      assert.match(tree, /600 min .*5 USD .*2 USD .*3 USD .*KRW/);
    } else {
      assert.match(tree, /GitHub 청구 정보 읽기 권한/);
      assert.doesNotMatch(tree, /600 min/);
    }
  }
});

test("cost advice is requested on demand and shows signed local prices", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = reviewHarness(async payload => {
    calls.push(payload);
    return { root: "/repo", bindingId: "b", plans: [], changes: [], report: {
      mode: "history", reportId: "r", findings: [], metrics: {},
    }, ...(payload.costs ? { costs: [{ key: "total", text: "", microUsd: -1070400 }] } : {}) };
  }, REVIEW_DICTIONARIES.ko);
  h.render(); await h.settle();
  assert.equal(calls[0]?.costs, undefined);
  const button = findElement(h.render(), el => el.type === "button" && el.props.children === REVIEW_DICTIONARIES.ko["advice.title"]);
  assert.ok(button);
  (button.props.onClick as () => void)();
  await h.settle();
  assert.equal(calls.at(-1)?.costs, true);
  const text = JSON.stringify(h.render());
  assert.match(text, /-1\.070400 USD/);
  assert.match(text, /KRW\s1,440/);
});

test("first visit offers one workspace diagnosis and renders saved metrics without another tool call", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = reviewHarness(async payload => {
    calls.push(payload);
    const started = payload.action === "diagnose";
    return { root: "/repo", bindingId: started ? "b" : null, plans: [], changes: [], networkEnabled: true,
      diagnosis: { status: started ? "synced" : "ready", workflows: 2, skipped: 0, findings: 1 },
      priceVersion: started ? "fixture-price" : null,
      report: started ? { mode: "history", reportId: "r", findings: [], metrics: {
        observedRunnerSeconds: { status: "known", value: 777, basis: "observed", reason: null },
      } } : null };
  }, REVIEW_DICTIONARIES.ko);
  h.render(); await h.settle();
  const button = findElement(h.render(), el => el.type === "button" && el.props.children === REVIEW_DICTIONARIES.ko["start.sync"]);
  assert.ok(button);
  (button.props.onClick as () => void)();
  await h.settle();
  assert.deepEqual(calls.map(c => c.action), ["load", "diagnose"]);
  assert.deepEqual(Object.keys(calls[1]!).sort(), ["action", "candidates", "sessionId"]);
  assert.equal(calls[1]!.candidates, true);
  const text = JSON.stringify(h.render());
  assert.ok(text.includes("fixture-price"));
  assert.ok(text.includes("777"));
  assert.ok(text.includes(REVIEW_DICTIONARIES.ko["start.synced"]));
});

test("review pricing follows the selected history or static report", async () => {
  const h = reviewHarness(async () => ({
    root: "/repo", bindingId: "binding", plans: [], changes: [],
    priceVersion: "history-rate-v1", staticPriceVersion: "static-rate-v2",
    report: { mode: "history", reportId: "history-id", findings: [], metrics: {} },
    staticReport: { mode: "static", reportId: "static-id", findings: [], metrics: {} },
  }));
  h.render(); await h.settle();
  const select = (key: "report.mode.static" | "report.mode.history") => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en[key]);
    assert.ok(button);
    (button.props.onClick as () => void)();
    return JSON.stringify(h.render());
  };
  assert.ok(JSON.stringify(h.render()).includes("history-rate-v1"));
  const local = select("report.mode.static");
  assert.ok(local.includes("static-id"));
  assert.ok(local.includes("static-rate-v2"));
  assert.ok(!local.includes("history-rate-v1"));
  const history = select("report.mode.history");
  assert.ok(history.includes("history-id") && history.includes("history-rate-v1"));
  assert.ok(!history.includes("static-rate-v2"));
});

test("refresh restores history metrics and cost advice when the selected static report expires", async () => {
  let hasStatic = true;
  const h = reviewHarness(async () => ({
    root: "/repo", bindingId: "binding", plans: [], changes: [],
    report: { mode: "history", reportId: "history-id", findings: [], metrics: {
      observedRunnerSeconds: { status: "known", value: 777, basis: "observed", reason: null },
    } },
    staticReport: hasStatic ? { mode: "static", reportId: "static-id", findings: [], metrics: {} } : null,
  }));
  h.render(); await h.settle();
  const click = (key: "report.mode.static" | "page.refresh") => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en[key]);
    assert.ok(button);
    (button.props.onClick as () => void)();
  };
  click("report.mode.static");
  assert.ok(JSON.stringify(h.render()).includes("static-id"));
  hasStatic = false;
  click("page.refresh");
  await h.settle();
  const tree = h.render();
  assert.ok(JSON.stringify(tree).includes("history-id"));
  assert.ok(JSON.stringify(tree).includes("777"));
  assert.ok(findElement(tree, e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en["advice.title"]));
});

test("candidate quality and retry data survive goal changes and overview requests", async () => {
  const h = reviewHarness(async payload => ({
    root: "/repo", bindingId: "binding", plans: [], changes: [],
    report: { mode: "history", reportId: "history-id", findings: [] },
    qualityReport: payload.quality ? { mode: "quality", reportId: "quality-id", findings: [] } : null,
    retries: payload.reliability ? [{ path: "ci.yml", job: "retry-job", seconds: 120, recoveries: 1, verdict: "unreviewed" }] : undefined,
  }));
  h.render(); await h.settle();
  const click = async (key: "view.candidates" | "view.overview" | "review.quality" | "advice.title" | "dashboard.title" | "start.scan") => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en[key]);
    assert.ok(button, key);
    (button.props.onClick as () => void)();
    await h.settle();
  };
  await click("view.candidates");
  await click("review.quality");
  assert.ok(JSON.stringify(h.render()).includes("quality-id"));
  const goal = findElement(h.render(), e => e.type === "select" && e.props["aria-label"] === REVIEW_DICTIONARIES.en["view.goal"]);
  assert.ok(goal);
  (goal.props.onChange as (event: unknown) => void)({ target: { value: "reliability" } });
  await h.settle();
  const checkCandidates = () => {
    const text = JSON.stringify(h.render());
    assert.ok(text.includes("retry-job"));
    assert.ok(text.includes("quality-id"));
    assert.ok(!text.includes(REVIEW_DICTIONARIES.en["review.qualityMissing"]));
  };
  checkCandidates();
  for (const action of ["advice.title", "dashboard.title"] as const) {
    await click("view.overview");
    await click(action);
    await click("view.candidates");
    checkCandidates();
  }
  await click("view.overview");
  await click("start.scan");
  await click("view.candidates");
  const selected = findElement(h.render(), e => e.type === "select" && e.props["aria-label"] === REVIEW_DICTIONARIES.en["view.goal"]);
  assert.equal(selected?.props.value, "cost");
});

test("a delayed refresh cannot overwrite a newer approval", async () => {
  let release: () => void = () => {};
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let loads = 0, approvals = 0;
  const h = reviewHarness(async payload => {
    if (payload.action === "approve") {
      approvals++;
      return { state: "approved" };
    }
    assert.equal(payload.action, "load");
    const plan = approvals ? { ...REVIEW_PLAN, state: "approved", approvalExpiresAt: REVIEW_PLAN.expiresAt } : REVIEW_PLAN;
    if (++loads === 2) await delayed;
    return { root: "/repo", bindingId: "binding", localApplyEnabled: true, report: null, plans: [plan], changes: [] };
  });
  const button = (key: "page.refresh" | "plan.approve" | "plan.apply") => {
    const found = findElement(h.render(), e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en[key]);
    assert.ok(found);
    return found.props;
  };
  h.render(); await h.settle();
  const input = findElement(h.render(), e => e.props.id === "ci-diet-confirm-p_review");
  assert.ok(input);
  (input.props.onChange as (event: unknown) => void)({ target: { value: "123456789abc" } });
  assert.equal(button("plan.approve").disabled, false);
  (button("page.refresh").onClick as () => void)();
  await h.settle();
  assert.equal(loads, 2);
  assert.equal(button("plan.approve").disabled, true);
  assert.equal(approvals, 0);
  release();
  await h.settle();
  assert.equal(button("plan.approve").disabled, false);
  (button("plan.approve").onClick as () => void)();
  await h.settle();
  assert.equal(loads, 3);
  assert.equal(approvals, 1);
  assert.equal(button("plan.apply").disabled, false);
});

test("overview uses live network permission independently of saved report source and candidates", async () => {
  for (const mode of ["static", "history"]) for (const networkEnabled of [false, true]) for (const hasFinding of [false, true]) {
    const h = reviewHarness(async () => ({
      root: "/repo", bindingId: "b", plans: [], changes: [], networkEnabled,
      report: { mode, reportId: "r", findings: hasFinding ? [{ id: "f", ruleId: "CD006" }] : [],
        coverage: { workflowDefinitions: { status: "complete" }, history: { status: mode === "history" ? "complete" : "unavailable" } } },
    }));
    h.render(); await h.settle();
    const tree = h.render();
    const expected = hasFinding ? "ci-diet review list" : mode === "history" ? "ci-diet report --report history"
      : networkEnabled ? "ci-diet analyze --network" : "ci-diet report --report static";
    assert.ok(findElement(tree, e => e.type === "code" && e.props.children === "→ " + expected), expected);
    assert.ok(findElement(tree, e => e.type === "button" && e.props.children === REVIEW_DICTIONARIES.en[networkEnabled ? "start.sync" : "start.scan"]));
    assert.equal(JSON.stringify(tree).includes(REVIEW_DICTIONARIES.en["start.enableNetwork"]), !networkEnabled);
  }
});

test("preview uses saved preflight mode and enabled rules without creating configuration edits", () => {
  const fake = fakeReact();
  const component = loadBundle(fake.react).sections[0]!.component;
  const value = { preflightEnabled: true, preflightBlocking: false, rules: ["CD006", "CD002"] };
  const form = {
    getSnapshot: () => ({ status: "ready", writable: true, revision: 1, value, user: {} }),
    subscribe: () => () => {},
    mutate: () => assert.fail("preview must not write settings"),
  };
  const page = () => renderPage(fake.react, component, { form, t: (key: string) => key });
  const preview = () => {
    const child = findElement(page(), e => typeof e.type === "function" && e.props.saved === value);
    assert.ok(child);
    return (child.type as (props: Record<string, unknown>) => FakeElement)(child.props);
  };
  const type = (command: string) => {
    const field = findElement(preview(), e => e.props.id === "ci-diet-preview");
    assert.ok(field);
    (field.props.onChange as (event: unknown) => void)({ target: { value: command } });
    return JSON.stringify(preview());
  };
  assert.match(type("git push"), /preview.advise · CD006"/);
  assert.match(type("npm publish"), /preview.match/);
  assert.match(type("git push --dry-run"), /preview.skip/);
  assert.match(type("echo hello"), /preview.skip/);
  value.preflightBlocking = true;
  assert.match(type("git push"), /preview.block/);
  value.rules = ["CD002"];
  assert.match(type("git push"), /preview.noRules/);
  assert.match(type("git push"), /preview.inactive/);
  value.preflightEnabled = false;
  assert.match(type("git push"), /preview.off/);
  assert.equal(findElement(page(), e => e.props.className === "ci-diet-save")?.props.disabled, true);
});

test("candidate controls page through the report and ignore late results after a filter change", async () => {
  const requests: Record<string, unknown>[] = [];
  const finding = (id: number) => ({ id: "f" + id, title: "Job " + id, ruleId: "CD006", workflowPath: "ci.yml" });
  const page = { total: 31, ranked: 0, matched: 31, offset: 0, hidden: 0, previous: null, next: "30:cursor",
    options: { rule: ["CD006"], workflow: ["ci.yml"], state: ["eligible"] } };
  const report = { reportId: "r", page, findings: Array.from({ length: 30 }, (_, i) => finding(i)) };
  const workspace = { root: "/repo", bindingId: "b" };
  let resolveLate!: (value: unknown) => void;
  const late = new Promise(resolve => { resolveLate = resolve; });
  const h = reviewHarness(async payload => {
    requests.push(payload);
    if (!payload.section) return { ...workspace, report };
    if (payload.after) return late;
    return { ...workspace, candidates: { ...report, page: { ...page, next: null, matched: 1 }, findings: [finding(30)] } };
  });
  h.render(); await h.settle();
  const click = (label: string) => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === label)!;
    (button.props.onClick as () => void)();
  };
  click("Candidates");
  assert.equal(requests[0]!.candidates, true);
  assert.ok(findElement(h.render(), e => e.props.children === "Job 29"));
  click("Next");
  h.render(); await h.settle();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.at(-1)!.after, "30:cursor");
  const rule = findElement(h.render(), e => e.props["aria-label"] === "All rules")!;
  (rule.props.onChange as (event: unknown) => void)({ target: { value: "CD006" } });
  h.render(); await h.settle();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(requests.at(-1)!.after, undefined);
  assert.ok(findElement(h.render(), e => e.props.children === "Job 30"));
  resolveLate({ ...workspace, candidates: report });
  await h.settle();
  assert.ok(!findElement(h.render(), e => e.props.children === "Job 29"));
  assert.ok(findElement(h.render(), e => e.props.children === "Job 30"));
});

test("review labels imported usage by range and keeps allowance estimates separate", async () => {
  const h = reviewHarness(async () => ({ root: "/workspace", bindingId: "b", billingUsage: true,
    csvUsage: { from: "2026-10-01", to: "2026-10-15", netUsd: "1.0704", savedAt: "2026-10-16T12:34:00Z" },
    report: { mode: "history", reportId: "report", findings: [], metrics: {
      estimatedMarginalUsd: { status: "unknown", value: null, basis: "allowance_unknown", reason: "BILLING_ESTIMATE_UNCONFIGURED" },
      actualBilledUsd: { status: "unknown", value: null, basis: "billing_not_queried", reason: "BILLING_NOT_QUERIED" },
    } }, plans: [], changes: [] }), REVIEW_DICTIONARIES.ko);
  h.render(); await h.settle();
  const text = JSON.stringify(h.render());
  assert.match(text, /CSV .*2026-10-01 – 2026-10-15 UTC .*1.0704 USD .*KRW.*2026-10-16 12:34 UTC/);
  assert.ok(text.includes(REVIEW_DICTIONARIES.ko["metric.allowanceUnknown"]));
  assert.ok(text.includes(REVIEW_DICTIONARIES.ko["cost.noInvoice"]));
  assert.doesNotMatch(text, /BILLING_NOT_QUERIED|allowance_unknown|0\.000000 USD/);
});

test("the overview shortcut opens the displayed report after quality review", async () => {
  const h = reviewHarness(async payload => ({
    root: "/repo", bindingId: "b", plans: [], changes: [],
    report: { mode: "static", reportId: "main-id", findings: [{ id: "f", ruleId: "CD006", title: "Review this workflow" }] },
    qualityReport: payload.quality ? { mode: "quality", reportId: "quality-id", findings: [] } : null,
  }));
  h.render(); await h.settle();
  const click = async (label: string) => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === label);
    assert.ok(button, label);
    (button.props.onClick as () => void)(); await h.settle();
  };
  const en = REVIEW_DICTIONARIES.en;
  await click(en["view.candidates"]);
  await click(en["review.quality"]);
  await click(en["view.overview"]);
  assert.match(JSON.stringify(h.render()), /Needs review · Review this workflow/);
  await click(en["view.candidates"] + " · 1");
  assert.match(JSON.stringify(h.render()), /Review this workflow/);
  assert.doesNotMatch(JSON.stringify(h.render()), /quality-id/);
});

test("opening a detail respects withdrawn billing consent when returning to overview", async () => {
  const h = reviewHarness(async payload => ({
    root: "/repo", bindingId: "b", billingUsage: !payload.section,
    pages: { planCount: 0, changeCount: 1, historyCount: 0 }, plans: [],
    changes: payload.section ? [{ changeId: "c", state: "APPLIED", workflowPath: "ci.yml" }] : [],
    dashboard: { collect: 1 }, tasks: [{ stage: "collect", id: "c", file: "ci.yml" }],
    report: { mode: "history", reportId: "r", findings: [] },
    csvUsage: { from: "2026-10-01", to: "2026-10-15", netUsd: "1.0704", savedAt: "2026-10-16T12:34:00Z" },
    costs: [{ key: "discount", text: "private rebate" }],
  }));
  h.render(); await h.settle();
  assert.match(JSON.stringify(h.render()), /1.0704 USD/);
  const click = async (text: string) => {
    const button = findElement(h.render(), e => e.type === "button" && e.props.children === text)!;
    (button.props.onClick as () => void)(); await h.settle();
  };
  await click(REVIEW_DICTIONARIES.en["dashboard.collect"] + " · ci.yml");
  await click(REVIEW_DICTIONARIES.en["view.overview"]);
  assert.doesNotMatch(JSON.stringify(h.render()), /private rebate|1.0704 USD/);
});
