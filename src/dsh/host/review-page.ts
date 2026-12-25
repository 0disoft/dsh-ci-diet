import { GOALS } from "../../shared/goals.ts";
import { PAGE_SIZE, type CandidateFilter } from "../../shared/candidates.ts";

export function validFilter(value: unknown): value is CandidateFilter {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3
    || !("goal" in value) || !GOALS.some(goal => goal === value.goal)
    || !("showHidden" in value) || typeof value.showHidden !== "boolean" || !("query" in value)) return false;
  const query = value.query;
  return !!query && typeof query === "object" && Object.keys(query).length === 4
    && ["rule", "state", "workflow", "search"].every(key => {
      const field = Reflect.get(query, key);
      return typeof field === "string" && field.length <= 4096;
    });
}

export type ReviewSection = "candidates" | "plans" | "changes" | "history" | "plan" | "change";

export function validPage(section: unknown, after: unknown, id: unknown): boolean {
  if (section === "candidates") return typeof id === "string" && (after === undefined ||
    (typeof after === "string" && /^\d{1,9}:[a-f0-9]{24}$/.test(after) && Number(after.split(":")[0]) % PAGE_SIZE === 0));
  if (section === "plan" || section === "change") return typeof id === "string" && after === undefined;
  if (section === undefined) return after === undefined;
  if (section !== "plans" && section !== "changes" && section !== "history") return false;
  return after === undefined || (typeof after === "string" && /^-?\d{1,16}:[A-Za-z0-9_-]{1,200}$/.test(after));
}

export { reviewPage } from "../../core/support/page.ts";
