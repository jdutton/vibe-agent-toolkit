import { randomBytes } from 'node:crypto';

import { fsFaultOf, isSymlinkUnsupportedError } from '../../errors/errno-table.js';
import { safePath } from '../../path-core.js';

import { normalizedTmpdir } from './path-io.js';
import { outsideFs, symlink, symlinkSync, type SymlinkType } from './primitives.js';

declare const symlinkCapabilityBrand: unique symbol;

/**
 * Proof that this process can create filesystem symlinks.
 *
 * The only way to obtain one is {@link symlinkCapability}, and it exists at
 * all only when a real probe already succeeded — so a function that requires
 * this as a parameter cannot be reached by code that skipped the check. That
 * is the point of branding it rather than passing a `boolean`: forgetting the
 * check becomes a type error instead of a runtime `EPERM` on a machine you
 * don't control.
 */
export type SymlinkCapability = { readonly [symlinkCapabilityBrand]: true };

let cachedCapability: SymlinkCapability | null | undefined;

/**
 * Whether this PROCESS can create symlinks — probed once and memoized.
 *
 * On Windows, `symlink()` needs either Developer Mode or
 * `SeCreateSymbolicLinkPrivilege`. That privilege lives on the process's
 * security token, not on any one directory: it cannot change between calls
 * within a single run, so probing it once and reusing the result is a
 * memoization, not a shortcut that risks a stale answer. (A filesystem that
 * itself has no symlinks — some network shares, some FAT variants — answers
 * `ENOTSUP` and is read as the same "no"; every fixture in this repo creates
 * its roots under {@link normalizedTmpdir}, so it never arises here.)
 *
 * Because the answer is memoized for the whole process, what reads as "no"
 * matters more than usual: a `null` here silently `skip()`s every symlink test
 * for the rest of the run. So ONLY {@link isSymlinkUnsupportedError} is a
 * no. A tmpdir that is unwritable or missing, or a bug, is not an answer about
 * symlinks at all and stays loud rather than becoming a process-wide skip for
 * a reason nothing reported.
 *
 * Fixtures that depend on symlinks must ask rather than assume — and, having
 * asked, must SAY they skipped. A symlink case that silently no-ops reads as
 * a passing test for a property nobody exercised.
 *
 * @returns A {@link SymlinkCapability} token when this process can create
 *   symlinks, else `null`. Route the `null` case through vitest's `skip()`
 *   rather than a plain `return`, so the skip is visible in the report.
 */
export function symlinkCapability(): SymlinkCapability | null {
  if (cachedCapability === undefined) {
    const probe = safePath.join(normalizedTmpdir(), `.vat-symlink-probe-${randomBytes(4).toString('hex')}`);
    try {
      outsideFs.symlinkSync('vatState', '.', probe, 'dir');
      cachedCapability = {} as SymlinkCapability;
    } catch (error) {
      if (!isSymlinkUnsupportedError(error)) throw error;
      cachedCapability = null;
    }
    if (cachedCapability !== null) {
      // Best-effort: the capability answer comes from creation succeeding, not
      // from cleanup — a probe left behind by a failed rmSync (e.g. a transient
      // lock on the freshly-created reparse point) must not flip a real "yes"
      // into a memoized, process-wide "no". Only the filesystem refusing the
      // delete is that case; a bug is not, and stays loud.
      try {
        outsideFs.rmSync('vatState', probe, { force: true });
      } catch (error) {
        if (fsFaultOf(error) === undefined) throw error;
      }
    }
  }
  return cachedCapability;
}

/**
 * Create a symlink — the one sanctioned call site for `fs.symlinkSync` in
 * test code. Requires a {@link SymlinkCapability}, which only
 * {@link symlinkCapability} can mint, so a test cannot reach the real
 * syscall without first proving (or explicitly bypassing via `skip()`) that
 * this host supports it.
 *
 * @param _cap - Proof from {@link symlinkCapability} that this host can create symlinks
 * @param target - The existing path the new link should point at
 * @param path - Where to create the link
 * @param type - Windows link type (`'file'` \| `'dir'` \| `'junction'`), required: Node on Windows would otherwise `stat` the target to choose one, an extra probe that guesses `'file'` for a dangling link; ignored on POSIX
 */
export function createSymlink(
  _cap: SymlinkCapability,
  target: string,
  path: string,
  type: SymlinkType,
): void {
  symlinkSync(target, path, type);
}

/**
 * The async counterpart of {@link createSymlink}, for fixtures already using
 * `node:fs/promises`. Same capability requirement, same reasoning.
 *
 * @param _cap - Proof from {@link symlinkCapability} that this host can create symlinks
 * @param target - The existing path the new link should point at
 * @param path - Where to create the link
 * @param type - Windows link type (`'file'` \| `'dir'` \| `'junction'`), required: Node on Windows would otherwise `stat` the target to choose one, an extra probe that guesses `'file'` for a dangling link; ignored on POSIX
 */
export async function createSymlinkAsync(
  _cap: SymlinkCapability,
  target: string,
  path: string,
  type: SymlinkType,
): Promise<void> {
  await symlink(target, path, type);
}
