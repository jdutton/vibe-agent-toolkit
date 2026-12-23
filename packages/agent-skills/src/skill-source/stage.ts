import { everywhere, isFsFaultError, isNotARegularFileError, recordSuppressedFault, safePath, shownName, toForwardSlash, VatError, withFsFault, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import { applyTreePlanOrLeftover, copyTree, followedRealpath, followedStatSync, mkdirSyncReal, outside, pathPresent, planTreeChanges, renameFileAtomic } from '@vibe-agent-toolkit/utils/io';

import { hashDirectory } from './content-hash.js';
import { SkillStagingNotOwnedError } from './source-errors.js';
import type { ResolvedSkillSource, ResolveSkillSourceContext } from './types.js';

/** The `VatError` code of a skill source staging refuses on purpose: one holding a symlink, or a named pipe, socket or device (§7). */
export const SKILL_SOURCE_UNREADABLE_CODE = 'SKILL_SOURCE_UNREADABLE';

/**
 * A skill source staging refuses on purpose — an entry that is a symlink, which staging never
 * traverses, or no file at all (a named pipe, socket or device). Reason `preflight`: the operator
 * replaces the entry. A source the OS will not read is a classified `source` fault
 * (`FsFaultError`), not this.
 */
export class SkillSourceUnreadableError extends VatError {
  readonly reason = 'preflight' as const;
  constructor(message: string, options?: ErrorOptions) {
    super(SKILL_SOURCE_UNREADABLE_CODE, message, options);
  }
}

/** Test seam: lets unit tests simulate a foreign-owned dir without a second OS user. */
export interface StageOptions {
  /** Override the "current uid" used for the ownership check (test-only). */
  uidOverride?: number;
}

/** A staged copy: its directory, and what replacing an earlier one left behind. */
type StagedCopy = Pick<ResolvedSkillSource, 'stagedDir' | 'leftovers'>;

/**
 * How often a copy tries to take its name while other runs take it too. Each of them can win twice
 * (its removal, then its move) before it is done.
 */
const NAME_TRIES = 8;

/**
 * Copy the tree `source` into `into`, a directory VAT made. A link in it is refused, never followed,
 * as is anything that is neither a file nor a directory. A write the OS refuses (a full disk) is the
 * environment's fault; a source entry it will not read is the source's.
 *
 * @throws SkillSourceUnreadableError naming the entry refused
 */
export async function copySkillSource(source: string, into: string): Promise<void> {
  try {
    await withFsFault({ side: 'environment', action: `stage ${source}`, path: into }, () => copyTree(source, into, '', { links: 'refuse', side: 'source', onto: 'fresh' }));
  } catch (error: unknown) {
    // One errno for a link and for a special file: the copy judges both as "not a file". It is asked
    // of the fault's own field: for a link, no error of the OS is behind the fault.
    if (!isFsFaultError(error) || error.side !== 'source' || !isNotARegularFileError({ code: error.errno })) throw error;
    throw new SkillSourceUnreadableError(
      `Refusing to stage symlink or special file ${shownName(error.path ?? source)}: staging never traverses symlinked components (§7), `
        + 'and copies regular files only. Replace a link with the file or directory it points at; remove a named pipe, socket or device.',
      { cause: error },
    );
  }
}

/**
 * Copy `srcDir` into `<ctx.stagingRoot>/<key>`, replacing whatever is there, for a source whose key
 * is known before it is read. See {@link stage}.
 *
 * @param srcDir Absolute path to the resolved source directory.
 * @param ctx Resolution context (supplies stagingRoot).
 * @param key Content-addressed key (already sanitized: a hash or hex).
 */
export async function stageDirInto(srcDir: string, ctx: ResolveSkillSourceContext, key: string, opts: StageOptions = {}): Promise<StagedCopy> {
  return await stage(srcDir, ctx, () => Promise.resolve(key), opts);
}

/**
 * Copy `srcDir` into `<ctx.stagingRoot>/<prefix>-<hash>`, where the hash is the COPY's: a source
 * saved while it is staged can change what is staged, never make the identity describe other bytes.
 *
 * @returns The staged copy, and its content hash
 */
export async function stageByContent(srcDir: string, ctx: ResolveSkillSourceContext, prefix: string): Promise<StagedCopy & { readonly hash: string }> {
  let hash = '';
  const staged = await stage(srcDir, ctx, async (copy) => {
    hash = await hashDirectory(copy);
    return `${prefix}-${hash}`;
  });
  return { ...staged, hash };
}

/**
 * Copy `srcDir` into a fresh directory of the staging root, then move the copy to the name `nameOf`
 * gives it.
 *
 * - The staging root is 0700, and it and an earlier staged copy must be the current user's (§7).
 * - `srcDir` itself may be a link (an npm package in a workspace is one): what it points at is
 *   staged. A link inside it is refused.
 * - An earlier copy at the name is replaced, never reused: whoever staged it may have changed it
 *   since (the harness takes the eval suite out).
 * - Two runs staging one source at once each move a whole tree there, and the last one stays. They do
 *   not take turns using it, so callers that share a staging root must (the harness holds its lock).
 *   On Windows a copy another process has open cannot be replaced: that is a fault, and it stays.
 * - A failure leaves the staging root as it was, short of an earlier copy already removed. A killed
 *   process leaves its `.new-` copy, which no run reads and none removes: it may be another run's.
 */
async function stage(srcDir: string, ctx: ResolveSkillSourceContext, nameOf: (copy: string) => Promise<string>, opts: StageOptions = {}): Promise<StagedCopy> {
  const currentUid = opts.uidOverride ?? (process.getuid?.() ?? -1);
  const source = toForwardSlash(await withFsFault({ side: 'source', origin: 'content', action: `read the skill source at ${srcDir}`, path: srcDir }, () => followedRealpath(srcDir, srcDir)));
  const copy = toForwardSlash(await withFsFault({ side: 'environment', action: `create the staging root for ${srcDir}`, path: ctx.stagingRoot }, async () => {
    await ensureOwned0700Dir(ctx.stagingRoot, currentUid);
    return await outside.mkdtemp('vatState', safePath.join(ctx.stagingRoot, '.new-'));
  }));
  const leftovers: unknown[] = [];
  try {
    await copySkillSource(source, copy);
    const stagedDir = toForwardSlash(safePath.join(ctx.stagingRoot, await nameOf(copy)));
    withFsFaultSync({ side: 'environment', action: `examine the staged copy ${stagedDir}`, path: stagedDir }, () => assertOwnedIfExists(stagedDir, ctx.stagingRoot, currentUid));
    await moveToName(copy, stagedDir, leftovers, NAME_TRIES);
    return { stagedDir, leftovers };
  } catch (error: unknown) {
    await removeStaged(copy, leftovers).catch((error_: unknown) => leftovers.push(error_));
    for (const leftover of leftovers) recordSuppressedFault(error, leftover);
    throw error;
  }
}

/** Move `copy` to `name`, removing what is there first; again, up to `tries` times in all, when another run takes the name in between. */
async function moveToName(copy: string, name: string, leftovers: unknown[], tries: number): Promise<void> {
  try {
    await removeStaged(name, leftovers);
    await withFsFault({ side: 'environment', action: `put the staged copy in place at ${name}`, path: name }, () => renameFileAtomic(copy, name));
  } catch (error: unknown) {
    if (tries <= 1 || !anotherRunCameFirst(error, copy, name)) throw error;
    await moveToName(copy, name, leftovers, tries - 1);
  }
}

/**
 * Whether {@link moveToName} failed on another run's work: the name was filled or emptied under it.
 * Windows refuses a move onto a directory as it refuses any other, so there the directory says it.
 */
function anotherRunCameFirst(error: unknown, copy: string, name: string): boolean {
  if (!isFsFaultError(error)) return false;
  if (error.faultClass === 'occupied' || error.faultClass === 'absent') return true;
  return error.movedFrom === copy && pathPresent(name, 'entry', everywhere('environment'), 'probe');
}

/** Remove `entry` of the staging root, if it is there. What the OS moved aside and would not delete is pushed onto `leftovers`. */
async function removeStaged(entry: string, leftovers: unknown[]): Promise<void> {
  const { leftover } = await applyTreePlanOrLeftover(await planTreeChanges([{ op: 'remove', dest: entry, ownership: { kind: 'vat-state' }, label: 'staged copy' }]));
  if (leftover !== undefined) leftovers.push(leftover);
}

/** Create `dir` (and parents) 0700 if absent; if present, require current-uid ownership. */
async function ensureOwned0700Dir(dir: string, currentUid: number): Promise<void> {
  mkdirSyncReal(dir, { recursive: true, mode: 0o700 });
  assertOwnedIfExists(dir, dir, currentUid);
  // Re-enforce 0700 in case the dir already existed with looser permissions: it is ours, as just asserted.
  await outside.chmod('vatState', dir, 0o700);
}

/**
 * @param dir - The directory to check
 * @param within - VAT's staging root (or `dir` itself, when it IS that root): every link beneath
 *   it is read by its text before the kernel follows it
 */
function assertOwnedIfExists(dir: string, within: string, currentUid: number): void {
  // Only resolving to nothing is safe to ignore. A refused probe (EACCES on an
  // unreadable path) or a refused link chain throws — never "absent/safe".
  const st = followedStatSync(dir, within);
  if (st === undefined) return;
  if (currentUid >= 0 && st.uid !== currentUid) throw new SkillStagingNotOwnedError(dir, st.uid, currentUid);
}
