import * as React from "react";
import { defaultFilter, emptyQuery, facets, matches, orderCandidates, PAGE_SIZE, type CandidateFilter, type Query } from "../shared/candidates.ts";
import type { ReviewContext, ReviewData, ReviewFinding, ReviewReport } from "./review.ts";
import { filterControls } from "./review-navigation.ts";

type Translate = (key: string) => string;
type Selection = { report: ReviewReport; key: string };
type Result = Selection & { value: ReviewReport | null; error?: string };

export function suppressionStatus(finding: ReviewFinding): ReviewFinding["suppression"] {
  const expiresAt = finding.decision?.expiresAt;
  return finding.suppression === "active" && expiresAt != null && Date.parse(expiresAt) <= Date.now() ? "expired" : finding.suppression;
}

// Small reports and older full responses use the same ordering and search fields locally.
function localIndex(report: ReviewReport, goal: CandidateFilter["goal"], showHidden: boolean) {
  const ranked = orderCandidates(report.findings, goal);
  const active = ranked.filter(row => suppressionStatus(row) !== "active");
  const rows = (showHidden ? ranked : active).map(item => {
    const fields = { rule: item.ruleId, workflow: item.workflowPath, state: item.decision?.verdict ?? item.priority?.patchability ?? "unreviewed" };
    const text = [fields.rule, fields.workflow, fields.state, item.title, item.id, item.renderedText, item.target?.jobKey, item.decision?.reason].join(" ").toLowerCase();
    return { item, ...fields, text };
  });
  return { rows, options: facets(rows), top: active[0]?.title, ranked: active.filter(row => row.priority?.score != null).length,
    hidden: ranked.length - active.length, priced: ranked.some(row => row.priority?.modeledMicroUsd != null) };
}

export function useCandidates(ctx: ReviewContext, sessionId: string | undefined, data: ReviewData | null,
  source: ReviewReport | null, filter: CandidateFilter, normalize: (value: unknown) => ReviewReport | null, t: Translate) {
  const [cursor, move] = React.useState<(Selection & { after: string }) | null>(null);
  const [result, receive] = React.useState<Result | null>(null);
  const { goal, query, showHidden } = filter;
  const criteria = JSON.stringify([goal, showHidden, query]);
  const after = cursor && cursor.report === source && cursor.key === criteria ? cursor.after : undefined;
  const first = source?.page;
  const last = result?.report === source ? result : null;
  const key = JSON.stringify([criteria, after]);
  const expires = last ? last.value?.page?.expires : first?.expires;
  const expired = expires != null && expires <= Date.now();
  const remote = !!first && (!!last || expired || !!after || criteria !== JSON.stringify([defaultFilter.goal, false, emptyQuery]));
  const response = result?.report === source && result.key === key ? result : null;
  const current = remote ? response?.value : source;
  const pending = remote && !response;
  const error = remote ? response?.error : undefined;
  const rpc = ctx.connection.rpc;
  const root = data?.root, bindingId = data?.bindingId;
  React.useEffect(() => {
    if (cursor && !after) move(null);
    if (!remote || !source || !sessionId || (response && !expired)) return;
    let cancelled = false;
    const request = async () => {
      try {
        const reply = await rpc.call("/api", "ci-diet-review", { action: "load", sessionId, compact: true,
          section: "candidates", id: source.reportId, candidates: filter, ...(after ? { after } : {}),
          ...(source.mode === "quality" ? { quality: true } : {}) });
        if (cancelled) return;
        if (!reply.ok) throw new Error(reply.error.message);
        const raw = reply.value;
        if (!raw || typeof raw !== "object" || !("root" in raw) || raw.root !== root
          || !("bindingId" in raw) || raw.bindingId !== bindingId || !("candidates" in raw)) throw new Error("WORKSPACE_CHANGED");
        if ("reviewError" in raw && raw.reviewError) throw new Error(String(raw.reviewError));
        const value = normalize(raw.candidates);
        if (!value?.page || value.reportId !== source.reportId || value.mode !== source.mode) throw new Error("REPORT_CHANGED");
        receive({ report: source, key, value });
      } catch (cause) {
        if (!cancelled) receive({ report: source, key, value: null, error: cause instanceof Error ? cause.message : t("page.loadFailed") });
      }
    };
    const timer = setTimeout(() => void request(), query.search && !after ? 180 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [sessionId, source, key, remote, expired, root, bindingId]);

  const cache = React.useRef<{ source: ReviewReport; key: string; index: ReturnType<typeof localIndex> } | null>(null);
  if (!source) return null;
  const page = current?.page ?? last?.value?.page ?? first;
  if (!page) {
    const expiredIds = source.findings.filter(f => suppressionStatus(f) === "expired").map(f => f.id);
    const localKey = JSON.stringify([goal, showHidden, expiredIds]);
    if (cache.current?.source !== source || cache.current.key !== localKey) {
      cache.current = { source, key: localKey, index: localIndex(source, goal, showHidden) };
    }
    const index = cache.current.index;
    const search = query.search.trim().toLowerCase();
    const visible = index.rows.filter(row => matches(row, query, search, () => row.text)).map(row => row.item);
    return { ...index, total: source.findings.length, visible, pending, error, page: undefined,
      status: t("view.loaded") + " · " + visible.length + " / " + index.rows.length };
  }
  const end = page.offset + (current?.findings.length ?? 0);
  const status = pending ? t("page.refreshing") : error ?? (t("view.matches") + " · "
    + (page.matched ? (page.offset + 1) + "–" + end + " / " : "") + page.matched + " · "
    + t("view.ranked") + " " + page.ranked + " · " + t("view.other") + " " + (page.matched - page.ranked));
  return { ...page, top: page.top ?? undefined, visible: current?.findings ?? [], status, pending, error, page,
    go: (token: string) => move({ report: source, key: criteria, after: token }) };
}

export function candidateControls(view: NonNullable<ReturnType<typeof useCandidates>>, query: Query,
  update: (query: Query) => void, t: Translate) {
  const filters = filterControls(view.options, query, update, t, view.status);
  if (!view.page || view.page.matched <= PAGE_SIZE) return filters;
  return React.createElement("div", null, filters, React.createElement("div", { className: "ci-diet-action-row" },
    ...(["previous", "next"] as const).map(direction => {
      const token = view.page[direction];
      return React.createElement("button", { key: direction, type: "button", className: "ci-diet-discard",
        disabled: view.pending || !!view.error || !token, onClick: () => token && view.go(token) }, t("view." + direction));
    })));
}
