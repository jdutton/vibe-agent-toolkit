import { isProcessGoneError } from '../../errors/errno-table.js';
import { safePath } from '../../path-core.js';
import { readEnv } from '../env.js';

import { kill, spawnSync } from './primitives.js';

/**
 * The absolute path of Windows' `taskkill.exe`: `%SystemRoot%\System32\taskkill.exe`.
 *
 * A bare `taskkill` resolves through PATH, so any directory ahead of System32 there could supply a
 * stand-in. SystemRoot is set by Windows for every process; when it is missing or empty this
 * refuses, naming the variable, rather than fall back to the PATH lookup it exists to avoid.
 * It reads SystemRoot through `readEnv`, which finds the name in any casing on Windows, and only
 * computes the path, so it answers on any host.
 *
 * @returns `<SystemRoot>/System32/taskkill.exe`, forward slashes
 * @throws Error naming SystemRoot when it is missing or empty
 */
export function windowsTaskkillPath(): string {
  const systemRoot = readEnv('SystemRoot');
  if (systemRoot === undefined || systemRoot === '') {
    throw new Error(
      'Cannot locate taskkill.exe: the SystemRoot environment variable is not set. Refusing to look taskkill up through PATH.',
    );
  }
  return safePath.join(systemRoot, 'System32', 'taskkill.exe');
}

/** A spawned child, as {@link stopChild} and {@link killProcessTree} need it. */
export interface KillableChild {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
}

/**
 * Signal a child, unless it never started. Shipping code stops a child through this or {@link killProcessTree}:
 * `eslint.config.js` refuses a direct `child.kill(...)` in a package's `src`. It does not see one made
 * through an alias, through `kill.call`, or by `child[Symbol.dispose]()` (a `using` declaration's too).
 *
 * A child that could not start has no pid. Until its `error` event arrives, Node's `kill` sends the
 * signal to pid 0 for it, which on POSIX is this process's whole group: this process, and whatever
 * else shares the group.
 *
 * @param child - The child
 * @param signal - What to send
 * @returns Whether a signal was sent
 */
export function stopChild(child: KillableChild, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  return child.pid !== undefined && child.kill(signal);
}

/** How {@link killProcessTree} reaches the child's descendants, and whether it also goes through the child. */
export interface KillProcessTreeOptions {
  /**
   * POSIX: the child was spawned `detached`, so it leads a process group and the kill takes the
   * whole GROUP (the negated pid) — its grandchildren included. False: the child's pid alone (a
   * child that is not a leader has no group of its own to kill). Ignored on Windows, where
   * `taskkill /T` walks the tree from the child.
   */
  readonly groupLeader: boolean;
  /**
   * Also SIGKILL through {@link stopChild}, the call whose refusal Node reports as the child's `error`
   * event — for a caller that watches that event to retry or report a kill that did not land.
   */
  readonly throughChild: boolean;
}

/**
 * SIGKILL a child and every process it started — the ONE way VAT kills a process tree.
 *
 * - **POSIX**: the child's process group when it leads one (`groupLeader`), else its pid.
 * - **Windows**: `taskkill /T /F` (by its {@link windowsTaskkillPath}), which terminates the child and its whole tree. Windows has no
 *   process groups, and `child.kill` there is `TerminateProcess` of the child alone.
 * - A child with no pid (never spawned) has nothing to kill. A kill whose target is already gone
 *   ({@link isProcessGoneError}) is absorbed; anything else the kill throws stays loud — a reaper
 *   that says nothing about a tree it did not reap leaves processes running unseen.
 * - **`throughChild` goes FIRST.** On Windows only the child's own kill records the signal: libuv's
 *   `uv_process_kill` sets the handle's `exit_signal` when ITS `TerminateProcess` lands, so `exit`
 *   reports `(null, 'SIGKILL')`. A `taskkill` first leaves `child.kill` nothing to kill (ESRCH, no
 *   signal recorded) and `exit` reads `(1, null)` — the supervisor's kill reported as the child
 *   exiting 1 on its own. The `taskkill /T` sweep after it is best-effort: `TerminateProcess` is
 *   asynchronous and Node still holds the child's handle (so its pid is not recycled), but whether
 *   taskkill can still walk the tree from a root already terminating is not established — a
 *   grandchild may run on, as it does on POSIX for a child that does not lead a group.
 *
 * @param child - The spawned child
 * @param options - See {@link KillProcessTreeOptions}
 */
export function killProcessTree(child: KillableChild, options: KillProcessTreeOptions): void {
  if (options.throughChild) stopChild(child, 'SIGKILL');
  const { pid } = child;
  if (pid !== undefined) {
    if (process.platform === 'win32') {
      spawnSync(windowsTaskkillPath(), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      killAbsorbingGone(options.groupLeader ? -pid : pid);
    }
  }
}

/** SIGKILL `target` (a pid, or a negated group id); a target already gone has nothing left to kill. */
function killAbsorbingGone(target: number): void {
  try {
    kill(target, 'SIGKILL');
  } catch (error) {
    if (!isProcessGoneError(error)) throw error;
  }
}
