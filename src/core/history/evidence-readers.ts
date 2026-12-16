import type { WorkflowDefinition } from "../workflow/model.ts";
import { cachedWorkflowParser } from "./definitions.ts";
import type { SyncObservations } from "./checkpoint.ts";
import type { GitHubClient } from "../../adapters/github/client.ts";
import { API_VERSION } from "../../adapters/github/transport.ts";
import { isCommitSha } from "../../adapters/github/workflow-evidence.ts";

export function evidenceReaders(
  effectiveClient: GitHubClient,
  observations: SyncObservations,
  signal: AbortSignal,
  now: Date,
) {
  const parseDefinition = cachedWorkflowParser();
  const workflowsByRef = new Map<string, Promise<WorkflowDefinition>>();
  const parentsByRef = new Map<string, Promise<readonly string[] | null>>();
  function readDefinition(path: string, ref: string): Promise<WorkflowDefinition> {
    const key = JSON.stringify([API_VERSION, "content", path, ref]);
    const existing = workflowsByRef.get(key);
    if (existing !== undefined) return existing;
    const reading = (async () => {
      signal.throwIfAborted();
      const cached = observations.cached(key);
      if (cached?.kind === "content") {
        observations.reused.definitions++;
        return parseDefinition(path, cached.text);
      }
      const content = await effectiveClient.contents(path, ref);
      signal.throwIfAborted();
      if (content === null) throw new Error("WORKFLOW_CONTENT_UNAVAILABLE");
      const definition = parseDefinition(path, content.text);
      observations.record({ kind: "content", key, at: now.getTime(), text: content.text });
      return definition;
    })();
    workflowsByRef.set(key, reading);
    return reading;
  }
  function readParents(ref: string): Promise<readonly string[] | null> {
    const key = JSON.stringify([API_VERSION, "parents", ref]);
    const existing = parentsByRef.get(key);
    if (existing !== undefined) return existing;
    const reading = (async () => {
      signal.throwIfAborted();
      const cached = observations.cached(key);
      if (cached?.kind === "parents" && cached.parents.every(isCommitSha)) {
        observations.reused.commits++;
        return cached.parents;
      }
      const parents = await effectiveClient.commitParents(ref);
      signal.throwIfAborted();
      if (parents !== null)
        observations.record({ kind: "parents", key, at: now.getTime(), parents });
      return parents;
    })();
    parentsByRef.set(key, reading);
    return reading;
  }

  return { readDefinition, readParents };
}
