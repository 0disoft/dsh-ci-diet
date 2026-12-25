import { tier, type Goal } from "./goals.ts";

export const PAGE_SIZE = 30;
export const emptyQuery = { rule: "", state: "", workflow: "", search: "" };
export type Query = typeof emptyQuery;
export type CandidateFilter = { goal: Goal; showHidden: boolean; query: Query };
export const defaultFilter: CandidateFilter = { goal: "cost", showHidden: false, query: emptyQuery };
export type Facets = Record<"rule" | "workflow" | "state", string[]>;
export interface CandidatePage {
  total: number;
  hidden: number;
  matched: number;
  ranked: number;
  offset: number;
  previous: string | null;
  next: string | null;
  top: string | null;
  priced: boolean;
  expires: number | null;
  options: Facets;
}

type Rankable = { ruleId: string; priority: (NonNullable<Parameters<typeof tier>[2]> & { score: number | null }) | null };

// Preserve the report's tie order within each goal. Unscored rows form the second group.
export function orderCandidates<T extends Rankable>(rows: readonly T[], goal: Goal) {
  return [...rows].sort((a, b) => Number(a.priority?.score == null) - Number(b.priority?.score == null)
    || tier(goal, b.ruleId, b.priority) - tier(goal, a.ruleId, a.priority));
}

export function facets(rows: readonly Omit<Query, "search">[]): Facets {
  const values = (key: keyof Facets) => [...new Set(rows.map(row => row[key]).filter(Boolean))].sort();
  return { rule: values("rule"), workflow: values("workflow"), state: values("state") };
}

export function matches(row: Omit<Query, "search">, query: Query, search: string, text: () => string) {
  return (!query.rule || query.rule === row.rule) && (!query.workflow || query.workflow === row.workflow)
    && (!query.state || query.state === row.state) && (!search || text().includes(search));
}
