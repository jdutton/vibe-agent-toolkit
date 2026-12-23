import type { MakeDirectoryOptions } from 'node:fs';
import path from 'node:path';

import { isPathAbsentError } from '../../errors/errno-table.js';
import { classifyFsFault } from '../../errors/fs-fault.js';
import { resolvedTempRootSpellings } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

import { walkedRealpathSync } from './link-following.js';
import { mkdirSync, outside, tempDirectoryName } from './primitives.js';
import { assertNoSnapshotCovers } from './tree-change/host-chain.js';

/**
 * `realpathSync.native(target)`, or `target` itself when there is nothing at
 * that path to canonicalize.
 *
 * Absence is the ONLY failure answered with the lexical path: `normalizePath`
 * is documented to accept a path that does not exist, and a path that does not
 * exist has no realpath. Everything else — `EACCES` on an ancestor, `ELOOP` on
 * a symlink cycle, `ENAMETOOLONG` — is the filesystem refusing a path that IS
 * there. Those used to come back as the lexical spelling with nothing to say
 * so, which put a lexical path where every caller compares canonical ones: a
 * containment check judged such a path by the spelling the OS had just refused
 * to resolve. They stay loud.
 *
 * Only when the native call AND the JS walk agree that nothing is there is the
 * lexical path the answer — the one fallback rule every native site shares
 * (`link-following.ts`), here with native separators kept. A chain beneath
 * `within` is read hop by hop before the kernel is asked (`walkedRealpathSync`);
 * one that leads to nothing is absent.
 */
function realpathOrSelf(target: string, within: string): string {
  try {
    // A dangle is `ENOENT` (absent, so the lexical path); a cycle is `ELOOP`, and stays loud.
    return walkedRealpathSync(target, within);
  } catch (error) {
    if (isPathAbsentError(error)) return target;
    throw error;
  }
}

/**
 * Normalize any path (resolve short names on Windows)
 *
 * Resolves Windows 8.3 short names (e.g., RUNNER~1) and symlinks — every link
 * beneath `within` read by its text first, so a link to `\\host\share` is
 * refused before the kernel is asked (`LinkChainRefusedError`).
 *
 * **Why this matters:**
 * - Windows may create paths with short names (8.3 format)
 * - Node.js operations may use long names while paths contain short names
 * - This causes path comparison failures and existsSync() issues
 * - realpathSync.native() resolves these to their actual filesystem paths
 *
 * `within` is an options object, never a second positional string: the earlier signature was
 * `normalizePath(...paths)`, whose two-path call was `(rel, base)` — it resolved the FIRST
 * against the SECOND — so a positional second string would still compile and silently stop
 * meaning "resolve `rel` against `base`", resolving it against cwd instead.
 *
 * @param target - The path, absolute or relative to cwd
 * @param options.within - The tree it is crawled in — the operator's own input, whose own
 *   ancestors are never probed — or `target` itself when it IS the operator's own path
 * @returns Real (normalized) path with **OS-native separators** (backslashes on Windows),
 * or the resolved spelling of a path that is not there. Use `toForwardSlash()` if you need
 * forward slashes for string comparison or display.
 * @throws LinkChainRefusedError for a chain through a network or device path; the OS's refusal of a probe, raw
 *
 * @example
 * ```typescript
 * const longPath = normalizePath('C:\\PROGRA~1\\nodejs', { within: 'C:\\PROGRA~1\\nodejs' });
 * // Result: 'C:\\Program Files\\nodejs'
 * const real = normalizePath(safePath.join(projectRoot, 'docs/a.md'), { within: projectRoot });
 * ```
 */
export function normalizePath(target: string, { within }: { readonly within: string }): string {
  return realpathOrSelf(path.resolve(target), within);
}

/**
 * Get normalized temp directory path
 *
 * On Windows, tmpdir() may return 8.3 short names like:
 * - C:\Users\RUNNER~1\AppData\Local\Temp
 *
 * This function returns the real (long) path:
 * - C:\Users\runneradmin\AppData\Local\Temp
 *
 * **Why this matters:**
 * - Node.js operations create directories with LONG names
 * - Tests using SHORT paths from tmpdir() will fail existsSync() checks
 * - This is a "works on Mac, fails on Windows CI" bug pattern
 *
 * @returns Normalized temp directory path with **OS-native separators** (resolves short names on Windows)
 * @throws FsFaultError on side `environment` when the OS refuses to resolve the temp directory
 *
 * @example
 * ```typescript
 * // ❌ WRONG - May return short path on Windows
 * const testDir = join(tmpdir(), 'test-dir');
 *
 * // ✅ RIGHT - Always returns real path
 * const testDir = join(normalizedTmpdir(), 'test-dir');
 * ```
 */
export function normalizedTmpdir(): string {
  // Resolved afresh on every call, as an answer always is: a temp directory repointed mid-run is
  // answered as it is now. Counting reuses what this made.
  const temp = resolvedTempRootSpellings();
  if (temp.failure !== null && !isPathAbsentError(temp.failure)) {
    // Every verb roots its scratch, staging and caches here: a refusal is VAT's scratch space failing.
    throw classifyFsFault(temp.failure, { side: 'environment', action: 'resolve the temporary directory', path: tempDirectoryName() });
  }
  // The real spelling when it resolved, the named one when the directory is absent; in this OS's separators.
  return path.normalize(temp.spellings.at(-1) ?? tempDirectoryName());
}

/**
 * Create directory and return normalized path
 *
 * Combines mkdirSync + realpathSync to ensure the returned path
 * matches the actual filesystem path (resolves Windows short names). Both
 * are ordinary calls: the directory is whatever the caller named, so one
 * outside the root counts as outside it, never as VAT's state by fiat.
 *
 * **Why this matters:**
 * - After mkdirSync(), the path might not match what filesystem uses
 * - On Windows, short path input creates long path output
 * - Subsequent existsSync() checks with original path may fail
 *
 * @param path - Directory path to create
 * @param options - Options for mkdirSync (e.g., recursive: true)
 * @returns Real (normalized) path to the created directory with **OS-native separators**
 *
 * @example
 * ```typescript
 * // ❌ WRONG - Path mismatch on Windows
 * const testDir = join(tmpdir(), 'test-dir');
 * mkdirSync(testDir, { recursive: true });
 * // testDir might be: C:\Users\RUNNER~1\...\test-dir
 * // But filesystem created: C:\Users\runneradmin\...\test-dir
 *
 * // ✅ RIGHT - Normalized path guaranteed
 * const testDir = mkdirSyncReal(
 *   join(tmpdir(), 'test-dir'),
 *   { recursive: true }
 * );
 * // testDir is now: C:\Users\runneradmin\...\test-dir (real path)
 * ```
 */
export function mkdirSyncReal(
  dirPath: string,
  options?: MakeDirectoryOptions
): string {
  return madeRealDirectory(null, dirPath, options);
}

/**
 * {@link mkdirSyncReal} with its purpose stated: an `outside` call for that purpose, so VAT's own
 * state created where it was configured is never an unintended write. The realpath is the same walked one either
 * way: it runs with the new directory as its own given root, so it counts inside that root, never
 * unintended, and its link chain is read before the kernel is asked.
 *
 * @param purpose - Why the directory may be outside the root
 * @param dirPath - Directory path to create
 * @param options - Options for mkdirSync (e.g., recursive: true)
 * @returns As {@link mkdirSyncReal}
 */
export function mkdirSyncRealAs(
  purpose: IoPurpose,
  dirPath: string,
  options: MakeDirectoryOptions | undefined,
): string {
  return madeRealDirectory(purpose, dirPath, options);
}

/** {@link mkdirSyncReal} (`null`: an ordinary mkdir) and {@link mkdirSyncRealAs}, as one. */
function madeRealDirectory(purpose: IoPurpose | null, dirPath: string, options: MakeDirectoryOptions | undefined): string {
  assertNoSnapshotCovers(dirPath);
  if (purpose === null) mkdirSync(dirPath, options);
  else outside.mkdirSync(purpose, dirPath, options);
  return realpathOrSelf(dirPath, dirPath);
}
