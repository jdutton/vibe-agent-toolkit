/**
 * One install or uninstall of plugins at a time over one Claude folder.
 *
 * Each reads Claude Code's registry files, stages its trees, and refuses to write a registry file that
 * changed meanwhile. `npm install -g a b` runs both packages' hooks at once, so without the lock the
 * slower one finds the file changed and its plugin is not installed. Claude Code takes no such lock:
 * the check stays for what it writes.
 *
 * The lock is a file in the temp directory and not in the Claude folder, which a refused install leaves
 * as it was; VAT has no other directory of the user's but its caches, which `vat cache clear` deletes. It
 * is named by the user and the folder's real path, stays when let go, and is empty. So these do not wait
 * for each other, and only the check is between them: runs with different temp directories (`TMPDIR`; `TEMP`
 * or `TMP` on Windows), and runs of different users on one Claude folder. In a temp directory that users
 * share, another user can hold or take the file, and installs are then refused.
 */

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { FsFaultError, type FsFaultClass, type FsSide, safePath, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import { canonicalPath, operatorUserName, tempDirectoryName } from '@vibe-agent-toolkit/utils/io';
import { installSqliteWarningFilter } from '@vibe-agent-toolkit/utils/process';
import type * as SqliteLocks from '@vibe-agent-toolkit/utils/sqlite';

/** How long to wait for another run: npm's own hooks each take seconds, and npm is waiting on this one. */
const WAIT_LIMIT_MS = 30_000;

/** How often to ask again. Asking blocks nothing, so another run in this process can finish. */
const ASK_AGAIN_MS = 50;

/** How {@link withPluginStateLock} waits. */
export interface PluginStateLockWait {
  /** Called once, with the lock file, when another run holds it. */
  readonly onWait?: (lockPath: string) => void;
  /** How long to wait before giving up. */
  readonly limitMs?: number;
}

/**
 * @param claudeDir - A Claude folder
 * @returns The lock file of this user's installs into it, one for every way to write its path
 * @throws FsFaultError on the destination when the OS will not say where the folder is
 */
export function pluginStateLockPath(claudeDir: string): string {
  const folder = withFsFaultSync({ side: 'destination', action: 'find the Claude folder', path: claudeDir }, () => canonicalPath(claudeDir, claudeDir));
  const digest = createHash('sha256').update(`${operatorUserName() ?? ''}\0${folder}`).digest('hex').slice(0, 16);
  return safePath.join(tempDirectoryName(), `vat-plugin-install-${digest}.lock`);
}

/** The lock's opener. Loaded here because loading it prints Node's SQLite warning, over a run that may need no lock. */
async function loadLock(): Promise<typeof SqliteLocks> {
  const restoreWarnings = installSqliteWarningFilter();
  try {
    return await import('@vibe-agent-toolkit/utils/sqlite');
  } finally {
    restoreWarnings();
  }
}

/**
 * SQLite's primary result code for a lock file it could not use, as the class whose remedy is right:
 * `SQLITE_READONLY` (8) and `SQLITE_CANTOPEN` (14) are a place this user may not write, `SQLITE_NOTADB`
 * (26) is another program's file, and any other is the machine's.
 */
export function lockFaultClass(primaryResultCode: number): keyof typeof LOCK_ERRNO {
  if (primaryResultCode === 8 || primaryResultCode === 14) return 'refused';
  return primaryResultCode === 26 ? 'wrong-type' : 'device';
}

/** The errno each class is reported with, SQLite giving none. */
const LOCK_ERRNO = { refused: 'EACCES', 'wrong-type': 'EFTYPE', device: 'EIO' } as const satisfies Partial<Record<FsFaultClass, string>>;

function lockFault(side: FsSide, faultClass: FsFaultClass, errno: string, path: string, action: string, cause: unknown): FsFaultError {
  return new FsFaultError({ side, faultClass, errno, path, origin: 'argument', action, cause });
}

/**
 * Run `work`, which reads and writes the plugins of `claudeDir`, while no other VAT run does. A run
 * that was killed holds nothing.
 *
 * @param claudeDir - The Claude folder
 * @param work - What to run: everything from the first read of a registry file to the last write
 * @param wait - How to wait for another run
 * @returns What `work` returns
 * @throws FsFaultError `busy` on the destination when another run keeps the lock past the limit, or on
 *   the environment when the lock file cannot be used; `work` then has not run. And what `work` throws
 */
export async function withPluginStateLock<T>(claudeDir: string, work: () => Promise<T>, wait: PluginStateLockWait = {}): Promise<T> {
  const { holdSqliteLock, isSqliteContended, sqlitePrimaryResultCode } = await loadLock();
  const { onWait, limitMs = WAIT_LIMIT_MS } = wait;
  const path = pluginStateLockPath(claudeDir);

  /** The lock, or `undefined` when another run holds it. */
  const tryHold = (): ReturnType<typeof holdSqliteLock> | undefined => {
    try {
      return holdSqliteLock('vatState', path, 'alone', 0);
    } catch (error) {
      if (isSqliteContended(error)) return undefined;
      const code = sqlitePrimaryResultCode(error);
      if (code === undefined) throw error;
      const said = (error as Error).message;
      const faultClass = lockFaultClass(code);
      throw lockFault('environment', faultClass, LOCK_ERRNO[faultClass], path, `lock ${claudeDir} for this run, so nothing was installed or removed: ${said}`, error);
    }
  };

  const deadline = performance.now() + limitMs;
  const holdInTime = async (): Promise<ReturnType<typeof holdSqliteLock>> => {
    const lock = tryHold();
    if (lock !== undefined) return lock;
    if (performance.now() >= deadline) {
      throw lockFault('destination', 'busy', 'EBUSY', path, `change the plugins in ${claudeDir}: another VAT install or uninstall was still at work there after ${String(limitMs / 1000)} s, so nothing was installed or removed`, undefined);
    }
    await delay(ASK_AGAIN_MS);
    return holdInTime();
  };

  let lock = tryHold();
  if (lock === undefined) {
    onWait?.(path);
    lock = await holdInTime();
  }
  try {
    return await work();
  } finally {
    lock.close();
  }
}
