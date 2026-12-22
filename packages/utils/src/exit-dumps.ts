/**
 * A process's exit dumps, installed by one call so no entry point can have one and lack another: its
 * work counts ({@link WORK_COUNTERS_ENV}), its git spawn log ({@link GIT_SPAWNS_ENV}) and its io times
 * ({@link IO_TIMING_ENV}, which that call also turns on).
 *
 * Split from `work-counters.ts` so the counting core imports no io module: every io primitive
 * counts through that core, and the writer here goes through `writeTimingDump`
 * (`io/fs/timing-dump.ts`), which reaches the primitives. Here the writer imports the core;
 * nothing in io imports this module, so there is no cycle (`utils-import-cycles.test.ts`).
 */

import { performance } from 'node:perf_hooks';

import { GIT_SPAWNS_ENV, IO_TIMING_ENV, readEnv, WORK_COUNTERS_ENV } from './io/env.js';
import { ensureTimingDirectory, normalizeTimingDirectory, readTimingProcess, type TimingProcess, writeTimingDump } from './io/fs/timing-dump.js';
import { type IoTime, ioTimer, type IoTimeRow } from './io/place/io-timing.js';
import {
  type GitSpawnDump,
  installGitSpawnLog,
  observeWorkCounts,
  readGitSpawns,
  readIoIntent,
  readWorkCounters,
  readWorkCountersByPhase,
  resetWorkCounterState,
  type WorkCounterDump,
  type WorkCounterRole,
} from './work-counters.js';

/** What the seam is called in a failure line. */
const DUMP_NOUN = 'work-counter';

/** What the git spawn log is called in a failure line. */
const SPAWN_DUMP_NOUN = 'git-spawn';

/** Basename stem of a git spawn log; the pid and any collision counter follow it. */
const SPAWN_DUMP_BASENAME = 'git-spawns';

/** Basename stem of a dump; the pid and any collision counter follow it. */
const DUMP_BASENAME = 'work-counters';

/** What the io times are called in a failure line. */
const IO_TIMING_NOUN = 'io-timing';

/** Basename stem of an io timing dump; the pid and any collision counter follow it. */
const IO_TIMING_BASENAME = 'io-timing';

/** `process.uptime()` reports seconds; a dump reports milliseconds. */
const MS_PER_SECOND = 1000;

/**
 * One process's io timing dump. Times never repeat, so it is a file of its own: the work dump is
 * compared for equality. It names operations and places, never a path.
 */
interface IoTimingDump {
  readonly pid: number;
  readonly role: WorkCounterRole;
  readonly process: TimingProcess;
  /** From the process's start to the install: loading the entry point's own modules, and what it runs first. No io in it is timed. */
  readonly startupMs: number;
  /** Since the install, how long the main thread's event loop had nothing to run. */
  readonly idleMs: number;
  /** How many pairs of clock reads the own times took, and what one costs, measured at exit. */
  readonly clock: { readonly pairs: number; readonly pairMs: number };
  readonly own: IoTime;
  readonly workers: readonly IoTimeRow[];
}

/** Whether {@link installExitDumps} has been called with the dump on. */
let dumpInstalled = false;

/** The exit writes {@link installExitDumps} registered, so a test reset can take them back. */
const dumpListeners: Array<() => void> = [];

/**
 * Build this process's dump body.
 *
 * @param role - Which process is writing it
 * @returns The body; `ioIntent` always present, `{}` when nothing was noted
 */
function buildDump(role: WorkCounterRole): WorkCounterDump {
  return { pid: process.pid, role, counters: readWorkCounters(), phases: readWorkCountersByPhase(), ioIntent: readIoIntent() };
}

/**
 * Turn io timing on, from this moment, and answer what builds its dump at exit.
 *
 * @param role - Which process this is
 * @returns The dump's body
 */
function startIoTiming(role: WorkCounterRole): () => IoTimingDump {
  const startupMs = process.uptime() * MS_PER_SECOND;
  const atInstall = performance.eventLoopUtilization();
  ioTimer.start();
  return () => ({
    pid: process.pid,
    role,
    process: readTimingProcess(),
    startupMs,
    idleMs: performance.eventLoopUtilization(atInstall).idle,
    own: ioTimer.read(),
    workers: ioTimer.readWorkers(),
    clock: { pairs: ioTimer.clockPairs, pairMs: ioTimer.clockPairMs() },
  });
}

/**
 * Write this process's dumps at exit, each when its variable names a directory. Called only from a
 * process entry point (the `vat` wrapper and the CLI), never from a worker, so one process files one
 * of each.
 *
 * @param role - Which entry point this is
 * @throws Error when called a second time in a process with a dump on: two
 *   exit writes would file the same counts twice
 */
export function installExitDumps(role: WorkCounterRole): void {
  const counts = normalizeTimingDirectory(readEnv(WORK_COUNTERS_ENV));
  const spawns = normalizeTimingDirectory(readEnv(GIT_SPAWNS_ENV));
  const ioTimes = normalizeTimingDirectory(readEnv(IO_TIMING_ENV));
  if (counts === null && spawns === null && ioTimes === null) return;
  if (dumpInstalled) throw new Error('installExitDumps was called twice in one process');
  dumpInstalled = true;
  if (counts !== null) {
    observeWorkCounts();
    onExitWrite(DUMP_NOUN, counts, DUMP_BASENAME, () => () => buildDump(role));
  }
  if (spawns !== null) {
    installGitSpawnLog();
    onExitWrite(SPAWN_DUMP_NOUN, spawns, SPAWN_DUMP_BASENAME, () => (): GitSpawnDump => ({ pid: process.pid, role, spawns: readGitSpawns() }));
  }
  // Last, so the directories the other two make are in the startup and not in the times.
  if (ioTimes !== null) onExitWrite(IO_TIMING_NOUN, ioTimes, IO_TIMING_BASENAME, () => startIoTiming(role));
}

/**
 * Register one dump's exit write.
 *
 * @param noun - What the dump is called in a failure line
 * @param directory - Where it goes
 * @param basename - Its basename stem
 * @param start - Run once the directory is made: turns on what the dump reads, and answers what builds
 *   its body at exit
 */
function onExitWrite(noun: string, directory: string, basename: string, start: () => () => object): void {
  // A directory that could not be made is reported here, once; an exit write
  // into it would only report the same failure again.
  const made = ensureTimingDirectory(noun, directory);
  if (made === null) return;
  const body = start();
  const listener = (): void => {
    writeTimingDump(noun, made, basename, body);
  };
  dumpListeners.push(listener);
  process.on('exit', listener);
}

/**
 * TEST ONLY. Zero every counter and io time, lift a forbid, a deferral and the test throw, and take
 * back every installed exit write.
 */
export function __resetWorkCountersForTest(): void {
  resetWorkCounterState();
  ioTimer.reset();
  dumpInstalled = false;
  for (const listener of dumpListeners) process.off('exit', listener);
  dumpListeners.length = 0;
}

/** TEST ONLY. Time this thread's io, and that of the threads it starts, until {@link __resetWorkCountersForTest}. */
export function __timeIoForTest(): void {
  ioTimer.start();
}

/** TEST ONLY. Which calls its workers' replies said were timed: never how long they took. */
export function __workerIoTimedForTest(): Array<Omit<IoTimeRow, 'ms'>> {
  return ioTimer.readWorkers().map(({ op, place, mode, calls }) => ({ op, place, mode, calls }));
}

/**
 * TEST ONLY. The body the exit write would file now, without writing it.
 *
 * @param role - Which entry point to name
 * @returns The dump body
 */
export function __readWorkCounterDumpForTest(role: WorkCounterRole): WorkCounterDump {
  return buildDump(role);
}
