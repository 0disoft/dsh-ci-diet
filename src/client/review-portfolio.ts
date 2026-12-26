import * as React from "react";
import type { ReviewContext } from "./review.ts";

type Window = { from: string; to: string };
type Summary = {
  id: string; asOf: string; window: Window; priorWindow: Window;
  ranked: { repository: string; deltaSeconds: number; newFindings: number; recurring: number }[];
  excluded: { repository: string; reason: string; previous: boolean }[];
};

function valid(value: unknown, id: string): value is Summary {
  if (!value || typeof value !== "object") return false;
  const data = value as Summary;
  return data.id === id && typeof data.asOf === "string"
    && [data.window, data.priorWindow].every(w => typeof w?.from === "string" && typeof w.to === "string")
    && Array.isArray(data.ranked) && Array.isArray(data.excluded) && data.ranked.length + data.excluded.length <= 200
    && data.ranked.every(r => typeof r?.repository === "string" && Number.isFinite(r.deltaSeconds)
      && Number.isSafeInteger(r.newFindings) && Number.isSafeInteger(r.recurring))
    && data.excluded.every(r => typeof r?.repository === "string" && typeof r.reason === "string" && typeof r.previous === "boolean");
}

function reasonKey(reason: string) {
  switch (reason) {
    case "PREVIOUS_COLLECTION_UNAVAILABLE":
    case "PREVIOUS_REPOSITORY_MISSING": return "portfolio.noPrior";
    case "COMPARISON_SCOPE_MISMATCH":
    case "COLLECTION_SCOPE_MISMATCH":
    case "PORTFOLIO_CHECKOUT_SCOPE_CHANGED":
    case "WINDOW_MISMATCH": return "portfolio.scope";
    case "DUPLICATE_REPOSITORY": return "portfolio.duplicate";
    case "COLLECTION_PENDING":
    case "PORTFOLIO_BUDGET_EXHAUSTED": return "portfolio.pending";
    default: return reason.startsWith("INCOMPLETE_") ? "portfolio.partial" : "portfolio.missing";
  }
}

export function usePortfolioReview(ctx: ReviewContext, sessionId: string | undefined, t: (key: string) => string) {
  const [id, edit] = React.useState("");
  const [data, show] = React.useState<Summary | null>(null);
  const [status, setStatus] = React.useState<"idle" | "loading" | "error">("idle");
  const generation = React.useRef(0);
  React.useEffect(() => {
    edit("");
    show(null);
    setStatus("idle");
    return () => { generation.current++; };
  }, [sessionId]);
  const validId = /^pc_[0-9a-f]{32}$/.test(id);
  const ready = validId && sessionId && status !== "loading";
  async function load() {
    if (!ready) return;
    const attempt = ++generation.current;
    setStatus("loading");
    show(null);
    try {
      const result = await ctx.connection.rpc.call("/api", "ci-diet-review", { action: "portfolio", sessionId, id });
      if (attempt !== generation.current) return;
      const summary = result.ok && result.value && typeof result.value === "object" && "portfolio" in result.value
        ? result.value.portfolio : null;
      if (!valid(summary, id)) { setStatus("error"); return; }
      show(summary);
      setStatus("idle");
    } catch {
      if (attempt === generation.current) setStatus("error");
    }
  }
  const h = React.createElement;
  const range = (w: Window) => w.from + " → " + w.to;
  const table = (headers: string[], rows: (string | number)[][]) => h("table", { className: "ci-diet-comparison" },
    h("thead", null, h("tr", null, ...headers.map(key => h("th", { key, scope: "col" }, t("portfolio." + key))))),
    h("tbody", null, ...rows.map(([name, ...values], i) => h("tr", { key: i }, h("th", { scope: "row" }, name),
      ...values.map((v, index) => h("td", { key: index }, v))))));
  return h("section", { key: "portfolio", className: "ci-diet-stack-md ci-diet-review-wrap" },
    h("h3", { className: "ci-diet-group-title" }, t("portfolio.title")),
    h("p", { className: "ci-diet-group-desc" }, t("portfolio.hint")),
    h("div", { className: "ci-diet-action-row" },
      h("input", { className: "ci-diet-input", "aria-label": t("portfolio.id"), value: id, placeholder: "pc_…",
        disabled: status === "loading", onChange: (event: { target: { value: string } }) => {
          edit(event.target.value.trim()); show(null); setStatus("idle");
        } }),
      h("button", { type: "button", className: "ci-diet-discard", disabled: !ready, onClick: load },
        t(status === "loading" ? "page.refreshing" : "portfolio.open"))),
    id && !validId ? h("p", { role: "status" }, t("portfolio.format")) : null,
    status === "error" ? h("p", { role: "alert" }, t("portfolio.error")) : null,
    data ? h("div", { className: "ci-diet-stack-sm" },
      h("p", null, t("portfolio.asOf") + " " + data.asOf),
      h("p", null, t("portfolio.current") + " " + range(data.window)),
      h("p", null, t("portfolio.previous") + " " + range(data.priorWindow)),
      data.ranked.length ? table(["repo", "delta", "new", "recurring"], data.ranked.map(row =>
        [row.repository, (row.deltaSeconds > 0 ? "+" : "") + row.deltaSeconds, row.newFindings, row.recurring])) : null,
      data.excluded.length ? table(["repo", "excluded"], data.excluded.map(row =>
        [row.repository, t(row.previous ? "portfolio.previous" : "portfolio.current") + " · " + t(reasonKey(row.reason)) + " (" + row.reason + ")"])) : null) : null);
}
