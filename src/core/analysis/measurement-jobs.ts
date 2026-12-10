import type { JobObservation } from "./run-comparison.ts";
import { directoryOf } from "../rules/npm-cache.ts";
import { attributeWorkflowJobs } from "../workflow/attribution.ts";
import { timingGraphOf } from "./critical-work.ts";
import type { WorkflowDefinition, WorkflowJob, WorkflowStep } from "../workflow/model.ts";

type StepObservation = JobObservation["steps"][number];
type CacheTiming = NonNullable<JobObservation["cacheTiming"]>;
const INSTALLS = new Map<string, CacheTiming["manager"]>([
  ["npm ci", "npm"], ["pnpm install --frozen-lockfile", "pnpm"], ["bun install --frozen-lockfile", "bun"],
]);
const EXPLICIT_CACHE = /^actions\/cache(?:\/(restore|save))?@[^\s]+$/i;

function observationOf(step: WorkflowStep, observed: readonly StepObservation[]): StepObservation | null {
  const declared = step.name ?? step.uses ?? step.run?.trim().split(/\r?\n/, 1)[0];
  const matches = observed.filter(({ name }) => name === declared || (step.name === null && name === "Run " + declared));
  return matches.length === 1 ? matches[0]! : null;
}

function cacheState(restore: WorkflowStep | undefined, workflowJob: WorkflowJob, observed: readonly StepObservation[]): CacheTiming["state"] {
  if (restore === undefined || observationOf(restore, observed)?.conclusion !== "success"
    || restore.withEntries.some((entry) => entry.key === "lookup-only" && entry.literal !== "false")) return "unknown";
  const idOf = (step: WorkflowStep) => step.otherEntries.find((entry) => entry.key === "id" && entry.kind === "literal")?.literal;
  const id = idOf(restore);
  if (id == null || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)
    || workflowJob.steps.some((step) => step !== restore && idOf(step)?.toLowerCase() === id.toLowerCase())) return "unknown";
  const states = new Set<CacheTiming["state"]>();
  for (const step of workflowJob.steps) {
    if (step.index <= restore.index || step.condition === undefined) continue;
    const condition = step.condition.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
    const match = /^steps\.([A-Za-z_][A-Za-z0-9_-]*)\.outputs\.cache-hit\s*==\s*'(true|)'$/.exec(condition);
    if (match?.[1] === id && observationOf(step, observed)?.conclusion === "success") states.add(match[2] === "true" ? "warm" : "cold");
  }
  return states.size === 1 ? [...states][0]! : "unknown";
}

function cacheTiming(definition: WorkflowDefinition, job: WorkflowJob, observed: readonly StepObservation[]): CacheTiming | null {
  const installs = job.steps.filter((step) => INSTALLS.has(step.run?.trim() ?? ""));
  if (installs.length !== 1) return null;
  const install = installs[0]!;
  const manager = INSTALLS.get(install.run!.trim())!;
  const directory = directoryOf(definition, job, install);
  if (directory === null) return null;
  const setupPattern = manager === "bun" ? /^oven-sh\/setup-bun@[^\s]+$/i : /^actions\/setup-node@[^\s]+$/i;
  const setups = job.steps.filter((step) => setupPattern.test(step.uses ?? ""));
  const setup = setups[0];
  if (setups.length !== 1 || setup === undefined || setup.index >= install.index) return null;
  const caches = job.steps.filter((step) => EXPLICIT_CACHE.test(step.uses ?? ""));
  const restores = caches.filter((step) => !step.uses!.toLowerCase().startsWith("actions/cache/save@"));
  const saves = caches.filter((step) => !restores.includes(step));
  if (restores.length > 1 || saves.length > 1
    || (saves.length > 0 && /^actions\/cache@/i.test(restores[0]?.uses ?? "")) || restores.some((step) => step.index >= install.index)
    || saves.some((step) => step.index <= install.index)) return null;

  const observedInstall = observationOf(install, observed);
  const observedSetup = observationOf(setup, observed);
  if (observedInstall?.conclusion !== "success" || observedSetup?.conclusion !== "success") return null;
  const cacheSteps = caches.map((step) => observationOf(step, observed));
  if (cacheSteps.some((step) => step === null) || new Set([observedInstall, observedSetup, ...cacheSteps]).size !== cacheSteps.length + 2) return null;

  let setupSeconds = observedSetup.seconds;
  let cacheSeconds = cacheSteps.reduce((sum, step) => sum + (step?.seconds ?? 0), 0);
  const restore = restores[0], save = saves[0];
  const restoreSeconds = restore === undefined
    || restore.withEntries.some((entry) => entry.key === "lookup-only" && entry.literal !== "false")
    ? null : observedSeconds(observationOf(restore, observed));
  let saveSeconds = save === undefined ? null : observedSeconds(observationOf(save, observed));
  const usedPostSteps = new Set<StepObservation>();
  for (const step of [setup, ...caches]) {
    const postName = "Post " + (step.name ?? step.uses);
    const defaultPost = step.name === null ? "Post Run " + step.uses : postName;
    const posts = observed.filter(({ name }) => name === postName || name === defaultPost);
    if (posts.length > 1) return null;
    const post = posts[0];
    if (post === undefined) continue;
    if (usedPostSteps.has(post) || cacheSteps.includes(post) || post === observedInstall || post === observedSetup) return null;
    usedPostSteps.add(post);
    if (step === setup) setupSeconds += post.seconds;
    else {
      cacheSeconds += post.seconds;
      if (step === restore && /^actions\/cache@/i.test(step.uses ?? "")) saveSeconds = observedSeconds(post);
    }
  }
  return { manager, directory, state: cacheState(restore, job, observed), setupSeconds, installSeconds: observedInstall.seconds,
    cacheSeconds, restoreSeconds, saveSeconds };
}

function observedSeconds(step: StepObservation | null): number | null {
  if (step?.conclusion === "success") return step.seconds;
  return step?.conclusion === "skipped" ? 0 : null;
}

/** Derive measurement scope from the exact definitions verified by the collector. */
export function attributeMeasurementJobs(definition: WorkflowDefinition, jobs: readonly JobObservation[],
  definitionRefs: readonly string[] = []) {
  const { attributions, graph, issues, instanceCount } = attributeWorkflowJobs(definition, jobs, definitionRefs);
  const rows = jobs.map((row, index) => {
    const attribution = attributions[index]!;
    const instance = attribution.ok ? attribution.instance : null;
    const timing = instance === null || row.conclusion === "skipped" ? null
      : cacheTiming(instance.definition, instance.job, row.steps);
    return { ...row, workflowIdentity: instance?.key ?? null, ...(timing === null ? {} : { cacheTiming: timing }) };
  });
  const timingGraph = definitionRefs.length > 0 && issues.length === 0 && jobs.length === instanceCount
    && attributions.every((row) => row.ok) && jobs.every((job) => job.conclusion !== "skipped")
    ? timingGraphOf(graph) : null;
  return { jobs: rows, timingGraph };
}
