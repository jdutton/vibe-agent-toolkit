/**
 * The configs a project declares in `resources.typescript.configs`, placed under the analysis roots
 * of a run: what the tsconfig step adds to level 0 of each root's walk, after the configs the
 * scripts invoke.
 *
 * Each entry is a relative path written with `/` (the schema refuses an absolute path, a package
 * name and a backslash; this function places whatever path it is given), resolved through
 * `resolveAssetReference` from the config file's directory: its path branch, a lexical join with no
 * I/O. One spelling rule for both lanes: a declared entry is spelled the way the invoked lane spells
 * a `tsc -p` argument. Only placement reads the disk: each root and the config file's directory are
 * compared by their real paths ({@link resolveRootPath}, one `realpath` each per call), so `/var`
 * and `/private/var`, or a root reached through a link, compare equal. The rest of the entry is
 * kept as written, normalized lexically, root-relative: a committed link is read by its own name, a
 * case-only misspelling names no git content on any volume (as a `-p` argument would not), and an
 * entry through a `node_modules` link stays under `node_modules`. Whether the project is a file or a
 * directory holding `tsconfig.json` is the step's question (`configOfProject`), asked of git content.
 *
 * The data stage calls this only when it runs the tsconfig step, so a run naming no TypeScript
 * relation never resolves an entry.
 */

import { relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { resolveAssetReference } from '@vibe-agent-toolkit/utils/io';

import { resolveRootPath } from './identity.js';

/** A root of the run, as the data stage holds it. */
interface RunRoot {
  readonly id: string;
  /** Its absolute path, in any spelling. */
  readonly path: string;
}

/**
 * One declared entry, placed: under the deepest root that holds it, as a root-relative project
 * (`.` for the root itself) the step names a config from as it does a `tsc -p` argument; or under no
 * root, charged to the root that holds the config file (whose step refuses it).
 */
export type DeclaredTsconfig =
  | { readonly entry: string; readonly root: string; readonly project: string }
  | { readonly entry: string; readonly root: string; readonly outside: true };

/** A root reduced to its one spelling. */
interface RealRoot {
  readonly id: string;
  readonly realRoot: string;
}

/**
 * Place each declared entry under the run's roots.
 *
 * @param entries - The entries as written, in config order
 * @param configDir - The directory of the config file that declares them, absolute
 * @param roots - The run's roots, in order
 * @returns One placement per entry, in config order; none when the run has no root
 */
export function declaredTsconfigsOf(entries: readonly string[], configDir: string, roots: readonly RunRoot[]): DeclaredTsconfig[] {
  if (entries.length === 0 || roots.length === 0) return [];
  const real = roots.map((root): RealRoot => ({ id: root.id, realRoot: resolveRootPath(root.path) }));
  const realConfigDir = resolveRootPath(configDir);
  // An outside entry needs one root's step to refuse it: the root holding the config file; when none
  // does (a config file named from elsewhere), the first root, which the CLI makes the project root.
  const owner = placementOf(real, realConfigDir)?.root ?? real[0]?.id;
  if (owner === undefined) return [];
  return entries.map((entry): DeclaredTsconfig => {
    const placed = placementOf(real, resolveAssetReference(entry, realConfigDir));
    return placed === undefined ? { entry, root: owner, outside: true } : { entry, root: placed.root, project: placed.project };
  });
}

/** @returns The deepest root that holds `absolute` lexically, with its root-relative project (`.` for the root); undefined under none */
function placementOf(roots: readonly RealRoot[], absolute: string): { readonly root: string; readonly project: string } | undefined {
  let best: { readonly root: string; readonly project: string; readonly depth: number } | undefined;
  for (const root of roots) {
    const relative = safePath.relative(root.realRoot, absolute);
    if (relativeEscapesRoot(relative) || (best !== undefined && best.depth >= root.realRoot.length)) continue;
    best = { root: root.id, project: relative === '' ? '.' : relative, depth: root.realRoot.length };
  }
  return best === undefined ? undefined : { root: best.root, project: best.project };
}
