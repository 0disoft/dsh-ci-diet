import { parseWorkflow } from "../workflow/parse.ts";
import type { WorkflowDefinition } from "../workflow/model.ts";
import { MAX_CONTENT_BYTES, type GitHubRun } from "../../adapters/github/client.ts";
import { splitWorkflowRef } from "../../adapters/github/workflow-evidence.ts";
const MAX_CACHED_WORKFLOW_SOURCES = 16;

/** Resolve the repository-relative workflow file a run executed. */
export function workflowFilePath(run: GitHubRun, knownPaths: ReadonlyMap<number, string>): string {
  const listed = run.workflow_id === undefined ? undefined : knownPaths.get(run.workflow_id);
  if (listed !== undefined && (run.path === listed || (!/\.ya?ml$/i.test(run.path) && run.path.startsWith(listed + "@")))) return listed;
  // The run may refer to an older filename after the workflow was renamed.
  return splitWorkflowRef(run.path, run.head_branch);
}

/** Reuse parsed definitions across refs without keeping every source in memory. */
export function cachedWorkflowParser(): typeof parseWorkflow {
  const sources = new Map<string, Map<string, WorkflowDefinition>>();
  return (path, text) => {
    if (text.length > MAX_CONTENT_BYTES) return parseWorkflow(path, text);
    let paths = sources.get(text);
    const existing = paths?.get(path);
    if (existing !== undefined) return existing;

    const definition = parseWorkflow(path, text);
    if (paths === undefined) {
      paths = new Map();
      sources.set(text, paths);
      if (sources.size > MAX_CACHED_WORKFLOW_SOURCES) {
        const oldest = sources.keys().next();
        if (!oldest.done) sources.delete(oldest.value);
      }
    }
    paths.set(path, definition);
    return definition;
  };
}

