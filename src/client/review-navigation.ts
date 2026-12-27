import { facets, type Facets, type Query } from "../shared/candidates.ts";
export { emptyQuery } from "../shared/candidates.ts";
import { convertedUsd, type Currency } from "../shared/currency.ts";
import * as React from "react";

const screens = ["overview", "candidates", "approvals", "results"] as const;
export type Screen = typeof screens[number];
type Translate = (key: string) => string;

export function navigation(screen: Screen, select: (view: Screen) => void, t: Translate) {
  return React.createElement("nav", { key: "screens", className: "ci-diet-tabs", "aria-label": t("page.title") },
    screens.map(view => React.createElement("button", { key: view, type: "button", className: "ci-diet-tab",
      "aria-pressed": screen === view, onClick: () => select(view) }, t("view." + view))));
}

export function filtered<T>(items: readonly T[], fields: (item: T) => Query, query: Query, update: (next: Query) => void, t: Translate) {
  const rows = items.map(item => ({ item, values: fields(item) }));
  const search = query.search.trim().toLowerCase();
  const visible = rows.filter(({ values }) => (!query.rule || query.rule === values.rule)
    && (!query.workflow || query.workflow === values.workflow) && (!query.state || query.state === values.state)
    && (!search || Object.values(values).join(" ").toLowerCase().includes(search))).map(row => row.item);
  const status = t("view.loaded") + " · " + visible.length + " / " + rows.length;
  return { visible, controls: filterControls(facets(rows.map(row => row.values)), query, update, t, status) };
}

export function filterControls(optionsByKey: Facets, query: Query, update: (next: Query) => void, t: Translate, status: string) {
  const props = (key: keyof Query) => ({
    key, className: "ci-diet-input", value: query[key], "aria-label": t("view." + key),
    onChange: (event: { target: { value: string } }) => update({ ...query, [key]: event.target.value }),
  });
  return React.createElement("div", { className: "ci-diet-filters", key: "filters" },
    React.createElement("input", { ...props("search"), type: "search", placeholder: t("view.search") }),
    (["rule", "workflow", "state"] as const).map(key => {
      const available = optionsByKey[key];
      const selected = query[key];
      const options = selected && !available.includes(selected) ? [selected, ...available] : available;
      if (!options.length) return null;
      return React.createElement("select", props(key), React.createElement("option", { value: "" }, t("view." + key)),
        options.map(value => React.createElement("option", { key: value, value }, key === "state" ? priorityLabel(value, t) : value)));
    }),
    React.createElement("span", { className: "ci-diet-inline-meta", role: "status" },
      status));
}

export interface Priority {
  sharedRuns?: string[];
  modeledMicroUsd?: number | null;
  criticalShare?: number | null;
  score: number | null;
  seconds: number | null;
  runs: number | null;
  evidenceLevel: string;
  level: string;
  risk: string;
  patchability: string;
  blockers: string[];
}

const priorityValues = new Set(["static", "observed", "inferred", "full", "subset", "degrade", "skip", "standard", "elevated", "eligible", "review-only", "blocked"]);

function priorityLabel(value: string, t: Translate): string {
  return priorityValues.has(value) ? t("priority." + value) : value || "—";
}

export function priorityRows(p: Priority, t: Translate, currency: Currency = "USD"): [string, string][] {
  const rows: [string, string][] = [];
  if (p.score !== null) rows.push([t("view.score"), p.score.toFixed(1)]);
  rows.push([t("view.seconds"), String(p.seconds ?? "—")]);
  rows.push([t("view.runs"), String(p.runs ?? "—")]);
  rows.push([t("view.evidence"), priorityLabel(p.evidenceLevel, t) + " · " + priorityLabel(p.level, t)]);
  rows.push([t("view.risk"), priorityLabel(p.risk, t)]);
  rows.push([t("view.patch"), priorityLabel(p.patchability, t)]);
  if (p.modeledMicroUsd != null) {
    const usd = (p.modeledMicroUsd / 1e6).toFixed(6);
    const local = convertedUsd(usd, currency, t("currency.locale"));
    rows.push([t("metric.listPriceUsd"), (p.modeledMicroUsd / 1e6) + " USD" + (local ? " · " + local : "")]);
  }
  if (p.sharedRuns?.length) rows.push([t("view.shared"), p.sharedRuns.join(", ")]);
  return rows;
}

export function priorityText(p: Priority, t: Translate, currency: Currency = "USD") {
  return [
    ...priorityRows(p, t, currency).map(([label, value]) => label + " " + value),
    ...p.blockers,
  ].filter(Boolean).join(" · ");
}
