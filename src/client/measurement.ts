import { MAX_PHASE_SAMPLES, parsePhaseRunIds } from "../shared/measurement.ts";
import * as React from "react";
interface SuggestedRun { id: number; attempt: number; conclusion: string }
interface TransitionDisplay {
  lastBefore: { createdAt: string };
  firstAfter: { createdAt: string };
  historyThrough: string;
}

function validTransition(value: unknown): value is TransitionDisplay {
  try {
    const transition = value as TransitionDisplay;
    return [transition.lastBefore.createdAt, transition.firstAfter.createdAt, transition.historyThrough]
      .every((time) => typeof time === "string" && Number.isFinite(Date.parse(time)));
  } catch { return false; }
}

export interface SampleSuggestion {
  state: "ready" | "history-required" | "no-comparable-samples";
  before: SuggestedRun[];
  after: SuggestedRun[];
  excluded: { id: string; phase: Phase | null; reason: string }[];
  excludedCount: number;
  scope: { branch: string; event: string; pullRequest: number | null } | null;
  historyThrough: string | null;
  verified: { proposalId: string; transition: TransitionDisplay } | null;
}

interface CacheMedians {
  samples: number;
  medianSetupSeconds: number | null;
  medianInstallSeconds: number | null;
  medianCacheSeconds: number | null;
  medianTotalSeconds: number | null;
}

type CachePhase = CacheMedians & { warm: CacheMedians; cold: CacheMedians; unknown: CacheMedians };
type StateCacheMedians = CacheMedians & {
  medianRestoreSeconds: number | null; restoreSamples: number;
  medianSaveSeconds: number | null; saveSamples: number;
};
interface CacheStateRow {
  state: "warm" | "cold" | "unknown"; before: StateCacheMedians; after: StateCacheMedians; reductionSeconds: number | null;
}
interface CacheRow {
  jobIdentity: string; jobName: string; manager: string; directory: string; before: CachePhase; after: CachePhase;
  states?: CacheStateRow[];
}
type Scenario = { status: "unavailable"; reason: string } | {
  status: "known"; baselineSeconds: number; scenarioSeconds: number; reductionSeconds: number; pathChanged: boolean;
  beforeSamples: number; afterSamples: number; baselineJobs: string[]; scenarioJobs: string[];
  nodes?: {key:string;needs:string[];before:boolean;after:boolean}[];
  baselineJobCount: number; scenarioJobCount: number;
};

interface Spread { q1Seconds: number; q3Seconds: number; outlierRunIds: number[] }
interface Confidence {
  before: Spread | null;
  after: Spread | null;
  environmentMatchRate: number | null;
  medianReductionInterval: { confidence: number; lowerSeconds: number; upperSeconds: number } | null;
  reason: string | null;
}

interface SampleSummary {
  selectedRuns: number; timingSamples: number; reliabilitySamples: number; successes: number; medianSuccessfulRunnerSeconds: number | null; meanSuccessfulRunnerSeconds: number | null; successRate: number | null; rerunRate: number | null;
  observedExecutionSpan?: { samples: number; medianSeconds: number | null };
  runs: { id: number; attempt?: number; observation: { jobs: { seconds: number }[] } | null }[];
}
interface SavedMeasurement {
  measuredAt: string;
  effect: { selection?: "manual" | "recommended"; changeId: string; comparable: boolean; comparisonStatus: "verified-transition" | "exploratory" | "blocked";
    transition: TransitionDisplay | null; observedReductionSeconds: number | null; observedMedianReductionSeconds: number | null;
    confidence?: Confidence;
    criticalPathScenario?: Scenario;
    cache: CacheRow[]; cacheCount: number; before: SampleSummary; after: SampleSummary; blockers: string[]; warnings: string[] };
}

function validMeasurement(value: unknown, id: string): value is SavedMeasurement {
  try {
    const saved = value as SavedMeasurement, e = saved.effect;
    if (e.selection !== undefined && e.selection !== "manual" && e.selection !== "recommended") return false;
    const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n);
    const cacheSummary = (row: CacheMedians) => Number.isSafeInteger(row.samples)
      && row.samples >= 0 && [row.medianSetupSeconds, row.medianInstallSeconds, row.medianCacheSeconds, row.medianTotalSeconds]
        .every((n) => row.samples === 0 ? n === null : finite(n));
    const component = (n: number, value: number | null, samples: number) => Number.isSafeInteger(n) && n >= 0
      && n <= samples && (n === 0 ? value === null : finite(value) && value! >= 0);
    const stateSummary = (row: StateCacheMedians) => cacheSummary(row)
      && component(row.restoreSamples, row.medianRestoreSeconds, row.samples)
      && component(row.saveSamples, row.medianSaveSeconds, row.samples);
    const confidence = e.confidence;
    if (confidence !== undefined) {
      const interval = confidence.medianReductionInterval;
      const rate = confidence.environmentMatchRate;
      if (rate !== null && (!finite(rate) || rate < 0 || rate > 1)) return false;
      if (interval !== null && (e.comparisonStatus !== "verified-transition" || interval.confidence !== 0.95
        || !finite(interval.lowerSeconds) || !finite(interval.upperSeconds) || interval.lowerSeconds > interval.upperSeconds)) return false;
      if (interval === null && typeof confidence.reason !== "string") return false;
      for (const row of [confidence.before, confidence.after]) {
        if (row !== null && (!finite(row.q1Seconds) || !finite(row.q3Seconds) || !Array.isArray(row.outlierRunIds)
          || row.outlierRunIds.length > MAX_PHASE_SAMPLES || !row.outlierRunIds.every(Number.isSafeInteger))) return false;
      }
    }
    const scenario = e.criticalPathScenario;
    const graphNames = (names: string[], count: number) => Array.isArray(names) && names.length <= 12
      && Number.isSafeInteger(count) && count >= names.length && names.every((name) => typeof name === "string");
    return typeof saved.measuredAt === "string" && e.changeId === id && typeof e.comparable === "boolean"
      && (e.comparable ? ["verified-transition", "exploratory"].includes(e.comparisonStatus) : e.comparisonStatus === "blocked")
      && (e.transition === null ? e.comparisonStatus !== "verified-transition" : validTransition(e.transition))
      && (e.comparable ? finite(e.observedReductionSeconds) : e.observedReductionSeconds === null)
      && (e.comparable ? finite(e.observedMedianReductionSeconds) : e.observedMedianReductionSeconds === null)
      && (scenario === undefined || (scenario.status === "unavailable" && typeof scenario.reason === "string")
        || (scenario.status === "known" && [scenario.baselineSeconds, scenario.scenarioSeconds, scenario.reductionSeconds].every(finite)
          && typeof scenario.pathChanged === "boolean" && [scenario.beforeSamples, scenario.afterSamples]
            .every((n) => Number.isSafeInteger(n) && n > 0 && n <= MAX_PHASE_SAMPLES)
          && (scenario.nodes === undefined || (Array.isArray(scenario.nodes) && scenario.nodes.length <= 24 &&
            scenario.nodes.every(n => typeof n?.key === "string" && Array.isArray(n.needs) && n.needs.every((k:unknown)=>typeof k === "string"))))
          && graphNames(scenario.baselineJobs, scenario.baselineJobCount) && graphNames(scenario.scenarioJobs, scenario.scenarioJobCount)))
      && Array.isArray(e.cache) && e.cache.length <= 12 && Number.isSafeInteger(e.cacheCount) && e.cacheCount >= e.cache.length
      && e.cache.every((row) => [row.jobIdentity, row.jobName, row.manager, row.directory].every((field) => typeof field === "string")
        && [row.before, row.after].every((s) => [s, s.warm, s.cold, s.unknown].every(cacheSummary))
        && (row.states === undefined || (Array.isArray(row.states) && row.states.length === 3
          && row.states.every((state, i) => state.state === ["warm", "cold", "unknown"][i] && stateSummary(state.before)
            && stateSummary(state.after) && (state.reductionSeconds === null || (state.state !== "unknown" && finite(state.reductionSeconds)))))))
      && [e.blockers, e.warnings].every((xs) => Array.isArray(xs) && xs.every((x) => typeof x === "string"))
      && [e.before, e.after].every((s) => Number.isSafeInteger(s.selectedRuns) && s.selectedRuns >= 1 && s.selectedRuns <= MAX_PHASE_SAMPLES
        && Number.isSafeInteger(s.successes) && s.successes >= 0 && s.successes <= s.selectedRuns
        && s.reliabilitySamples === s.selectedRuns && Number.isSafeInteger(s.timingSamples)
        && s.timingSamples >= 0 && s.timingSamples <= s.successes
        && [s.meanSuccessfulRunnerSeconds, s.medianSuccessfulRunnerSeconds, s.successRate, s.rerunRate].every((n) => n === null || finite(n))
        && (s.observedExecutionSpan === undefined || component(s.observedExecutionSpan.samples, s.observedExecutionSpan.medianSeconds, s.successes))
        && Array.isArray(s.runs) && s.runs.length <= MAX_PHASE_SAMPLES && s.runs.every((r) => Number.isSafeInteger(r.id) && r.id > 0
          && (r.attempt === undefined || (Number.isSafeInteger(r.attempt) && r.attempt > 0))
          && (r.observation === null || (Array.isArray(r.observation.jobs) && r.observation.jobs.length <= 1000
            && r.observation.jobs.every((j) => finite(j.seconds) && j.seconds >= 0)))));
  } catch { return false; }
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
type Phase = "before" | "after";

export function isSampleSuggestion(value: unknown): value is SampleSuggestion {
  try {
    const group = value as SampleSuggestion;
    return ["ready", "history-required", "no-comparable-samples"].includes(group.state)
      && [group.before, group.after].every((runs) => Array.isArray(runs) && runs.length <= MAX_PHASE_SAMPLES && runs.every((r) =>
        Number.isSafeInteger(r.id) && r.id > 0 && Number.isSafeInteger(r.attempt) && r.attempt > 0 && typeof r.conclusion === "string"))
      && (group.state === "ready" ? group.before.length > 0 && group.after.length > 0 && group.scope !== null
        && group.verified !== null && /^sha256:[0-9a-f]{64}$/.test(group.verified.proposalId)
        && validTransition(group.verified.transition) : group.verified === null)
      && (group.scope === null || (typeof group.scope.branch === "string" && typeof group.scope.event === "string"
        && (group.scope.pullRequest === null || Number.isSafeInteger(group.scope.pullRequest))))
      && (group.historyThrough === null || typeof group.historyThrough === "string")
      && Number.isSafeInteger(group.excludedCount) && Array.isArray(group.excluded) && group.excluded.length <= 30
      && group.excludedCount >= group.excluded.length && group.excluded.every((r) => typeof r.id === "string" && typeof r.reason === "string"
        && (r.phase === null || r.phase === "before" || r.phase === "after"));
  } catch { return false; }
}

export function selectedRunIds(text: string): number[] | null {
  const ids = parsePhaseRunIds(text, "trim");
  if (ids === null) return null;
  return ids.every(Number.isSafeInteger) && new Set(ids).size === ids.length ? ids : null;
}

type ComparisonRow = [label: string, before: string, after: string];

function comparisonTable(title: string, rows: ComparisonRow[], t: Translate) {
  const h = React.createElement;
  return h("table", { className: "ci-diet-comparison", key: title },
    h("thead", null, h("tr", null, h("th", { scope: "col" }, title),
      h("th", { scope: "col" }, t("measure.before")), h("th", { scope: "col" }, t("measure.after")))),
    h("tbody", null, ...rows.map(([label, before, after]) => h("tr", { key: label },
      h("th", { scope: "row" }, label), h("td", null, before), h("td", null, after)))));
}

function seconds(value: number | null, samples?: number) {
  return value === null ? "—" : value.toFixed(1) + " s" + (samples ? " (n=" + samples + ")" : "");
}

function cacheView(rows: CacheRow[], count: number, t: Translate): unknown {
  const h = React.createElement;
  const details = rows.map((row, index) => h("div", { key: index, className: "ci-diet-group-desc" },
    h("strong", { title: row.jobIdentity }, row.jobName + " · " + row.manager + " · " + row.directory),
    ...(row.states ?? (["warm", "cold", "unknown"] as const).map((state) => ({
      state, before: { ...row.before[state], medianRestoreSeconds: null, medianSaveSeconds: null, restoreSamples: 0, saveSamples: 0 },
      after: { ...row.after[state], medianRestoreSeconds: null, medianSaveSeconds: null, restoreSamples: 0, saveSamples: 0 },
      reductionSeconds: null,
    }))).filter((state) => state.before.samples > 0 || state.after.samples > 0).map((state) =>
      h("div", { key: state.state },
        comparisonTable(t("measure.cache." + state.state), ([
          ["total", "medianTotalSeconds", "samples"], ["setup", "medianSetupSeconds"],
          ["install", "medianInstallSeconds"], ["cacheActions", "medianCacheSeconds"],
          ["restore", "medianRestoreSeconds", "restoreSamples"], ["save", "medianSaveSeconds", "saveSamples"],
        ] as const).map(([label, key, count]): ComparisonRow => {
          const value = (phase: StateCacheMedians) => !phase.samples ? "—"
            : seconds(phase[key], count ? phase[count] : undefined);
          return [t("measure." + label), value(state.before), value(state.after)];
        }), t),
        state.reductionSeconds === null ? null : h("p", null, t("measure.medianDelta") + " " + seconds(state.reductionSeconds))))));
  return h("section", { key: "cache" }, h("h4", { className: "ci-diet-review-subhead" },
    t("measure.cache") + " (" + rows.length + "/" + count + ")"), ...details);
}

function scenarioView(scenario: Scenario, t: Translate): unknown {
  const h = React.createElement;
  if (scenario.status === "unavailable") return h("p", { key: "scenario", className: "ci-diet-group-desc" },
    t("measure.scenario") + " · " + t("measure.reason." + scenario.reason));
  const names = (jobs: string[], count: number) => jobs.join(", ") + (count > jobs.length ? " (+" + (count - jobs.length) + ")" : "");
  return h("div", { key: "scenario", className: "ci-diet-group-desc" },
    scenario.nodes?.length ? h("svg",{role:"img","aria-label":t("measure.criticalJobs"),viewBox:"0 0 440 "+(scenario.nodes.length*30+24),
      style:{width:"100%",maxWidth:"600px"}},
      h("text",{x:260,y:13,fontSize:11,className:"ci-diet-chart-text"},t("measure.before")+"   /   "+t("measure.after")),
      ...scenario.nodes.map((node,i) => h("g",{key:node.key,transform:"translate(0,"+(i*30+33)+")"},
        ...node.needs.map(parent => {
          const j = scenario.nodes!.findIndex(n => n.key===parent);
          return j<0 ? null : h("path",{key:parent,d:"M 76 "+((j-i)*30)+" Q "+Math.max(0,65-8*(i-j))+" "+((j-i)*15)+" 76 0",className:"ci-diet-chart-line"});
        }),
        h("circle",{cx:76,cy:0,r:4,className:"ci-diet-chart-text"}),
        h("title",null,node.key+" ← "+node.needs.join(", ")),
        h("text",{x:86,y:4,fontSize:11,className:"ci-diet-chart-text"},node.key.slice(0,24)),
        ...[node.before,node.after].map((on,j)=>h("rect",{key:j,x:260+j*75,y:-7,width:55,height:14,rx:3,className:on?(j?"ci-diet-chart-after":"ci-diet-chart-before"):"ci-diet-chart-outline"}))
      ))) : null,
    h("svg", {role:"img", "aria-label":t("measure.scenario"),viewBox:"0 0 360 68",style:{width:"100%",maxWidth:"540px"}},
      ...[scenario.baselineSeconds,scenario.scenarioSeconds].map((seconds,i) => h("g",{key:i},
        h("text",{x:0,y:18+i*32,className:"ci-diet-chart-text",fontSize:11},t(i ? "measure.after" : "measure.before")),
        h("rect",{x:88,y:5+i*32,height:17,rx:3,width:205*seconds/Math.max(1,scenario.baselineSeconds,scenario.scenarioSeconds),className:i ? "ci-diet-chart-after" : "ci-diet-chart-before"}),
        h("text",{x:300,y:18+i*32,className:"ci-diet-chart-text",fontSize:11},seconds.toFixed(1)+" s")))),
    h("div", { className: "ci-diet-stack-sm" },
      h("strong", null, t("measure.scenario") + " · " + scenario.baselineSeconds.toFixed(1) + " s → " + scenario.scenarioSeconds.toFixed(1) + " s"),
      h("p", null, t("measure.scenarioDelta") + " " + scenario.reductionSeconds.toFixed(1) + " s · "
        + t(scenario.pathChanged ? "measure.pathChanged" : "measure.pathUnchanged")
        + " · " + t("measure.timingSamples") + " " + scenario.beforeSamples + "/" + scenario.afterSamples),
      h("p", null, t("measure.criticalJobs") + " · " + names(scenario.baselineJobs, scenario.baselineJobCount)
        + (scenario.pathChanged ? " → " + names(scenario.scenarioJobs, scenario.scenarioJobCount) : ""))));
}

function transitionView(transition: TransitionDisplay, t: Translate, key: string): unknown {
  return React.createElement("div", { key, className: "ci-diet-stack-sm ci-diet-field-help" },
    React.createElement("p", { className: "ci-diet-group-desc" }, t("measure.transition") + " · " + transition.lastBefore.createdAt + " → " + transition.firstAfter.createdAt),
    React.createElement("p", { className: "ci-diet-field-help" }, t("measure.historyThrough") + " " + transition.historyThrough));
}

export function matchingProposal(suggestion: SampleSuggestion | undefined, before: number[] | null, after: number[] | null) {
  if (suggestion?.state !== "ready" || !before || !after) return undefined;
  const matches = (ids: number[], runs: SuggestedRun[]) =>
    ids.length === runs.length && ids.every((id, index) => id === runs[index]!.id);
  return matches(before, suggestion.before) && matches(after, suggestion.after) ? suggestion.verified?.proposalId : undefined;
}

/** Sample order is user-selected, never presented as a causal time series. */
export function measurementView(props: {
  id: string; state: string; measurement: unknown; suggestion?: SampleSuggestion; before: string; after: string; busy: boolean; networkEnabled: boolean;
  t: Translate; edit(phase: Phase, text: string): void; suggest(): void; measure(before: number[], after: number[], proposalId?: string): void;
}): unknown {
  const { t } = props, h = React.createElement;
  const before = selectedRunIds(props.before), after = selectedRunIds(props.after);
  const saved = validMeasurement(props.measurement, props.id) ? props.measurement : null;
  const fields = (["before", "after"] as const).map((phase) => h("label", { key: phase, className: "ci-diet-label" },
    t("measure." + phase), h("input", { type: "text", maxLength: 420, value: props[phase], disabled: props.busy,
      "aria-label": t("measure." + phase) + " " + props.id, placeholder: "100,101", className: "ci-diet-input",
      onChange: (event: { target: { value: string } }) => props.edit(phase, event.target.value) })));
  const suggestion = props.suggestion;
  const proposalId = matchingProposal(suggestion, before, after);
  const proposed = suggestion === undefined ? null : h("div", { role: "status" },
    h("p", { className: "ci-diet-group-desc" }, t("measure.suggestion." + suggestion.state)
      + (suggestion.historyThrough === null ? "" : " · " + suggestion.historyThrough)),
    saved && suggestion.state === "ready" ? (["before", "after"] as const).map(phase => {
      const label = (run: { id: number; attempt?: number }) => "#" + run.id + " (" + t("measure.attempt") + " " + (run.attempt ?? 1) + ")";
      const previous = saved.effect[phase].runs.map(label), current = suggestion[phase].map(label);
      const added = current.filter(run => !previous.includes(run));
      const removed = previous.filter(run => !current.includes(run));
      return h("p", { key: "diff-" + phase, className: "ci-diet-group-desc" }, [
        t("measure." + phase), added.length ? t("measure.added") + " " + added.join(", ") : "",
        removed.length ? t("measure.removed") + " " + removed.join(", ") : "",
        !added.length && !removed.length ? t("measure.hold.UNCHANGED") : "",
      ].filter(Boolean).join(" · "));
    }) : null,
    suggestion.verified === null ? null : transitionView(suggestion.verified.transition, t, "suggested-transition"),
    suggestion.scope === null ? null : h("p", { className: "ci-diet-group-desc" }, suggestion.scope.branch + " · "
      + suggestion.scope.event + (suggestion.scope.pullRequest === null ? "" : " · PR #" + suggestion.scope.pullRequest)),
    ...(["before", "after"] as const).filter((phase) => suggestion[phase].length > 0).map((phase) =>
      h("p", { key: phase, className: "ci-diet-group-desc" }, t("measure." + phase) + " · "
        + suggestion[phase].map(({ id, conclusion, attempt }) => "#" + id + " (" + conclusion + ", " + t("measure.attempt") + " " + attempt + ")").join(", "))),
    suggestion.excludedCount === 0 ? null : h("section", { className: "ci-diet-stack-sm" },
      h("h4", { className: "ci-diet-label" }, t("measure.excluded") + " (" + suggestion.excluded.length + "/" + suggestion.excludedCount + ")"),
      h("ul", { className: "ci-diet-review-reasons" }, ...suggestion.excluded.map(({ id, phase, reason }, index) => h("li", { key: index },
        "#" + id + (phase === null ? "" : " · " + t("measure." + phase)) + " · " + t("measure.reason." + reason))))));
  const details: unknown[] = [];
  if (saved === null) details.push(h("p", { key: "empty", className: "ci-diet-group-desc" }, t("measure.empty")));
  else {
    const effect = saved.effect;
    if (effect.selection === "manual") details.push(h("p", { key: "manual" }, t("measure.hold.MANUAL")));
    details.push(h("p", { key: "at", className: "ci-diet-group-desc" },
      t("measure.comparison." + effect.comparisonStatus) + " · " + saved.measuredAt));
    if (effect.warnings.length) details.push(h("section", { key: "warnings" },
      h("h4", { className: "ci-diet-label" }, t("measure.limits")),
      h("ul", { className: "ci-diet-review-reasons" }, ...effect.warnings.map((warning, i) => h("li", { key: i }, warning)))));
    if (effect.transition !== null) details.push(transitionView(effect.transition, t, "measured-transition"));
    if (!effect.comparable) details.push(h("p", { key: "blocked", role: "status" }, t("measure.blocked") + ": " + effect.blockers.join(", ")));
    else details.push(h("strong", { key: "delta" }, t("measure.delta") + ": " + effect.observedReductionSeconds?.toFixed(1) + " s · "
      + t("measure.medianDelta") + " " + effect.observedMedianReductionSeconds?.toFixed(1) + " s"));
    const confidence = effect.confidence;
    if (confidence) {
      const interval = confidence.medianReductionInterval;
      const rate = confidence.environmentMatchRate;
      details.push(h("div", { key: "confidence", className: "ci-diet-stack-sm" },
        h("p", { className: "ci-diet-group-desc" }, t("measure.match") + " " + (rate === null ? "—" : (100 * rate).toFixed(1) + "%")),
        h("p", { className: "ci-diet-group-desc" }, t("measure.interval") + " " + (interval === null ? t("measure.hold." + confidence.reason)
          : "[" + interval.lowerSeconds.toFixed(1) + ", " + interval.upperSeconds.toFixed(1) + "] s"))));
    }
    const rows: ComparisonRow[] = [];
    const compare = (key: string, format: (summary: SampleSummary) => string) =>
      rows.push([t("measure." + key), format(effect.before), format(effect.after)]);
    compare("mean", s => seconds(effect.comparable ? s.meanSuccessfulRunnerSeconds : null));
    compare("median", s => seconds(s.medianSuccessfulRunnerSeconds));
    if (effect.before.observedExecutionSpan || effect.after.observedExecutionSpan) {
      compare("executionSpan", s => seconds(s.observedExecutionSpan?.medianSeconds ?? null, s.observedExecutionSpan?.samples));
    }
    compare("success", s => ((s.successRate ?? 0) * 100).toFixed(0) + "% (" + s.successes + "/" + s.selectedRuns + ")");
    compare("rerun", s => ((s.rerunRate ?? 0) * 100).toFixed(0) + "% (n=" + s.selectedRuns + ")");
    compare("timingSamples", s => String(s.timingSamples));
    compare("reliabilitySamples", s => String(s.reliabilitySamples));
    if (confidence?.before || confidence?.after) {
      const range = (s: Spread | null) => s ? s.q1Seconds.toFixed(1) + "–" + s.q3Seconds.toFixed(1) + " s" : "—";
      const outliers = (s: Spread | null) => s ? s.outlierRunIds.map(id => "#" + id).join(", ") || "0" : "—";
      rows.push(["Q1–Q3", range(confidence.before), range(confidence.after)],
        [t("measure.outliers"), outliers(confidence.before), outliers(confidence.after)]);
    }
    details.push(comparisonTable(t("measure.title"), rows, t));
    if (effect.criticalPathScenario !== undefined && effect.comparable) details.push(scenarioView(effect.criticalPathScenario, t));
    const series = (["before", "after"] as const).map((phase) => ({ phase, points: effect[phase].runs.flatMap((run) =>
      run.observation === null ? [] : [{ id: run.id, seconds: run.observation.jobs.reduce((sum, job) => sum + job.seconds, 0) }]) }));
    const max = Math.max(1, ...series.flatMap((s) => s.points.map((p) => p.seconds)));
    if (effect.comparable) details.push(h("svg", { key: "chart", viewBox: "0 0 320 90", role: "img", "aria-label": t("measure.samples"),
      style: { width: "100%", maxWidth: "480px", height: "100px" } }, h("title", null, t("measure.samples")),
      ...series.map(({ phase, points }) => h("g", { key: phase },
        h("polyline", { points: points.map((p, i) => (10 + i * 300 / Math.max(1, points.length - 1)) + "," + (80 - p.seconds / max * 70)).join(" "),
          className: phase === "before" ? "ci-diet-chart-series-before" : "ci-diet-chart-series-after" }),
        ...points.map((p, i) => h("circle", { key: p.id, cx: 10 + i * 300 / Math.max(1, points.length - 1), cy: 80 - p.seconds / max * 70, r: 3,
          className: phase === "before" ? "ci-diet-chart-before" : "ci-diet-chart-after" },
          h("title", null, t("measure." + phase) + " #" + p.id + ": " + p.seconds + " s")))))));
    details.push(h("p", { key: "samples", className: "ci-diet-group-desc" }, t("measure.samples") + " · "
      + series.map((s) => t("measure." + s.phase) + ": " + s.points.map((p) => "#" + p.id + " " + p.seconds + " s").join(", ")).join(" / ")));
    if (effect.cache.length > 0) details.push(cacheView(effect.cache, effect.cacheCount, t));
  }
  return h("section", { className: "ci-diet-review-measurement", "aria-label": t("measure.title") },
    h("h3", { className: "ci-diet-review-subhead" }, t("measure.title")),
    h("p", { className: "ci-diet-group-desc" }, t("measure.basis")),
    h("div", { className: "ci-diet-record", role: "status" }, ...details),
    h("button", { type: "button", className: "ci-diet-discard", disabled: props.busy || props.state !== "APPLIED", onClick: props.suggest },
      t("measure.suggest")),
    proposed, h("p", { className: "ci-diet-group-desc" }, t("measure.hint")),
    h("div", { className: "ci-diet-pair", role: "group", "aria-label": t("measure.samples") }, ...fields),
    before && after && !proposalId ? h("p", { className: "ci-diet-group-desc" }, t("measure.hold.MANUAL")) : null,
    h("p", { className: "ci-diet-group-desc" }, t(props.networkEnabled ? "measure.network" : "measure.off")),
    h("button", { type: "button", className: "ci-diet-save", disabled: props.busy || !props.networkEnabled || props.state !== "APPLIED"
      || before === null || after === null || new Set([...(before ?? []), ...(after ?? [])]).size !== (before?.length ?? 0) + (after?.length ?? 0),
      onClick: () => { if (before && after) props.measure(before, after, proposalId); } }, t("measure.action")));
}
