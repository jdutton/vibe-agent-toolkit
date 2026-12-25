/**
 * The process primitives: every child process and thread the io module starts, every PATH search it
 * makes and every signal it sends goes through here, and each start and search is counted. So is each
 * {@link writeOutput} call; what a command writes to standard output any other way is not.
 *
 * - a spawn counts `io.process.spawns` and the place of the child's cwd (the current directory when
 *   none is given); a git spawn counts `io.place.git` by construction instead. The child's own I/O
 *   is counted once, as its spawn (design 1.5).
 * - {@link whichSync} counts `io.resolve.calls` and the place of the executable it found.
 * - {@link openChildOutput} counts its two opens and every read it copies with, at the place of its
 *   file. No file descriptor leaves: {@link spawn} alone unwraps the slot a child's output goes to.
 * - {@link startWorker} counts `io.process.threads`, and {@link writeOutput} `io.process.outputs`; neither
 *   touches a place.
 * - {@link kill}, {@link whenStandardInputEnds} and {@link installSqliteWarningFilter} count nothing: they
 *   are process control, not I/O.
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
  type StdioOptions,
} from 'node:child_process';
import nodeFs from 'node:fs';
import { fileURLToPath } from 'node:url';
import nodeWorkerThreads, { type Worker, type WorkerOptions } from 'node:worker_threads';

import which from 'which';

import { countIo } from '../../work-counters.js';
import { CHILD_RUNNING, ioTimer, type TimedPlace } from '../place/io-timing.js';
import { performAtGit, performLater, performLookup, performNowhere, performSync } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

import { filterSqliteWarning } from './sqlite-warning.js';
import { writeAllSync } from './write-all.js';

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

/** The most a collected child may run and write before it is killed. */
export interface CollectLimits {
  readonly timeout: number;
  readonly maxBuffer: number;
}

/** What a collected child wrote, and why it failed: `null` when it exited 0 within its limits. */
export type Collected = (error: Error | null, stdout: string, stderr: string) => void;

/**
 * `child_process.execFile` at place git: a child whose whole output is handed over once it ended.
 *
 * @param command - The executable
 * @param args - Its arguments
 * @param options - Where it runs, its environment, and its limits
 * @param done - Called once
 * @returns The child
 */
export function collectAtGit(command: string, args: readonly string[], options: CollectLimits & { cwd: string; env?: NodeJS.ProcessEnv }, done: Collected): ChildProcess {
  return performAtGit(SPAWNS, () => nodeChildProcess.execFile(command, args, { ...options, encoding: 'utf8', windowsHide: true }, done));
}

/** A place in a child's `stdio` for the write end of a {@link ChildOutput}: opaque, and good only for {@link spawn}. */
export interface ChildOutputSlot {
  readonly kind: 'childOutput';
}

/** Node's `stdio`, whose array may also hold a {@link ChildOutputSlot}. */
type ChildStdio = StdioOptions | (Extract<StdioOptions, readonly unknown[]>[number] | ChildOutputSlot)[];

/** Node's spawn options, with a {@link ChildOutputSlot} allowed in `stdio`. */
export interface ChildSpawnOptions extends Omit<SpawnOptions, 'stdio'> {
  stdio?: ChildStdio | undefined;
}

/** Each slot's write descriptor, `null` once its write end is closed. The one way from a slot to a descriptor. */
const slotDescriptors = new WeakMap<object, number | null>();

/** Whether a `stdio` entry is a slot {@link openChildOutput} made, its write end open or closed. */
function isSlot(entry: unknown): entry is ChildOutputSlot {
  return typeof entry === 'object' && entry !== null && slotDescriptors.has(entry);
}

/** The descriptor `slot` stands for; a closed one is refused, as its number may name another file by now. */
function descriptorOf(slot: ChildOutputSlot): number {
  const descriptor = slotDescriptors.get(slot);
  if (typeof descriptor === 'number') return descriptor;
  throw new Error('a child cannot be given this output: its write end is closed');
}

/**
 * `child_process.spawn`, counted at the place of the child's cwd. It does not launch a Windows
 * `.cmd`/`.bat`/`.ps1` wrapper, which is what an npm-installed CLI is there: `spawnHardened` does.
 *
 * @param command - The executable
 * @param args - Its arguments
 * @param options - Passed through, each {@link ChildOutputSlot} in `stdio` as the open file it stands for
 * @returns The child
 * @throws What Node throws, and an `Error` for a slot whose write end is closed: nothing was started
 */
export function spawn(command: string, args: readonly string[], options: ChildSpawnOptions): ChildProcess {
  const { stdio, ...rest } = options;
  if (stdio === undefined) return spawnAt('classify', command, args, rest);
  return spawnAt('classify', command, args, { ...rest, stdio: Array.isArray(stdio) ? stdio.map((entry) => (isSlot(entry) ? descriptorOf(entry) : entry)) : stdio });
}

/** A file one child writes its output to and this process copies from: open twice, no descriptor shown. */
export interface ChildOutput {
  /** Where the child's `stdio` takes the write end, until it is closed. */
  readonly slot: ChildOutputSlot;
  /** Close this process's write end; a child already spawned holds its own copy. Closes once: a later call does nothing. */
  closeWriteEnd(): void;
  /**
   * Hand `write` everything the file holds past `position`, read until a read finds the end. When
   * `write` throws, so does this, and no new offset is answered: a copy asked again from the same
   * `position` hands over again the chunks `write` had already taken.
   *
   * @param position - The offset already copied
   * @param write - Where the bytes go; each chunk is a fresh buffer it may keep
   * @returns The new offset
   */
  copyFrom(position: number, write: (chunk: Buffer) => void): number;
  /** Close the read end. Closes once: a later call does nothing. */
  closeReadEnd(): void;
}

/** The mode of a child's output: it can carry tree content, so only this user reads it. Windows ignores it: there the directory's permissions decide. */
const CHILD_OUTPUT_MODE = 0o600;

/** The most bytes one read of {@link ChildOutput.copyFrom} asks for. */
const CHILD_OUTPUT_READ_BYTES = 64 * 1024;

/** The entry point a child output's operations are listed under. */
const OPEN_CHILD_OUTPUT = 'openChildOutput';

/**
 * Create the file at `path` for a child to write its output to, readable by this user alone where
 * files have modes, and open it a second time to read it from here. A file or link already there is refused: a file would
 * keep its own mode, and a link would send the output elsewhere. Counts two opens; each read of a
 * copy counts one. Both ends must be closed: Windows refuses to remove the directory of an open file.
 *
 * @param purpose - Why the file may be outside the root
 * @param path - The file
 * @returns The open output
 * @throws What either open throws (`EEXIST` when something is at `path` already); the write end is closed first when it is the second
 */
export function openChildOutput(purpose: IoPurpose, path: string): ChildOutput {
  const open = (flags: 'wx' | 'r', mode?: number): number =>
    performSync(OPEN_CHILD_OUTPUT, 'io.fs.open', path, purpose, () => nodeFs.openSync(path, flags, mode));
  const writeEnd = open('wx', CHILD_OUTPUT_MODE);
  let readEnd: number | null;
  try {
    readEnd = open('r');
  } catch (error: unknown) {
    nodeFs.closeSync(writeEnd);
    throw error;
  }
  const slot: ChildOutputSlot = Object.freeze({ kind: 'childOutput' });
  slotDescriptors.set(slot, writeEnd);
  const later = performLater(OPEN_CHILD_OUTPUT, path, purpose);
  return {
    slot,
    // Each end is forgotten before its close: its number may name another file from then on.
    closeWriteEnd: () => {
      if (slotDescriptors.get(slot) === null) return;
      slotDescriptors.set(slot, null);
      nodeFs.closeSync(writeEnd);
    },
    copyFrom: (position, write) => {
      const descriptor = readEnd;
      if (descriptor === null) throw new Error("a child's output cannot be copied: its read end is closed");
      let at = position;
      for (;;) {
        const chunk = Buffer.allocUnsafe(CHILD_OUTPUT_READ_BYTES);
        const bytesRead = later.sync('io.fs.reads', () => nodeFs.readSync(descriptor, chunk, 0, chunk.byteLength, at));
        countIo('io.fs.readBytes', bytesRead);
        if (bytesRead === 0) return at;
        at += bytesRead;
        write(chunk.subarray(0, bytesRead));
      }
    },
    closeReadEnd: () => {
      const descriptor = readEnd;
      if (descriptor === null) return;
      readEnd = null;
      nodeFs.closeSync(descriptor);
    },
  };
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

/**
 * Start a worker thread: `new Worker(entry, options)`. The caller owns the thread. What the thread
 * itself does is counted by the thread, not here.
 *
 * @param entry - The thread's module: an absolute path, never source text, whose I/O no scan would see
 * @param options - Passed through
 * @returns The thread
 * @throws A `TypeError` when `options` ask for `eval` all the same, and what Node throws when it cannot construct one
 */
export function startWorker(entry: string, options: Omit<WorkerOptions, 'eval'>): Worker {
  if ('eval' in options && Boolean(options.eval)) throw new TypeError('startWorker takes the path of a module: `eval` is refused');
  return performNowhere('io.process.threads', () => new nodeWorkerThreads.Worker(entry, options));
}

/** Standard output's descriptor. */
const STANDARD_OUTPUT = 1;

/**
 * Write `bytes` to standard output, and return only once the OS has taken every one: a `process.exit`
 * right after it loses nothing, as it does with `process.stdout.write` into a pipe. Counts one output
 * however many writes it took; its time includes waiting for a slow reader. What a command writes
 * through `process.stdout` is not counted.
 *
 * @param bytes - What to write
 * @throws What `writeSync` throws, and, on a pipe that does not block, an `Error` when the reader stops
 *   taking bytes ({@link writeAllSync}). One that blocks (`makeStdioBlocking`) waits as long as the reader does
 */
export function writeOutput(bytes: Uint8Array): void {
  performNowhere('io.process.outputs', () => writeAllSync((buffer, offset, length) => nodeFs.writeSync(STANDARD_OUTPUT, buffer, offset, length), bytes));
}

/**
 * Call `end` once, the first time standard input ends, closes or cannot be read. What arrives until
 * then is discarded, or its end would never be reached. Waiting on a terminal, a pipe or a socket does
 * not keep the process alive; a file does until it is read to its end, which `/dev/zero` never reaches.
 *
 * @param end - What to do; it runs on a later turn of the event loop, never inside this call
 */
export function whenStandardInputEnds(end: () => void): void {
  const stdin: NodeJS.ReadableStream & { unref?: () => void } = process.stdin;
  let ended = false;
  const once = (): void => {
    if (ended) return;
    ended = true;
    end();
  };
  for (const event of ['end', 'close', 'error']) stdin.on(event, once);
  stdin.resume();
  // A file's stream has none.
  stdin.unref?.();
}

/**
 * Drop the one warning `node:sqlite` prints as it loads, and pass every other on, until the answer is
 * called. For around a dynamic import of what loads it; here and not on `./sqlite`, which loads it.
 *
 * @returns What takes the filter off again
 */
export function installSqliteWarningFilter(): () => void {
  return filterSqliteWarning(process);
}
