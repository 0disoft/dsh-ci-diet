import * as React from "react";
import { measurementView, type SampleSuggestion } from "./measurement.ts";
import { filtered, type emptyQuery } from "./review-navigation.ts";
import type { ReviewData } from "./review.ts";

type Setter<T> = (next: T | ((previous: T) => T)) => void;
interface Panel {
  review: ReviewData;
  query: typeof emptyQuery;
  setQuery: (value: typeof emptyQuery) => void;
  busy: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
  more: (section: "plans" | "changes") => unknown;
  requestButton: (section: "plan" | "change", label: string, id: string) => unknown;
  perform: (action: "approve" | "apply" | "revert" | "suggest" | "measure", id: string, confirmation?: string,
    details?: { beforeRuns: number[]; afterRuns: number[]; proposalId?: string }) => Promise<void>;
}

function digestSuffix(digest: string): string {
  return digest.slice(-12);
}

function planExpired(expiresAt: string): boolean {
  const timestamp = Date.parse(expiresAt);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

function planMetaRow(label: string, value: unknown, key: string): unknown {
  return [
    React.createElement("span", { key: key + "-key", className: "ci-diet-meta-key" }, label),
    React.createElement("span", { key: key + "-val", className: "ci-diet-meta-value" }, value),
  ];
}

export function approvalsView({ review, query, setQuery, busy, t, more, requestButton, perform, confirmations, setConfirmations }: Panel & {
  confirmations: Record<string, string>; setConfirmations: Setter<Record<string, string>>;
}) {
    const rows = filtered(review.plans, p => ({ rule: p.ruleId, state: p.state, workflow: p.workflowPath,
      search: [p.id, p.digest, ...p.blockers].join(" ") }), query, setQuery, t);
    const plans = rows.visible.length === 0
      ? React.createElement("p", { className: "ci-diet-group-desc" }, t(review.plans.length ? "view.empty" : "page.noPlans"))
      : rows.visible.map((plan) => {
          if (plan.deferred) return React.createElement("article",
            { key: plan.id, id: "ci-diet-plan-" + plan.id, className: "ci-diet-review-plan" },
            React.createElement("h3", { className: "ci-diet-group-title" }, plan.ruleId + " · " + plan.workflowPath),
            React.createElement("p", { className: "ci-diet-inline-meta" }, plan.state + " · " + plan.id),
            requestButton("plan", t("prepare.view"), plan.id));
          const entered = confirmations[plan.id] ?? "";
          const suffix = digestSuffix(plan.digest);
          const digestMatches = suffix.length > 0 && entered.trim() === suffix;
          const expired = planExpired(plan.expiresAt);
          const approvalExpired = plan.state === "approved" && planExpired(plan.approvalExpiresAt);
          const approvalBlocked = expired
            || (plan.state === "approved" && !approvalExpired)
            || !plan.sourceValid
            || plan.blockers.length > 0
            || !review.localApplyEnabled;
          const approveDisabled = busy || approvalBlocked || !digestMatches;
          const confirmDisabled = busy || approvalBlocked;
          const canApply = !busy && !expired && !approvalExpired && plan.state === "approved" && plan.sourceValid && plan.blockers.length === 0 && review.localApplyEnabled;
          const applyReason = !review.localApplyEnabled
            ? t("plan.localApplyOff")
            : expired
              ? t("plan.expired")
            : !plan.sourceValid
              ? t("plan.sourceBlocked")
              : plan.blockers.length > 0
                ? t("plan.blocked")
                : approvalExpired
                  ? t("plan.approvalExpired")
                : plan.state !== "approved"
                  ? t("plan.needsApproval")
                  : null;
          return React.createElement(
            "article",
            { key: plan.id, id: "ci-diet-plan-" + plan.id, className: "ci-diet-review-plan" },
            React.createElement(
              "div",
              { className: "ci-diet-review-plan-head" },
              React.createElement("h3", { className: "ci-diet-group-title" }, plan.ruleId + " · " + plan.workflowPath),
              React.createElement(
                "span",
                { className: "ci-diet-inline-meta" },
                React.createElement("span", null, t("plan.state") + ": " + plan.state),
                React.createElement(
                  "span",
                  { className: "ci-diet-review-status " + (plan.sourceValid ? "status-complete" : "status-unavailable") },
                  t(plan.sourceValid ? "plan.sourceValid" : "plan.sourceChanged"),
                ),
              ),
            ),
            React.createElement(
              "div",
              { className: "ci-diet-meta" },
              planMetaRow(t("plan.digest"), plan.digest, "digest"),
              planMetaRow(t("plan.expires"), plan.expiresAt, "expires"),
              planMetaRow(
                t("plan.blockers"),
                plan.blockers.length === 0
                  ? t("plan.none")
                  : React.createElement(
                      "ul",
                      { className: "ci-diet-review-reasons" },
                      plan.blockers.map((blocker, index) => React.createElement("li", { key: index }, blocker)),
                    ),
                "blockers",
              ),
            ),
            approvalExpired ? React.createElement("p", { className: "ci-diet-error", role: "status" }, t("plan.approvalExpired")) : null,
            React.createElement(
              "pre",
              { className: "ci-diet-review-diff", tabIndex: 0, "aria-label": t("plan.workflow") },
              plan.diff.length === 0
                ? React.createElement("span", { className: "diff-context" }, t("plan.none"))
                : plan.diff.map((line, index) => React.createElement(
                    "span",
                    { key: index, className: "diff-" + line.kind },
                    (line.kind === "removed" ? "- " : line.kind === "added" ? "+ " : "  ") + line.text + "\n",
                  )),
            ),
            React.createElement(
              "div",
              { className: "ci-diet-stack-sm" },
              React.createElement("label", { className: "ci-diet-label", htmlFor: "ci-diet-confirm-" + plan.id }, t("plan.confirmLabel"),
                React.createElement("code", { className: "ci-diet-suffix" }, suffix)),
              React.createElement(
                "div",
                { className: "ci-diet-review-approve" },
                React.createElement("input", {
                  id: "ci-diet-confirm-" + plan.id,
                  className: "ci-diet-input ci-diet-review-confirm",
                  type: "text",
                  value: entered,
                  maxLength: 12,
                  autoComplete: "off",
                  spellCheck: false,
                  disabled: confirmDisabled,
                  onChange: (event: { target: { value: string } }) => setConfirmations((current) => ({ ...current, [plan.id]: event.target.value })),
                }),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "ci-diet-discard",
                    disabled: approveDisabled,
                    onClick: () => { void perform("approve", plan.id, entered.trim()); },
                  },
                  t("plan.approve"),
                ),
              ),
              React.createElement("p", { className: "ci-diet-field-help" }, t("plan.confirmHint")),
              entered.length > 0 && !digestMatches
                ? React.createElement("p", { className: "ci-diet-error" }, t("plan.digestMismatch"))
                : null,
            ),
            React.createElement(
              "div",
              { className: "ci-diet-review-apply" },
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "ci-diet-save",
                  disabled: !canApply,
                  onClick: () => { void perform("apply", plan.id); },
                },
                t("plan.apply"),
              ),
              applyReason !== null && !canApply
                ? React.createElement("span", { className: "ci-diet-field-help" }, applyReason)
                : null,
            ),
          );
        });
    return React.createElement(
      "section",
      { key: "plans", className: "ci-diet-group" },
      React.createElement("h2", { className: "ci-diet-group-title" }, t("plans.title"), review.pages ? " (" + review.pages.planCount + ")" : null),
      !review.localApplyEnabled
        ? React.createElement("p", { className: "ci-diet-review-local-hint ci-diet-tonal", role: "note" }, t("page.localApplyHint"))
        : null,
      rows.controls, plans, more("plans"),
    );
}

type Selections = Record<string, { before: string; after: string }>;
export function resultsView({ review, query, setQuery, busy, t, more, requestButton, perform, selections, suggestions, setSelections, revertId, setRevertId }: Panel & {
  selections: Selections; suggestions: Record<string, SampleSuggestion>; setSelections: Setter<Selections>;
  revertId: string; setRevertId: (value: string) => void;
}) {
    const rows = filtered(review.changes, c => ({ rule: "", state: c.state, workflow: c.workflowPath, search: c.changeId }), query, setQuery, t);
    const changes = rows.visible.length === 0
      ? React.createElement("p", { className: "ci-diet-group-desc" }, t(review.changes.length ? "view.empty" : "page.noChanges"))
      : rows.visible.map((change) => {
          const revertAllowed = change.state === "APPLIED" || change.state === "CONFLICT" || change.state === "RECOVERY_REQUIRED";
          const matches = revertId.trim() === change.changeId;
          const suggestion = suggestions[change.changeId];
          return React.createElement(
            "article",
            { key: change.changeId, id: "ci-diet-change-" + change.changeId, className: "ci-diet-review-change" },
            React.createElement(
              "div",
              { className: "ci-diet-stack-sm" },
              React.createElement("h3", { className: "ci-diet-group-title ci-diet-review-wrap" }, change.workflowPath),
              React.createElement("p", { className: "ci-diet-inline-meta" }, change.state + " · " + change.changeId),
            ),
            React.createElement("div", { id: "ci-diet-effect-" + change.changeId }, change.deferred ? requestButton("change", t("measure.title"), change.changeId) : measurementView({ id: change.changeId, state: change.state, measurement: change.measurement, suggestion,
              before: selections[change.changeId]?.before ?? "", after: selections[change.changeId]?.after ?? "",
              busy, networkEnabled: review.networkEnabled, t,
              edit: (phase, text) => setSelections((current) => ({ ...current, [change.changeId]: { before: current[change.changeId]?.before ?? "",
                after: current[change.changeId]?.after ?? "", [phase]: text } })),
              suggest: () => { void perform("suggest", change.changeId); },
              measure: (beforeRuns, afterRuns, proposalId) => {
                void perform("measure", change.changeId, undefined, { beforeRuns, afterRuns, proposalId });
              } })),
            React.createElement(
              "div",
              { className: "ci-diet-action-row ci-diet-reversal" },
              React.createElement("button", {
                type: "button", className: "ci-diet-help",
                onClick: (event: { currentTarget: { closest(selector: string): { querySelector(selector: string): { focus(): void } | null } | null } }) =>
                  event.currentTarget.closest(".ci-diet-group")?.querySelector("#ci-diet-revert-id")?.focus(),
              }, t("revert.title")),
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "ci-diet-discard ci-diet-review-danger",
                  disabled: busy || !revertAllowed || !matches,
                  onClick: () => { void perform("revert", change.changeId, revertId.trim()); },
                },
                t("revert.action"),
              ),
            ),
          );
        });
    const matchingChange = review.changes.some((change) => change.changeId === revertId.trim());
    return React.createElement(
      "section",
      { key: "changes", className: "ci-diet-group" },
      React.createElement("h2", { className: "ci-diet-group-title" }, t("changes.title"), review.pages ? " (" + review.pages.changeCount + ")" : null),
      rows.controls, changes, more("changes"),
      React.createElement(
        "section",
        { className: "ci-diet-revert-zone" },
        React.createElement("h3", { className: "ci-diet-group-title" }, t("revert.title")),
        React.createElement("p", { className: "ci-diet-group-desc" }, t("revert.hint")),
        React.createElement("label", { className: "ci-diet-label", htmlFor: "ci-diet-revert-id" }, t("revert.input")),
        React.createElement("input", {
          id: "ci-diet-revert-id",
          className: "ci-diet-input ci-diet-review-confirm",
          type: "text",
          value: revertId,
          autoComplete: "off",
          spellCheck: false,
          disabled: busy,
          onChange: (event: { target: { value: string } }) => setRevertId(event.target.value),
        }),
        revertId.trim().length > 0 && !matchingChange
          ? React.createElement("p", { className: "ci-diet-error" }, t("revert.mismatch"))
          : null,
      ),
    );
}
