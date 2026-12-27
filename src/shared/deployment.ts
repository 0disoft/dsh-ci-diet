export const PREFLIGHT_RULES = ["CD001", "CD006"] as const;

/** Only literal commands; substitutions, heredocs, pipelines and script wrappers stay untouched. */
function commands(source: string): string[][] | null {
  if (source.length > 16_384) return null;
  const out: string[][] = [];
  let words: string[] = [], word: string | null = null, quote = "";
  const flushWord = () => { if (word !== null) { words.push(word); word = null; } };
  const flush = () => { flushWord(); if (words.length > 0) out.push(words); words = []; };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote !== "") {
      if (ch === quote) { quote = ""; continue; }
      if ((quote === '"' && /[$`\\]/.test(ch)) || ch === "\n") return null;
      word = (word ?? "") + ch; continue;
    }
    if (ch === "'" || ch === '"') { word ??= ""; quote = ch; continue; }
    if (ch === "#" && word === null) {
      const newline = source.indexOf("\n", i);
      if (newline === -1) break;
      i = newline - 1;
      continue;
    }
    if (/[$`\\<>|(){}]/.test(ch)) return null;
    if (ch === "&") { if (source[++i] !== "&") return null; flush(); continue; }
    if (ch === ";" || ch === "\n") { if (words[0] === "cd") return null; flush(); continue; }
    if (ch === " " || ch === "\t") { flushWord(); continue; }
    word = (word ?? "") + ch;
  }
  if (quote !== "") return null;
  flush(); return out;
}

function skipsDeployment(args: readonly string[]): boolean {
  if (args[0] !== "git") return args.some(a => ["--dry-run", "-n", "--help", "-h", "--version"].includes(a));
  let dryRun = false;
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--help" || arg === "--version") return true;
    if (arg === "--dry-run" || arg === "--no-dry-run") {
      dryRun = arg === "--dry-run";
    } else if (["--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules"].includes(arg)) {
      i++;
    } else if (arg.startsWith("-") && !arg.startsWith("--")) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (flag === "o") {
          // -o consumes the rest of its argument or the following word.
          if (j + 1 === arg.length) i++;
          break;
        }
        if (flag === "h") return true;
        if (flag === "n") dryRun = true;
      }
    }
  }
  return dryRun;
}

/** Resolve explicit cd / git -C before a recognized publish command, without executing shell text. */
export function matchDeployment(command: string, cwd: string, resolve: (base: string, path: string) => string): string[] {
  const parsed = commands(command);
  if (parsed === null) return [];
  let current = cwd;
  const roots = new Set<string>();
  for (const words of parsed) {
    const [head, verb] = words;
    if (head === "cd") {
      if (words.length !== 2 || verb === "" || verb === "-" || verb === "~") return [];
      current = resolve(current, verb!); continue;
    }
    let args = words;
    let root = current;
    if (head === "git" && verb === "-C") {
      if (words[2] === undefined) return [];
      if (words[2] !== "") root = resolve(current, words[2]);
      args = ["git", ...words.slice(3)];
    }
    const publish = args[0] === "git" && args[1] === "push"
      || ["npm", "pnpm", "bun"].includes(args[0] ?? "") && args[1] === "publish"
      || args[0] === "yarn" && (args[1] === "publish" || args[1] === "npm" && args[2] === "publish")
      || args[0] === "wrangler" && args[1] === "deploy"
      || args[0] === "npx" && args[1] === "wrangler" && args[2] === "deploy"
      || ["npm", "pnpm", "bun"].includes(args[0] ?? "") && args[1] === "run" && args[2] === "deploy";
    if (publish && !skipsDeployment(args)) roots.add(root);
    // A preceding arbitrary command could change directory or replace the workflow.
    // Do not pretend that an inspection before that command covers its output.
    if (!publish && head !== "git") return [];
    if (head === "git" && !publish && !["status", "diff", "log", "add", "commit"].includes(args[1] ?? "")) return [];
  }
  return roots.size <= 4 ? [...roots] : [];
}

/** Syntax only. No access to the host workspace or filesystem. */
export function previewDeployment(command: string): boolean {
  return matchDeployment(command, "", (base, path) => base + "\0" + path).length > 0;
}
