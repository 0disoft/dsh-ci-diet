import { convertedUsd, type Currency } from "../shared/currency.ts";
import * as React from "react";

const screens = ["overview", "candidates", "approvals", "results"] as const;
export type Screen = typeof screens[number];
type Translate = (key: string) => string;
export const emptyQuery = { rule: "", state: "", workflow: "", search: "" };
type Query = typeof emptyQuery;

export function navigation(screen: Screen, select: (view: Screen) => void, t: Translate) {
  return React.createElement("nav", { key: "screens", className: "ci-diet-report-modes", "aria-label": t("page.title") },
    screens.map(view => React.createElement("button", { key: view, type: "button", className: "ci-diet-discard",
      "aria-pressed": screen === view, onClick: () => select(view) }, t("view." + view))));
}

export function filtered<T>(items: readonly T[], fields: (item: T) => Query, query: Query, update: (next: Query) => void, t: Translate) {
  const rows = items.map(item => ({ item, values: fields(item) }));
  const search = query.search.trim().toLowerCase();
  const visible = rows.filter(({ values }) => (!query.rule || query.rule === values.rule)
    && (!query.workflow || query.workflow === values.workflow) && (!query.state || query.state === values.state)
    && (!search || Object.values(values).join(" ").toLowerCase().includes(search))).map(row => row.item);
  const props = (key: keyof Query) => ({
    key, className: "ci-diet-input", value: query[key], "aria-label": t("view." + key),
    onChange: (event: { target: { value: string } }) => update({ ...query, [key]: event.target.value }),
  });
  const controls = React.createElement("div", { className: "ci-diet-filters", key: "filters" },
    React.createElement("input", { ...props("search"), type: "search", placeholder: t("view.search") }),
    (["rule", "workflow", "state"] as const).map(key => {
      const options = [...new Set(rows.map(row => row.values[key]).filter(Boolean))].sort();
      if (!options.length && !query[key]) return null;
      return React.createElement("select", props(key), React.createElement("option", { value: "" }, t("view." + key)),
        options.map(value => React.createElement("option", { key: value, value }, value)));
    }),
    React.createElement("span", { className: "ci-diet-group-desc", role: "status" },
      t("view.loaded") + " · " + visible.length + " / " + rows.length));
  return { visible, controls };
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

export function priorityText(p: Priority, t: Translate, currency: Currency = "USD") {
  return [
    p.score === null ? null : t("view.score") + " " + p.score.toFixed(1),
    t("view.seconds") + " " + (p.seconds ?? "—"),
    t("view.runs") + " " + (p.runs ?? "—"),
    t("view.evidence") + " " + p.evidenceLevel + "/" + p.level,
    t("view.risk") + " " + p.risk,
    t("view.patch") + " " + p.patchability,
    p.modeledMicroUsd == null ? null : t("metric.listPriceUsd") + " " + p.modeledMicroUsd / 1e6 + " USD",
    p.modeledMicroUsd == null ? null : convertedUsd((p.modeledMicroUsd / 1e6).toFixed(6), currency, t("currency.locale")),
    p.sharedRuns?.length ? t("view.shared") + " " + p.sharedRuns.join(", ") : null,
    ...p.blockers,
  ].filter(Boolean).join(" · ");
}
