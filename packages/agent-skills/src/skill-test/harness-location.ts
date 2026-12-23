import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';

import { classifyFsFault, compareCodeUnits, everywhere, isPathAbsentError, relativeEscapesRoot, safePath, VatError, withFsFaultSync, type FsSide } from '@vibe-agent-toolkit/utils';
import { chmod, lstatSync, pathPresent, mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';

/** Harness-location failure — maps to exit code 2. */
export class HarnessLocationError extends VatError {
  readonly reason = 'preflight' as const;
  constructor(message: string) {
    super('HARNESS_LOCATION', message);
  }
}

/** Sanitize a skill name to a path-safe token (no separators, no traversal). */
function sanitize(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Deterministic harness key for a subject set: sorted, sanitized names plus a
 * short content hash of the joined raw names (so distinct sets that sanitize
 * to the same tokens still differ).
 */
export function deriveHarnessKey(skillNames: string[]): string {
  if (skillNames.length === 0) {
    throw new HarnessLocationError('Cannot derive a harness key from an empty skill set.');
  }
  const sorted = [...skillNames].sort(compareCodeUnits);
  const tokens = sorted.map(sanitize).join('+');
  const hash = createHash('sha256').update(sorted.join('\0')).digest('hex').slice(0, 8);
  return `${tokens}-${hash}`;
}

/** Resolve the deterministic harness root under the OS tmp dir. */
export function resolveHarnessRoot(skillNames: string[], tmpRoot?: string): string {
  const base = tmpRoot ?? normalizedTmpdir();
  return safePath.join(base, 'vat-skill-test', deriveHarnessKey(skillNames));
}

/**
 * Refuse a --workdir whose ancestry contains CLAUDE.md or .claude/ — cwd
 * discovery would re-pollute the run (spec §7). Defense in depth with
 * --setting-sources "".
 *
 * `stopAt` (optional) bounds the ancestry walk: when the walk reaches that
 * directory it stops *before* inspecting it (exclusive boundary), mirroring
 * `assertSafeHarnessRoot`'s `trustedRoot`. Default (undefined) walks to the
 * filesystem root, preserving the strictest production behavior. Tests use it
 * to scope the walk to a sandbox — necessary on Windows, where the OS tmp dir
 * lives inside the user's home and would otherwise surface an ambient
 * ~/.claude during the walk.
 */
export function assertSafeWorkdir(dir: string, stopAt?: string): void {
  const boundary = stopAt === undefined ? undefined : safePath.resolve(stopAt);
  let current = safePath.resolve(dir);
  let previous = '';
  while (current !== previous && current !== boundary) {
    // Each ancestor is the operator's own (their --workdir's): the entry beneath it is read by its
    // text before the kernel follows it, and a refused probe stops the run — never "no project here".
    if (pathPresent(safePath.join(current, 'CLAUDE.md'), { follow: current }, everywhere('environment'), 'probe')) {
      throw new HarnessLocationError(`--workdir is inside a project: CLAUDE.md found at ${current}. Use an OS-tmp location.`);
    }
    if (pathPresent(safePath.join(current, '.claude'), { follow: current }, everywhere('environment'), 'probe')) {
      throw new HarnessLocationError(`--workdir is inside a project: .claude/ found at ${current}. Use an OS-tmp location.`);
    }
    previous = current;
    current = safePath.join(current, '..');
  }
}

/**
 * What stands at `path` itself, from one look, or `undefined` when nothing does. The entry, never
 * what a link resolves to: a dangling link is a link, not an absence.
 *
 * @throws {FsFaultError} On `side`, when the OS will not say - never read as an absence
 */
export function entryStats(path: string, side: FsSide): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    throw classifyFsFault(error, { side, origin: 'content', action: 'examine the path', path });
  }
}

/**
 * Prepare the harness root directory so that `assertSafeHarnessRoot` will
 * pass on the next call. If the path does not exist, this is a no-op (the
 * caller creates it at 0700 via mkdirSyncReal). If it exists:
 *
 * - Symlink → throw HarnessLocationError (security gate; never relax).
 * - A root VAT derived (`'vat'`) whose mode != 0700 → chmod to 0700. Removing
 *   group/other access from a directory VAT made is strictly safer.
 * - A root the OPERATOR supplied (`--out`, `'operator'`) is never re-moded. A
 *   chmod to 0700 can ADD access — 0555 → 0700 grants owner write, which let a
 *   run write into a directory its owner had made read-only — and it is not
 *   VAT's directory to change. `assertSafeHarnessRoot` refuses one that is not
 *   0700, naming the fix.
 *
 * Mode checks/changes are only performed on non-win32 (matching
 * assertSafeHarnessRoot's platform guard).
 */
export async function prepareHarnessRoot(dir: string, owner: 'vat' | 'operator'): Promise<void> {
  // The ENTRY, not what it resolves to: a dangling link is still a link, refused below — never
  // treated as absent and then created through.
  const ls = entryStats(dir, 'destination');
  if (ls === undefined) return;

  if (ls.isSymbolicLink()) {
    throw new HarnessLocationError(`Refusing to use a symlinked harness root: ${dir}.`);
  }
  if (!ls.isDirectory()) {
    throw new HarnessLocationError(
      `Harness root ${dir} exists and is not a directory. VAT never removes what it did not create: `
        + 'move it aside, or pass an --out that names a directory (or does not exist yet).',
    );
  }

  if (owner === 'vat' && process.platform !== 'win32') {
    const mode = ls.mode & 0o777;
    if (mode !== 0o700) {
      await chmod(dir, 0o700);
    }
  }
}

/**
 * Create the harness root (and any missing parent) at 0700. A refusal is the
 * run not finishing — a `destination` fault, `RUN_INCOMPLETE` — never a defect
 * in VAT.
 */
export function createHarnessRoot(dir: string): void {
  withFsFaultSync({ side: 'destination', action: `create the harness root ${dir}` }, () => mkdirSyncReal(dir, { recursive: true, mode: 0o700 }));
}

/** True when `child` is a strict descendant of `root` (neither equal nor escaping). */
function isStrictlyUnder(root: string, child: string): boolean {
  if (child === root) return false;
  const rel = safePath.relative(root, child);
  return rel !== '' && !relativeEscapesRoot(rel);
}

/**
 * The harness path components to validate beside the leaf, nearest first: every
 * ancestor strictly between it and `trustedRoot` (exclusive). When the leaf is
 * not a descendant of `trustedRoot` (e.g. an explicit --out elsewhere), there are
 * none — we cannot bound the walk without a trusted boundary, so we
 * fall back to leaf-only validation.
 */
function harnessAncestry(leaf: string, trustedRoot: string): string[] {
  if (!isStrictlyUnder(trustedRoot, leaf)) return [];
  const components: string[] = [];
  let current = safePath.join(leaf, '..');
  while (current !== trustedRoot) {
    components.push(current);
    const parent = safePath.join(current, '..');
    if (parent === current) break; // reached the filesystem root defensively
    current = parent;
  }
  return components;
}

/**
 * Reject a single harness path component that is a symlink or not owned by the
 * current user. A non-existent component is skipped (an absent ancestor cannot
 * be a live attacker-controlled symlink). On Windows the ownership check is
 * skipped (no real uids); the symlink refusal still applies. Returns what it looked at.
 */
function assertComponentSafe(component: string, currentUid: number): Stats | undefined {
  // The entry itself (lstat): a dangling link is a link, refused below — never skipped as absent.
  const ls = entryStats(component, 'destination');
  if (ls === undefined) return undefined;
  if (ls.isSymbolicLink()) {
    throw new HarnessLocationError(`Refusing to use a symlinked harness path component: ${component}.`);
  }
  if (process.platform !== 'win32' && typeof ls.uid === 'number' && ls.uid !== currentUid) {
    throw new HarnessLocationError(
      `Harness path component ${component} is not owned by the current user (uid ${ls.uid} != ${currentUid}).`,
    );
  }
  return ls;
}

/**
 * FS-bound hardening for the shared-tmp harness root (spec §7). Validates EVERY
 * path component from the leaf up to (but excluding) `trustedRoot`: no component
 * may be a symlink, and on POSIX each must be owned by the current uid. This
 * closes the shared-/tmp TOCTOU where the recursively-created intermediate parent
 * (`<tmp>/vat-skill-test`) — not just the leaf — could be pre-created as a symlink
 * or under another user's ownership. The leaf must additionally be 0700.
 *
 * `trustedRoot` (default: the OS tmp dir) is the boundary: it is system-owned
 * (sticky-bit /tmp) so ownership/mode checks are not applied to it. When the leaf
 * is not a descendant of `trustedRoot` (an explicit --out elsewhere), validation
 * degrades to the leaf alone.
 *
 * Integration-tested (requires real lstat/stat). On Windows, uid checks are
 * skipped (process.getuid is undefined) but the symlink refusal still applies.
 */
export function assertSafeHarnessRoot(
  dir: string,
  currentUid: number,
  trustedRoot: string = normalizedTmpdir(),
): void {
  const resolved = safePath.resolve(dir);
  // eslint-disable-next-line local/no-unsafe-root-join -- single-arg normalization of the trusted boundary itself (no caller-controlled segment is joined here); it is only used as an equality boundary for the ancestry walk.
  const root = safePath.resolve(trustedRoot);

  const leaf = assertComponentSafe(resolved, currentUid);
  for (const ancestor of harnessAncestry(resolved, root)) {
    assertComponentSafe(ancestor, currentUid);
  }

  // Leaf-only 0700 check (intermediates are created 0700 by recursive mkdir and
  // need only the symlink/ownership guarantees above). Skipped on win32.
  // Not yet created — the caller creates it 0700. The leaf was proven a non-link above, so its
  // `lstat` is its `stat`.
  if (leaf === undefined) return;
  const mode = leaf.mode & 0o777;
  if (mode !== 0o700 && process.platform !== 'win32') {
    throw new HarnessLocationError(
      `Harness root ${resolved} must be 0700 (found ${mode.toString(8)}). VAT does not change the mode of a `
      + `directory it did not create: run \`chmod 700 ${resolved}\`, or pass an --out that does not exist yet `
      + '(VAT creates it 0700).',
    );
  }
}
