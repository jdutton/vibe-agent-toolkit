/**
 * A `vat` process a case can act on WHILE it runs — signal it, find its checks child — where
 * `checks-phase.ts`'s `vat()` only returns once the process has ended.
 */

import { type ChildProcess, spawn } from 'node:child_process';

import { isPathAbsentError, isProcessGoneError } from '@vibe-agent-toolkit/utils';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { expect } from 'vitest';
import yaml from 'yaml';

import { fs } from '../test-common.js';

import { BIN_PATH } from './checks-phase.js';

/**
 * Whether a process with this pid is still running. Every pid asked about is one of this test's own
 * processes, so a refusal to signal it means it is gone.
 *
 * 🪤 A ZOMBIE is dead. A process that has exited but whose parent died first is reaped by whatever
 * adopted it, and until then `kill(pid, 0)` still succeeds — so a case run where the adopter does
 * not reap (a container whose PID 1 is not an init) would wait out its whole bound on a process
 * that finished at once. Where `/proc` exists (Linux, where such containers run) the state is read
 * there ({@link procSaysGone}): `Z` reads as gone, and so does a process that vanished between the
 * signal and the read. Elsewhere — macOS, whose launchd reaps at once, and Windows, which has no
 * zombies — `kill(pid, 0)` is the answer, and the cases rely on a reaping PID 1.
 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (isProcessGoneError(error)) return false;
    throw error;
  }
  return !procSaysGone(pid, HOST_PROC);
}

/** How {@link procSaysGone} reads `/proc`: whether this host mounts it, and one pid's `stat`. */
export interface ProcReader {
  /** Whether `/proc` exists here at all, judged by `/proc/self`, not by platform name. */
  readonly mounted: boolean;
  /** `/proc/<pid>/stat`'s text; throws as `readFileSync` does. */
  readonly readStat: (pid: number) => string;
}

/** This host's `/proc`. */
const HOST_PROC: ProcReader = {
  mounted: fs.existsSync('/proc/self'),
  readStat: (pid) => fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf-8'),
};

/**
 * Whether `/proc` says a pid `kill(pid, 0)` just reached is gone after all.
 *
 * Gone is state `Z`, or a `stat` that can no longer be read because the process ended between the
 * signal and the read: Linux answers that read `ESRCH` (or `ENOENT`, once the entry is unlinked);
 * the one process-gone predicate, `isProcessGoneError`, is what reads it.
 * Where `/proc` is not mounted (macOS, Windows) there is nothing to read, so it says nothing: false,
 * and `kill` stands. Any other read failure is rethrown.
 *
 * @param pid - A process `kill(pid, 0)` still reached
 * @param proc - The `/proc` to read
 * @returns True for a zombie or a process that vanished before its `stat` was read
 */
export function procSaysGone(pid: number, proc: ProcReader): boolean {
  if (!proc.mounted) return false;
  let stat: string;
  try {
    stat = proc.readStat(pid);
  } catch (error) {
    if (isProcessGoneError(error) || isPathAbsentError(error)) return true;
    throw error;
  }
  // `<pid> (<comm>) <state> …` — the command may hold spaces and parentheses, so read past the LAST `)`.
  return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
}

/** Poll `condition` every 50 ms for up to `ms`; resolves true as soon as it holds. */
export function within(ms: number, condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const look = (): void => {
      if (condition()) resolve(true);
      else if (Date.now() >= deadline) resolve(false);
      else setTimeout(look, 50);
    };
    look();
  });
}

/**
 * Whether the checks child of `running` has ended within `ms`.
 *
 * POSIX: its pid stops answering ({@link alive}). POSIX hands pids out in sequence and wraps only
 * after the whole range, so a pid is not reused within a case's few seconds. Windows: the stderr
 * pipe it inherited from `running` closes ({@link LiveVat.drained}) — tied to the process itself,
 * where a pid is not: Windows may hand a dead child's pid to a new process at once, and a sibling
 * worker's process holding it would read as the child still alive.
 *
 * On Windows this proves only that the child ended WITH its supervisor — libuv's kill-on-close job
 * object guarantees that however the supervisor ends — so it cannot tell the supervisor's own guard
 * from the OS. The guard is tested on POSIX.
 *
 * @param ms - The bound
 * @param running - The child's supervisor
 * @param pid - The child's pid
 * @returns True when the child ended within the bound
 */
export function childEndedWithin(ms: number, running: LiveVat, pid: number): Promise<boolean> {
  if (process.platform !== 'win32') return within(ms, () => !alive(pid));
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([running.drained.then(() => true), bound]).finally(() => clearTimeout(timer));
}

/** Wait (up to 20 s) for `file` to hold a pid, and return it. */
export async function pidWrittenTo(file: string): Promise<number> {
  const written = await within(20_000, () => fs.existsSync(file) && fs.readFileSync(file, 'utf-8') !== '');
  if (!written) throw new Error(`no pid was written to ${file} within 20 s`);
  return Number(fs.readFileSync(file, 'utf-8'));
}

/**
 * SIGKILL a case's supervisor and its checks child, whichever is still running — so a red case
 * cannot leave either behind.
 *
 * The supervisor is signalled through its `ChildProcess`, which does nothing once it has exited.
 * The child is signalled by pid on POSIX only, which reuses a pid only after wrapping the whole
 * range (see {@link childEndedWithin}). A pid is not an identity: Windows may hand a number
 * to a new process once nothing holds a handle to the old one, which can be a sibling test file's
 * process. Nor is it needed there — the child sits in libuv's kill-on-close job object, which the
 * OS closes, terminating the child, once the supervisor is gone (see
 * {@link expectOrphanedChildEnding}); and should a regression let it escape, the stall preloads
 * end it themselves at their ceiling.
 *
 * @param supervisor - The supervising `vat`, when the case started one
 * @param child - The checks child's pid, when the case read one
 */
export function killStillRunning(supervisor: Pick<LiveVat, 'process'> | undefined, child: number | undefined): void {
  if (supervisor?.process.exitCode === null && supervisor.process.signalCode === null) {
    supervisor.process.kill('SIGKILL');
  }
  if (child !== undefined && process.platform !== 'win32') killIfRunning(child);
}

/**
 * SIGKILL `pid` unless it is already gone. The `alive` check alone races: a process that ends
 * between it and the signal makes `kill` throw ESRCH, which a teardown must read as "gone".
 *
 * @param pid - One of this test's own processes
 */
export function killIfRunning(pid: number): void {
  if (!alive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!isProcessGoneError(error)) throw error;
  }
}

/**
 * Assert how a checks child ended once its supervisor was SIGKILLed — call it once the child is gone.
 * `trace` is the file the child's preload appends `published` (on its first write to its report's pipe) and
 * `exit:<code>` (in its `exit` handler) to.
 *
 * - **POSIX**: nothing kills the child, so it ends ITSELF on reading end-of-file on the stdin pipe
 *   its supervisor held — its one stderr line, exit 2, and no `published` before it.
 * - **Windows**: that same ending, cut off wherever the OS got to the child ({@link orphanEndingFault}).
 *
 * @param running - The SIGKILLed supervisor
 * @param trace - The child's trace file
 */
export async function expectOrphanedChildEnding(running: LiveVat, trace: string): Promise<void> {
  const stderr = await running.drained;
  const line = `the process supervising this checks run (pid ${String(running.process.pid)}) is gone`;
  const traced = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf-8') : undefined;
  expect(orphanEndingFault(process.platform, { line: stderr.includes(line), trace: traced }), stderr).toBeUndefined();
}

/** What a checks child left once its supervisor was SIGKILLed. */
interface OrphanEnding {
  /** Whether its whole supervisor-gone line reached its stderr. */
  readonly line: boolean;
  /** Its trace file's text, or undefined when there is no file. */
  readonly trace: string | undefined;
}

/**
 * What is wrong with how an orphaned checks child ended, on a platform.
 *
 * The child ends itself in one order, each step synchronous: it writes its line (Node makes a stderr
 * pipe blocking on Windows, and a file is written synchronously), then `process.exit(2)` runs the
 * `exit` handler, which creates the trace file and writes `exit:2` to it.
 *
 * - **POSIX**: nothing else ends it, so all of it must be there.
 * - **Windows**: libuv puts every child it spawns without `detached` in a job object with
 *   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`uv__init_global_job_handle`, `src/win/process.c`), whose
 *   only handle the supervisor holds, and the supervisor holds the child's stdin pipe too. A
 *   terminated process's handles close in no promised order. The job first: the OS terminates the
 *   child before any of its code runs. The pipe first: the child starts to end itself, and the job may
 *   still terminate it between any two steps. So it may leave nothing, the line alone, the line and a
 *   trace file still empty, or all of it. A trace without the line is out of order, and any other
 *   trace (`published` above all) is a child that went on. A torn line counts as none: with no trace
 *   it is a child cut off in its first step.
 *
 * @param platform - `process.platform`
 * @param ending - What the child left
 * @returns The fault, or undefined when the platform allows the ending
 */
export function orphanEndingFault(platform: NodeJS.Platform, ending: OrphanEnding): string | undefined {
  const { line, trace } = ending;
  if (line && trace === 'exit:2\n') return undefined;
  if (platform === 'win32' && (trace === undefined || (line && trace === ''))) return undefined;
  const traced = trace === undefined ? 'no trace' : `the trace ${JSON.stringify(trace)}`;
  return `the orphaned child left ${line ? 'its line' : 'no line'} and ${traced}`;
}

/**
 * How a `vat` process ended, the document it published (empty when it published none), and its
 * stderr SO FAR — a child it left running may still write more (see {@link LiveVat.drained}).
 */
export interface Ending {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly document: Record<string, unknown>;
  /** Its stdout, as written: the document's own bytes. */
  readonly stdout: string;
  readonly stderr: string;
}

/** A running `vat` process. */
export interface LiveVat {
  readonly process: ChildProcess;
  /**
   * Settles when the process has EXITED and its stdout has closed.
   *
   * 🚨 Not on `close`. `close` also waits for stderr, and a checks child INHERITS this process's
   * stderr — so `close` waited for the child too, and a case's "the child is gone within N ms",
   * asserted after it, could never fail: a child that never ended showed up as the case's own
   * timeout instead. Stdout is the supervisor's alone (the child's goes to the supervisor). A
   * bound's clock starts here; on Windows the bound then races {@link LiveVat.drained} itself
   * (`childEndedWithin`), so the bound still decides.
   */
  readonly ended: Promise<Ending>;
  /** Settles with ALL of stderr once every holder of it — a child it outlived included — has closed it. */
  readonly drained: Promise<string>;
  /** Everything it has written to stderr so far — for an assertion's message while it still runs. */
  stderr(): string;
}

/**
 * Start `vat <args>` in `cwd`, with `nodeOptions` (preloads) APPENDED to the ambient
 * `NODE_OPTIONS` and `env` added to the environment.
 *
 * @param cwd - The working directory
 * @param args - The `vat` command
 * @param options - The preloads and the extra environment
 * @param options.nodeOptions - Test-only preloads
 * @param options.env - Extra environment variables
 * @param options.entry - The script `node` runs: the CLI (`dist/bin.js`, the default) or the `vat`
 *   wrapper the package's `bin` names (`dist/bin/vat.js`)
 * @param options.ownGroup - POSIX: start it as a process-group leader, so a case can signal the
 *   whole GROUP (`process.kill(-pid, …)`) the way a terminal's Ctrl-C does. `'session'` leads a
 *   new session too (Node's `detached`), which orphans the group: the kernel then discards a
 *   SIGTSTP sent to it. `'job'` leads a new group in this session, as a shell's job does, so
 *   SIGTSTP stops it the way Ctrl-Z does; `perl` makes the group and then execs `node` in place,
 *   so the pid is the CLI's.
 * @returns The running process
 */
export function startVat(
  cwd: string,
  args: readonly string[],
  options: { nodeOptions: readonly string[]; env: NodeJS.ProcessEnv; entry?: string; ownGroup?: 'session' | 'job' },
): LiveVat {
  const nodeOptions = [process.env['NODE_OPTIONS'], ...options.nodeOptions]
    .filter((part) => part !== undefined && part !== '').join(' ');
  const command = [NODE_EXECUTABLE, options.entry ?? BIN_PATH, ...args];
  const [file = NODE_EXECUTABLE, ...argv] = options.ownGroup === 'job'
    ? ['perl', '-e', 'setpgrp(0, 0); exec @ARGV or die "exec: $!"', ...command]
    : command;
  const child = spawn(file, argv, {
    cwd,
    env: { ...process.env, ...options.env, NODE_OPTIONS: nodeOptions },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: options.ownGroup === 'session',
  });
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => errChunks.push(chunk));
  const stderr = (): string => Buffer.concat(errChunks).toString('utf-8');
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const stdoutClosed = new Promise<void>((resolve) => {
    child.stdout?.once('close', () => resolve());
  });
  const ended = Promise.all([exited, stdoutClosed]).then(([{ code, signal }]) => {
    const stdout = Buffer.concat(chunks).toString('utf-8');
    const document = (yaml.parse(stdout) ?? {}) as Record<string, unknown>;
    return { code, signal, document, stdout, stderr: stderr() };
  });
  const drained = new Promise<string>((resolve) => {
    child.once('close', () => resolve(stderr()));
  });
  return { process: child, ended, drained, stderr };
}
