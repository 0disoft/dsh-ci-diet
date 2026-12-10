import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

/** Read-only Git commands. Disable replacement objects and promisor fetches. */
export function readGit(cwd: string, args: readonly string[], maxBuffer = 2 * 1024 * 1024, input?: string): Buffer {
  return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
    cwd, timeout: 10_000, maxBuffer, windowsHide: true,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

export function gitWorktreeRoot(path: string): string {
  return realpathSync.native(readGit(path, ["rev-parse", "--show-toplevel"]).toString("utf8").replace(/\r?\n$/, ""));
}
