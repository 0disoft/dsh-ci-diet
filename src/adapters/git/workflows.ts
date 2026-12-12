import type { RuleContext } from "../../core/rules/types.ts";
import { WORKFLOW_MAX_BYTES, type DiscoveryResult, type SkippedWorkflow } from "../../core/scan/discover.ts";
import { readGit } from "./local.ts";

const WORKFLOW_DIRECTORY = ".github/workflows";
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const DEPENDENCY_LIMIT = 2 * 1024 * 1024;
const SOURCE_LIMIT = 16 * 1024 * 1024;
const TREE_ARG_BYTES = 8 * 1024;
const CONTENT_DEPENDENCY = /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|bun\.lock)$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type TreeEntry = { path: string; mode: string; oid: string; bytes: number };
interface FileGap { workflowPath: string; resource: string; reason: string }

function utf8(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("GIT_CONTENT_NOT_UTF8");
  return text;
}

function treeEntries(root: string, tree: string, paths: readonly string[] = []): TreeEntry[] {
  const listing = utf8(readGit(root, ["ls-tree", "-z", "-l", "--full-tree", tree, "--", ...paths]));
  return listing.split("\0").filter((line) => line !== "").map((line) => {
    const metadata = /^(\d{6}) \w+ ([0-9a-f]{40}|[0-9a-f]{64}) +([0-9]+|-)\t([\s\S]+)$/.exec(line);
    if (metadata === null) throw new Error("INVALID_GIT_TREE_ENTRY");
    return { mode: metadata[1]!, oid: metadata[2]!, bytes: Number(metadata[3]), path: metadata[4]! };
  });
}

function regularFile(entry: TreeEntry): boolean {
  return (entry.mode === "100644" || entry.mode === "100755") && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0;
}

/** Share bounded, immutable blob reads between the two compared trees. */
export class GitWorkflowBlobs {
  private readonly root: string;
  private readonly objects = new Map<string, Buffer | null>();
  private bytes = 0;

  constructor(root: string) {
    this.root = root;
  }

  preload(entries: readonly TreeEntry[]): void {
    const requests = new Map<string, TreeEntry>();
    let bytes = 0;
    for (const entry of entries) {
      if (this.objects.has(entry.oid) || requests.has(entry.oid) || bytes + entry.bytes > SOURCE_LIMIT) continue;
      requests.set(entry.oid, entry);
      bytes += entry.bytes;
    }
    if (requests.size === 0) return;
    const blobs = this.batch([...requests.values()], bytes);
    for (const [oid, blob] of blobs) {
      // Both trees can read up to one workflow and one dependency budget each.
      if (blob !== null) this.bytes += blob.length;
      this.objects.set(oid, blob);
    }
    if (this.bytes > 4 * SOURCE_LIMIT) {
      for (const [oid, blob] of this.objects) {
        this.objects.delete(oid);
        this.bytes -= blob?.length ?? 0;
        if (this.bytes <= 4 * SOURCE_LIMIT) break;
      }
    }
  }

  read(entry: TreeEntry): Buffer {
    this.preload([entry]);
    const blob = this.objects.get(entry.oid);
    if (blob == null || blob.length !== entry.bytes) throw new Error("GIT_BLOB_UNAVAILABLE");
    return blob;
  }

  private batch(entries: readonly TreeEntry[], bytes: number): Map<string, Buffer | null> {
    let response: Buffer;
    try {
      response = readGit(this.root, ["cat-file", "--batch"], Math.max(1024, bytes + 128 * entries.length),
        entries.map(({ oid }) => oid).join("\n") + "\n");
    } catch {
      return new Map(entries.map(({ oid }) => [oid, null]));
    }
    const result = new Map<string, Buffer | null>();
    let cursor = 0;
    for (const { oid, bytes } of entries) {
      const headerEnd = response.indexOf(10, cursor);
      if (headerEnd === -1) break;
      const header = response.toString("ascii", cursor, headerEnd);
      cursor = headerEnd + 1;
      if (header === oid + " missing") {
        result.set(oid, null);
        continue;
      }
      if (header !== oid + " blob " + bytes || response[cursor + bytes] !== 10) break;
      result.set(oid, response.subarray(cursor, cursor + bytes));
      cursor += bytes + 1;
    }
    for (const { oid } of entries) if (!result.has(oid)) result.set(oid, null);
    return result;
  }
}

export function gitCommit(root: string, revision: string): string | null {
  try {
    const commit = readGit(root, ["rev-parse", "--verify", "--end-of-options", revision + "^{commit}"]).toString("utf8").trim();
    return OBJECT_ID.test(commit) ? commit : null;
  } catch { return null; }
}

/** Scan Git blobs directly so checkout state, filters, hooks and symlinks are irrelevant. */
export function readGitWorkflows(root: string, commit: string, maxBytes = WORKFLOW_MAX_BYTES, blobs = new GitWorkflowBlobs(root)): {
  discovery: DiscoveryResult;
  dependencyGaps: readonly FileGap[];
  cacheSources(refs: readonly string[]): NonNullable<RuleContext["cacheSource"]>;
} {
  const workflows: DiscoveryResult["workflows"][number][] = [];
  const skipped: SkippedWorkflow[] = [];
  const dependencyGaps: FileGap[] = [];
  let workflowBytes = 0;
  try {
    const github = treeEntries(root, commit, [".github"]).find((entry) => entry.path === ".github");
    const folder = github?.mode === "040000"
      ? treeEntries(root, commit, [WORKFLOW_DIRECTORY]).find((entry) => entry.path === WORKFLOW_DIRECTORY) : undefined;
    if ([github, folder].some((entry) => entry !== undefined && entry.mode !== "040000")) {
      skipped.push({ path: WORKFLOW_DIRECTORY, reason: "WORKFLOW_NOT_A_FILE" });
    } else if (folder !== undefined) {
      const entries = treeEntries(root, folder.oid).filter(({ path }) => WORKFLOW_FILE.test(WORKFLOW_DIRECTORY + "/" + path));
      const selected = entries.filter((entry) => {
        if (!regularFile(entry) || (maxBytes > 0 && entry.bytes > maxBytes) || workflowBytes + entry.bytes > SOURCE_LIMIT) return false;
        workflowBytes += entry.bytes;
        return true;
      });
      const allowed = new Set(selected);
      blobs.preload(selected);
      for (const entry of entries) {
        const path = WORKFLOW_DIRECTORY + "/" + entry.path;
        if (!allowed.has(entry)) {
          skipped.push({ path, reason: regularFile(entry) ? "WORKFLOW_TOO_LARGE" : "WORKFLOW_NOT_A_FILE" });
          continue;
        }
        try { workflows.push({ path, text: utf8(blobs.read(entry)), bytes: entry.bytes }); }
        catch { skipped.push({ path, reason: "WORKFLOW_UNREADABLE" }); }
      }
    }
  } catch { skipped.push({ path: WORKFLOW_DIRECTORY, reason: "WORKFLOW_UNREADABLE" }); }

  let dependencyBytes = 0;
  const entries = new Map<string, TreeEntry | null>();
  const dependencies = new Map<string, Buffer>();
  function entryOf(ref: string): TreeEntry | null {
    if (entries.has(ref)) return entries.get(ref)!;
    const entry = treeEntries(root, commit, [ref]).find(({ path }) => path === ref) ?? null;
    entries.set(ref, entry);
    return entry;
  }

  function prefetchDependencies(refs: readonly string[]): void {
    const preload: TreeEntry[] = [];
    let chunk: string[] = [], length = 0;
    const loadEntries = () => {
      if (chunk.length === 0) return;
      try {
        const found = new Map(treeEntries(root, commit, chunk).map((entry) => [entry.path, entry]));
        for (const ref of chunk) {
          const entry = found.get(ref) ?? null;
          entries.set(ref, entry);
          if (entry !== null && CONTENT_DEPENDENCY.test(ref) && regularFile(entry) && entry.bytes <= DEPENDENCY_LIMIT) preload.push(entry);
        }
      } catch {
        // Let a real lookup provide the per-workflow evidence gap.
      }
      chunk = [];
      length = 0;
    };
    for (const ref of refs) {
      const bytes = Buffer.byteLength(ref) + 3;
      if (length + bytes > TREE_ARG_BYTES) loadEntries();
      chunk.push(ref);
      length += bytes;
    }
    loadEntries();
    blobs.preload(preload);
  }

  const sources = new Map(workflows.map(({ path, text }) => [path, text]));
  return {
    discovery: { root, workflows, skipped }, dependencyGaps,
    cacheSources(refs) {
      prefetchDependencies(refs);
      return (workflowPath) => ({
        text: sources.get(workflowPath)!,
        files: {
          invalid(ref) { dependencyGaps.push({ workflowPath, resource: ref, reason: "DEPENDENCY_UNSUPPORTED" }); },
          has(ref) {
            try { return entryOf(ref) !== null; }
            catch (error) {
              dependencyGaps.push({ workflowPath, resource: ref, reason: "DEPENDENCY_LOOKUP_UNAVAILABLE" });
              throw error;
            }
          },
          readTracked(ref) {
            const known = dependencies.get(ref);
            if (known !== undefined) return known;
            const entry = (() => {
              try { return entryOf(ref); }
              catch (error) {
                dependencyGaps.push({ workflowPath, resource: ref, reason: "DEPENDENCY_LOOKUP_UNAVAILABLE" });
                throw error;
              }
            })();
            if (entry === null) throw new Error("DEPENDENCY_NOT_PRESENT");
            try {
              if (!regularFile(entry) || entry.bytes > DEPENDENCY_LIMIT || dependencyBytes + entry.bytes > SOURCE_LIMIT) {
                throw new Error("DEPENDENCY_UNSUPPORTED");
              }
              const bytes = blobs.read(entry);
              utf8(bytes);
              dependencyBytes += bytes.length;
              dependencies.set(ref, bytes);
              return bytes;
            } catch (error) {
              dependencyGaps.push({ workflowPath, resource: ref, reason: "DEPENDENCY_UNREADABLE" });
              throw error;
            }
          },
        },
      });
    },
  };
}

/** Read repository policy only from the resolved base tree, never through a checkout or link. */
export function readPrSettings(root: string, commit: string, blobs: GitWorkflowBlobs) {
  const policy = ".github/ci-diet-policy.json", baseline = ".github/ci-diet-baseline.json";
  const entries = treeEntries(root, commit, [policy, baseline]);
  for (const entry of entries) {
    if (!regularFile(entry) || entry.bytes > 1024 * 1024) throw new Error("INVALID_PR_SETTINGS_FILE:" + entry.path);
  }
  blobs.preload(entries);
  function read(path: string): unknown {
    const entry = entries.find(item => item.path === path);
    if (!entry) return undefined;
    try { return JSON.parse(utf8(blobs.read(entry))); }
    catch { throw new Error("UNREADABLE_PR_SETTINGS:" + path); }
  }
  return { policy: read(policy), baseline: read(baseline) };
}
