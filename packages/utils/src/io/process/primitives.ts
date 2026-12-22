/**
 * The process primitives: every child process the io module starts, every PATH search it makes and
 * every signal it sends goes through here, and each start and search is counted.
 *
 * - a spawn counts `io.process.spawns` and the place of the child's cwd (the current directory when
 *   none is given); a git spawn counts `io.place.git` by construction instead. The child's own I/O
 *   is counted once, as its spawn (design 1.5).
 * - {@link whichSync} counts `io.resolve.calls` and the place of the executable it found.
 * - {@link kill} counts nothing: it is process control, not I/O.
 *
 * Each node function is looked up at call time on the module's default object, so a patch of that
 * object (a spy, a fault double) sees every call. The count is made before the node function, so a
 * spawn counts whether it starts or fails.
 */

import nodeChildProcess, {
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from 'node:child_process';
import { fileURLToPath } from 'node:url';

import which from 'which';

import { CHILD_RUNNING, ioTimer, type TimedPlace } from '../place/io-timing.js';
import { performAtGit, performLookup, performSync } from '../place/primitives.js';

/**
 * Where a spawn is counted: `git` by construction (the long-lived object reader; its cwd is never
 * classified, and its caller times each request instead of its lifetime), or `classify`, the place
 * of the child's cwd.
 */
export type SpawnPlace = 'git' | 'classify';

/** The counter of a started child. */
const SPAWNS = 'io.process.spawns';

/** The path a spawn is classified by: its cwd, or the current directory (resolved by the classifier). */
function cwdOf(cwd: string | URL | undefined): string {
  if (cwd === undefined) return '.';
  return typeof cwd === 'string' ? cwd : fileURLToPath(cwd);
}

/**
 * Time `child` from here to its exit, as waiting. One that did not start (no pid) never runs. No
 * `error` listener: with one, a failed start nobody listens for would no longer throw.
 */
function timedRunning(child: ChildProcess, place: TimedPlace): ChildProcess {
  if (ioTimer.on && child.pid !== undefined) child.once('exit', ioTimer.wait(CHILD_RUNNING, place));
  return child;
}

/**
 * `child_process.spawn` counted at `place`. Starting the child is timed as blocking; its running
 * time as waiting, except at place git.
 *
 * @param place - Where the spawn is counted; required, there is no default
 * @param command - The executable, or the whole shell line when `args` is `null`
 * @param args - Its arguments, or `null` for a shell line (Node's two-argument form)
 * @param options - Passed through
 * @returns The child
 */
export function spawnAt(place: SpawnPlace, command: string, args: readonly string[] | null, options: SpawnOptions): ChildProcess {
  const start = (): ChildProcess => (args === null ? nodeChildProcess.spawn(command, options) : nodeChildProcess.spawn(command, args, options));
  if (place === 'git') return performAtGit(SPAWNS, start);
  return performSync('spawn', SPAWNS, cwdOf(options.cwd), null, (at) => timedRunning(start(), at));
}

/**
 * `child_process.spawn`, counted at the place of the child's cwd.
 *
 * @param command - The executable
 * @param args - Its arguments
 * @param options - Passed through
 * @returns The child
 */
export function spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawnAt('classify', command, args, options);
}

/**
 * `child_process.spawnSync`, counted at the place of the child's cwd.
 *
 * @param command - The executable
 * @param args - Its arguments
 * @param options - Passed through
 * @returns Node's result: strings when `options.encoding` names a text encoding, else Buffers
 */
export function spawnSync(command: string, args: readonly string[], options: SpawnSyncOptions): SpawnSyncReturns<string | Buffer> {
  return performSync('spawnSync', SPAWNS, cwdOf(options.cwd), null, () => nodeChildProcess.spawnSync(command, args, options));
}

/**
 * `which.sync`: the executable `command` names on PATH, counted as one `io.resolve.calls` at the
 * place of what it found. A PATH search reaches the operator's PATH, so it states the
 * `operatorPath` purpose: an executable on the host is not an unintended read.
 *
 * @param command - A bare command name
 * @returns The executable's absolute path
 * @throws The `which` error (`ENOENT`) when no executable is found; that search counts at host
 *   (unclassified when no root is open, as every operation is)
 */
export function whichSync(command: string): string {
  return performLookup('whichSync', 'io.resolve.calls', 'operatorPath', () => which.sync(command));
}

/**
 * `process.kill`: send `signal` to `pid` (a negative pid names a process group). Counts nothing.
 *
 * @param pid - The process, or a negated group id
 * @param signal - The signal
 * @returns Node's answer
 * @throws Node's error (`ESRCH` for a process already gone)
 */
export function kill(pid: number, signal: NodeJS.Signals | number): true {
  return process.kill(pid, signal);
}
