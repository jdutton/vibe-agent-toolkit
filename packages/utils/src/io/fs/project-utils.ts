/**
 * Canonical root-discovery primitives for VAT.
 *
 * These are CLI-BOUNDARY functions: inner libraries take a root as a parameter
 * rather than discovering one. All return `string | null` with no internal
 * fallbacks — a caller with no root must decide one rather than silently
 * falling back to an absolute path.
 */

import { dirname, parse } from 'node:path';

import { isPathAbsentError } from '../../errors/errno-table.js';
import { safePath } from '../../path-core.js';
import { resetGitRootCache } from '../git/git-root-cache.js';

import { entryPresentIn } from './path-present.js';
import { readTextContentSyncOutside } from './text-file.js';

const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const PACKAGE_JSON_FILENAME = 'package.json';

/**
 * Find the nearest vibe-agent-toolkit.config.yaml by walking up from startDir.
 *
 * Returns the path to the config file itself (not its directory). Returns null
 * if no config exists in any ancestor.
 *
 * @param startDir - Directory to start the walk from
 * @returns Path to the config file, or null if not found
 */
export function findConfigFile(startDir: string): string | null {
  let current = safePath.resolve(startDir);
  const root = parse(current).root;
  while (true) {
    if (entryPresentIn(current, CONFIG_FILENAME, 'projectRootSearch')) return safePath.join(current, CONFIG_FILENAME);
    if (current === root) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Find the nearest package.json with a "workspaces" key by walking up.
 *
 * Used for Node-monorepo binary discovery and Node-specific tooling only.
 * NOT a substitute for findProjectRoot — VAT projects are not required to be
 * npm workspaces. Returns null when no workspaces-bearing package.json is found.
 *
 * @param startDir - Directory to start the walk from
 * @returns Path to the workspace root directory, or null if not found
 */
export function findNodeWorkspaceRoot(startDir: string): string | null {
  let current = safePath.resolve(startDir);
  while (current !== dirname(current)) {
    const pkgPath = safePath.join(current, PACKAGE_JSON_FILENAME);
    if (entryPresentIn(current, PACKAGE_JSON_FILENAME, 'projectRootSearch')) {
      try {
        // Through the decoding seam: this is the ADOPTER's manifest, not ours,
        // and a UTF-8 BOM in front of `{` makes `JSON.parse` throw — which the
        // `catch` below would silently report as "not the workspace root".
        const parsed: unknown = JSON.parse(readTextContentSyncOutside('projectRootSearch', pkgPath).text);
        if (typeof parsed === 'object' && parsed !== null && 'workspaces' in parsed) {
          return current;
        }
      } catch (error) {
        // Not JSON: not a manifest this walk can read, so skip it and keep
        // walking up. Gone between the probe and the read counts the same. A
        // manifest the OS refused (`EACCES`), or a directory named
        // `package.json` (`EISDIR`), is neither — reading past it would make
        // the walk settle on the WRONG root, silently.
        if (!(error instanceof SyntaxError) && !isPathAbsentError(error)) throw error;
      }
    }
    current = dirname(current);
  }
  return null;
}

/** Per directory a walk climbed: the nearest directory, from it up, that holds one entry; `null` for none. */
type NearestHolder = Map<string, string | null>;

/**
 * What {@link findProjectRoot} has learned, one map per question. An entry is true of the directory
 * it is stored on, wherever the walk that wrote it began, so walks share them. One map for both
 * questions cannot be: "no config from here up" would then stop the search for a nearer `.git`.
 */
const nearestConfig: NearestHolder = new Map();
const nearestGit: NearestHolder = new Map();

/**
 * Reset the module-level walk-up caches: {@link findProjectRoot}'s, and the git
 * root memo behind `gitFindRoot`.
 *
 * Call at the start of each independent CLI invocation so in-process callers
 * (and integration tests sharing a vitest worker) don't observe stale results.
 *
 * They are cleared by this one function on purpose. They memoize the same
 * kind of fact (which ancestor governs a directory) and are invalidated by the
 * same events, so a caller that had to remember two reset names would sooner or
 * later remember only one.
 */
export function resetProjectRootCaches(): void {
  nearestConfig.clear();
  nearestGit.clear();
  resetGitRootCache();
}

/**
 * The nearest directory from `startDir` up that holds `name`, or `null`. It stops at the first
 * directory `known` answers for, and records its answer on every directory it climbed: none of
 * those holds `name` except the last, so the answer is each one's own.
 */
function nearestHolding(name: string, startDir: string, known: NearestHolder): string | null {
  const climbed: string[] = [];
  let current = safePath.resolve(startDir);
  let answer = known.get(current);
  while (answer === undefined) {
    climbed.push(current);
    const parent = dirname(current);
    if (entryPresentIn(current, name, 'projectRootSearch')) answer = current;
    else if (parent === current) answer = null;
    else {
      current = parent;
      answer = known.get(current);
    }
  }
  for (const dir of climbed) known.set(dir, answer);
  return answer;
}

/**
 * Find the VAT project root.
 *
 * Discovery ladder (checks startDir itself first, then each ancestor):
 *   1. Directory containing vibe-agent-toolkit.config.yaml → that directory
 *   2. Directory containing .git/                          → that directory
 *   3. null
 *
 * The config walk runs to completion first; only if no config is found anywhere
 * up the tree is there a second walk for .git/. A config wins over git at any
 * relative depth, because placing one is a stronger declaration of intent than
 * the git boundary.
 *
 * @param startDir - Directory to start the walk from
 * @returns Project root directory, or null if neither config nor git root found
 */
export function findProjectRoot(startDir: string): string | null {
  return nearestHolding(CONFIG_FILENAME, startDir, nearestConfig) ?? nearestHolding('.git', startDir, nearestGit);
}
