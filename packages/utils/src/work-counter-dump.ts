/**
 * The work counters' exit dump: the one writer that files a process's counts
 * ({@link WORK_COUNTERS_ENV}) and its git spawn log ({@link GIT_SPAWNS_ENV}) at exit.
 *
 * Split from `work-counters.ts` so the counting core imports no io module: every io primitive
 * counts through that core, and the writer here goes through `writeTimingDump`
 * (`io/fs/timing-dump.ts`), which reaches the primitives. Here the writer imports the core;
 * nothing in io imports this module, so there is no cycle (`utils-import-cycles.test.ts`).
 */

import { GIT_SPAWNS_ENV, readEnv, WORK_COUNTERS_ENV } from './io/env.js';
import { ensureTimingDirectory, normalizeTimingDirectory, writeTimingDump } from './io/fs/timing-dump.js';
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

/** Whether {@link installWorkCounterDump} has been called with the dump on. */
let dumpInstalled = false;

/** The exit writes {@link installWorkCounterDump} registered, so a test reset can take them back. */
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
 * Write this process's counts at exit, when {@link WORK_COUNTERS_ENV} names a
 * directory. Called only from a process entry point (the `vat` wrapper and the
 * CLI), never from a worker, so one process files one dump.
 *
 * @param role - Which entry point this is
 * @throws Error when called a second time in a process with the dump on: two
 *   exit writes would file the same counts twice
 */
export function installWorkCounterDump(role: WorkCounterRole): void {
  const counts = normalizeTimingDirectory(readEnv(WORK_COUNTERS_ENV));
  const spawns = normalizeTimingDirectory(readEnv(GIT_SPAWNS_ENV));
  if (counts === null && spawns === null) return;
  if (dumpInstalled) throw new Error('installWorkCounterDump was called twice in one process');
  dumpInstalled = true;
  if (counts !== null) {
    observeWorkCounts();
    onExitWrite(DUMP_NOUN, counts, DUMP_BASENAME, () => buildDump(role));
  }
  if (spawns !== null) {
    installGitSpawnLog();
    onExitWrite(SPAWN_DUMP_NOUN, spawns, SPAWN_DUMP_BASENAME, (): GitSpawnDump => ({ pid: process.pid, role, spawns: readGitSpawns() }));
  }
}

/**
 * Register one dump's exit write.
 *
 * @param noun - What the dump is called in a failure line
 * @param directory - Where it goes
 * @param basename - Its basename stem
 * @param body - Its body, built at exit
 */
function onExitWrite(noun: string, directory: string, basename: string, body: () => object): void {
  // A directory that could not be made is reported here, once; an exit write
  // into it would only report the same failure again.
  const made = ensureTimingDirectory(noun, directory);
  if (made === null) return;
  const listener = (): void => {
    writeTimingDump(noun, made, basename, body);
  };
  dumpListeners.push(listener);
  process.on('exit', listener);
}

/**
 * TEST ONLY. Zero every counter, lift a forbid, a deferral and the test throw, and take back an
 * installed dump's exit write.
 */
export function __resetWorkCountersForTest(): void {
  resetWorkCounterState();
  dumpInstalled = false;
  for (const listener of dumpListeners) process.off('exit', listener);
  dumpListeners.length = 0;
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
