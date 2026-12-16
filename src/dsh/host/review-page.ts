export type ReviewSection = "plans" | "changes" | "history" | "plan" | "change";

export function validPage(section: unknown, after: unknown, id: unknown): boolean {
  if (section === "plan" || section === "change") return typeof id === "string" && after === undefined;
  if (section === undefined) return after === undefined;
  if (section !== "plans" && section !== "changes" && section !== "history") return false;
  return after === undefined || (typeof after === "string" && /^-?\d{1,16}:[A-Za-z0-9_-]{1,200}$/.test(after));
}

export { reviewPage } from "../../core/support/page.ts";
