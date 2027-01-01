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
import { gitProjectFolder, resetGitRoots } from '../git/git-root.js';

import { nearestHolding, type NearestHolder } from './nearest-holding.js';
import { entryPresentIn } from './path-present.js';
import { readTextContentSyncOutside } from './text-file.js';

const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const PACKAGE_JSON_FILENAME = 'package.json';
const PNPM_WORKSPACE_FILENAME = 'pnpm-workspace.yaml';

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
 * Whether a `pnpm-workspace.yaml` lists a package. pnpm keeps settings in that file too, and with those alone it declares no
 * workspace. Read as text, since this entry loads no YAML parser: only an entry seen to follow a `packages` at the start of a
 * line counts, so a file written another way (one flow mapping, or indented as a whole) is no workspace.
 */
function listsPackages(text: string): boolean {
  const key = /^(["']?)packages\1[ \t]*:/m.exec(text);
  if (key === null) return false;
  const value = text.slice(key.index + key[0].length).replaceAll(/(?:^|\s)#.*/gm, '').trimStart();
  return /^(?:-[ \t]+[^\s]|\[\s*[^\s\]])/.test(value);
}

/** Whether a folder declares a workspace: see {@link findNodeWorkspaceRoot}. */
function declaresWorkspace(folder: string): boolean {
  const textOf = (name: string): string | null => (entryPresentIn(folder, name, 'projectRootSearch')
    ? readTextContentSyncOutside('projectRootSearch', safePath.join(folder, name)).text
    : null);
  try {
    if (listsPackages(textOf(PNPM_WORKSPACE_FILENAME) ?? '')) return true;
    // Through the decoding seam: this is the ADOPTER's manifest, not ours,
    // and a UTF-8 BOM in front of `{` makes `JSON.parse` throw — which the
    // `catch` below would silently report as "not the workspace root".
    const parsed: unknown = JSON.parse(textOf(PACKAGE_JSON_FILENAME) ?? 'null');
    return typeof parsed === 'object' && parsed !== null && 'workspaces' in parsed;
  } catch (error) {
    // Not JSON: not a manifest this walk can read, so skip it and keep
    // walking up. Gone between the probe and the read counts the same. A
    // manifest the OS refused (`EACCES`), or a directory named
    // `package.json` (`EISDIR`), is neither — reading past it would make
    // the walk settle on the WRONG root, silently.
    if (!(error instanceof SyntaxError) && !isPathAbsentError(error)) throw error;
    return false;
  }
}

/**
 * Find the nearest folder that declares a workspace, by walking up: its package.json has a "workspaces" key, or it holds
 * a `pnpm-workspace.yaml` that lists `packages`, which pnpm reads in place of that key.
 *
 * Used for Node-monorepo binary discovery and Node-specific tooling only.
 * NOT a substitute for findProjectRoot — VAT projects are not required to be
 * workspaces. Returns null when no folder declares one.
 *
 * @param startDir - Directory to start the walk from
 * @returns Path to the workspace root directory, or null if not found
 */
export function findNodeWorkspaceRoot(startDir: string): string | null {
  let current = safePath.resolve(startDir);
  while (current !== dirname(current)) {
    if (declaresWorkspace(current)) return current;
    current = dirname(current);
  }
  return null;
}

/** Which config governs each directory {@link findProjectRoot} has climbed through. */
const nearestConfig: NearestHolder = new Map();

/**
 * Reset the module-level walk-up memos: the config one here, and the git root
 * ones behind `gitFindRoot`, which {@link findProjectRoot} asks too.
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
  resetGitRoots();
}

/**
 * Take `directory` for the project root of all beneath it until {@link resetProjectRootCaches}, for a caller that has
 * reported the refusal of its config by {@link findProjectRoot} and goes on: what it calls then answers the same.
 */
export function assumeProjectRoot(directory: string): void {
  const root = safePath.resolve(directory);
  nearestConfig.set(root, root);
}

/**
 * Find the VAT project root.
 *
 * Discovery ladder (checks startDir itself first, then each ancestor):
 *   1. Directory containing vibe-agent-toolkit.config.yaml → that directory
 *   2. What `gitProjectFolder` answers                     → that directory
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
  return nearestHolding(CONFIG_FILENAME, 'projectRootSearch', startDir, nearestConfig) ?? gitProjectFolder(startDir);
}
