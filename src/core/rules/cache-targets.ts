import { bunCacheTargets } from "./bun-cache.ts";
import { npmCacheTargets } from "./npm-cache.ts";
import type { NpmCacheTarget } from "./npm-cache.ts";

export function downloadCacheTargets(...args: Parameters<typeof bunCacheTargets>): NpmCacheTarget[] {
  const [workflow, root] = args;
  return [...npmCacheTargets(workflow, root), ...bunCacheTargets(...args)];
}
