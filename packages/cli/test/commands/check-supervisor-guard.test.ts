/**
 * The supervision guard exists for exactly as long as the supervision does: installed before the
 * progress directory is minted, and gone once that directory is removed AND the child is gone,
 * however the run ends. Not once the run SETTLES: a run settled on a refused kill or a throwing
 * poll may leave its child alive, and every handler must still take that child down. So a
 * long-lived process (`vat validate`, a test runner) does not accumulate them, and its own signal
 * handling is back the moment the child is.
 *
 * What the handlers DO is pinned through the real binary in
 * `checks-supervisor-orphan.system.test.ts`; here their lifetime on a stand-in child, the watchdog
 * poll's own kill when it throws, the watchdog settling on a kill that never lands, and a late poll
 * waiting for a SIGCONT.
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import nodeFs, { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import type * as Utils from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { __internal, closeOverlapSink, isStillRunning, openOverlapSink, type ProgressLog, superviseRun, withProgressLog } from '../../src/commands/resources/check-supervisor.js';
import { startOverlappedSupervision } from '../../src/commands/resources/overlapped-supervision.js';
import { interruptedQueryRefusal } from '../../src/commands/resources/query-supervision.js';
import { sinkDescriptorsOf } from '../helpers/overlap-sink-descriptors.js';

const { spawnMock, spawnSyncMock, statMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), spawnSyncMock: vi.fn(), statMock: vi.fn() }));
// `spawnSync` is the Windows tree kill (`taskkill /T /F` in `killProcessTree`): stubbed so a stand-in
// pid is never handed to a real taskkill. The stand-in's own `kill` stays what each case asserts.
// The io module calls both on the module's default object, so the stubs are its default too.
vi.mock('node:child_process', () => {
  const stubs = { spawn: spawnMock, spawnSync: spawnSyncMock };
  return { ...stubs, default: stubs };
});
vi.mock('../../src/utils/vat-bin-path.js', () => ({ resolveVatBinPath: () => 'vat-bin.js' }));
vi.mock('@vibe-agent-toolkit/utils/io', async (original) => ({
  ...(await original<typeof Utils>()),
  requireFollowedStatSync: statMock,
}));

const GUARDED_EVENTS = ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGBREAK', 'exit'] as const;

/**
 * A pid no process can have (above every platform's pid ceiling), so the group kill the supervisor
 * sends on POSIX — `process.kill(-pid)`, stubbed below all the same — could never reach a real one.
 */
const STAND_IN_PID = 2_147_483_000;

/** A stand-in for a spawned child: the fields the guard reads, `exit` and `close`. */
class StandInChild extends EventEmitter {
  pid: number | undefined = STAND_IN_PID;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);

  /** End as Node reports a child's end: the code or signal is set, `exit`, then `close`. */
  end(ending: { code: number | null; signal: NodeJS.Signals | null }): void {
    this.exitCode = ending.code;
    this.signalCode = ending.signal;
    this.emit('exit', ending.code, ending.signal);
    this.emit('close', ending.code, ending.signal);
  }
}

// The supervisor's POSIX group kill (`process.kill(-pid)`) — and the guard's re-raise — never reach a
// real process from here.
let processKill: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** This process's listener count for each guarded event. */
function listenerCounts(): Record<string, number> {
  return Object.fromEntries(GUARDED_EVENTS.map((event) => [event, process.listenerCount(event)]));
}

/** A stand-in, as the `ChildProcess` the guard is typed for — it reads only the stand-in's fields. */
function asChild(child: StandInChild): ChildProcess {
  return child as unknown as ChildProcess;
}

/** A stand-in that ends of SIGKILL a turn after any kill, handed out by the next spawn. */
function spawnedStandInThatDiesOnKill(): StandInChild {
  const child = new StandInChild();
  child.kill.mockImplementation(() => {
    setImmediate(() => child.end({ code: null, signal: 'SIGKILL' }));
    return true;
  });
  spawnMock.mockReturnValue(child);
  return child;
}

/** Hand out a stand-in that ends well by itself, a turn after the next spawn. */
function spawnedStandInThatFinishes(): void {
  const child = new StandInChild();
  spawnMock.mockImplementationOnce(() => {
    setImmediate(() => child.end({ code: 0, signal: null }));
    return child;
  });
}

/** Install the guard, watching a stand-in child; returns its release. */
function guard(child: StandInChild): () => void {
  const installed = __internal.guardSupervision();
  installed.watch(asChild(child));
  return installed.release;
}

/**
 * Send `signal` to this process under a guard watching a stand-in child — ended first with
 * `ending` when given — with the guard's re-raise and exit stubbed; then end the child (as a real
 * ending would have) and release the guard.
 */
function signalTheGuard(
  signal: NodeJS.Signals,
  ending?: { code: number | null; signal: NodeJS.Signals | null },
): { child: StandInChild; exit: ReturnType<typeof vi.spyOn> } {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
  const child = new StandInChild();
  const release = guard(child);
  if (ending !== undefined) child.end(ending);

  process.emit(signal, signal);

  if (child.exitCode === null && child.signalCode === null) child.end({ code: null, signal: 'SIGKILL' });
  release();
  return { child, exit };
}

/** A progress log for `superviseRun`, under a guard that watches nothing until it is spawned. */
function progressLog(): ProgressLog & { guard: ReturnType<typeof __internal.guardSupervision> } {
  return { path: 'progress.jsonl', guard: __internal.guardSupervision() };
}

/** Make the next spawn throw, as Node does for an argument list the OS will not take. */
function nextSpawnThrows(): void {
  spawnMock.mockImplementationOnce(() => {
    throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' });
  });
}

/** Every process started so far, as the io module counted it: a Windows tree kill (`taskkill`) is one too. */
function spawnsCounted(): number {
  return readWorkCounters()['io.process.spawns'];
}

/** Run a supervision whose spawn throws `E2BIG`, with its progress log at `path`. */
async function refusedSpawn(path: string): ReturnType<typeof superviseRun> {
  nextSpawnThrows();
  const log = progressLog();
  try {
    return await superviseRun({ verb: 'resources check', args: [], log: { ...log, path }, budgetMs: 100, format: 'json', stderr: 'inherit' });
  } finally {
    log.guard.release();
  }
}

describe('the supervision guard — its lifetime', () => {
  const supervised: Array<{ child: StandInChild; release: () => void }> = [];
  let before: Record<string, number>;

  beforeAll(() => {
    before = listenerCounts();
  });

  // The suite itself leaves the runner's process as it found it — every handler, `exit` included.
  afterAll(() => {
    expect(listenerCounts()).toStrictEqual(before);
  });

  afterEach(() => {
    // A red case must not leave its handlers on the runner's process. The child ends FIRST: a
    // release with the child still alive keeps the exit guard until the child's `close`, which a
    // stand-in left running never emits — so releasing alone would leak an `exit` listener.
    for (const { child, release } of supervised.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.end({ code: null, signal: 'SIGKILL' });
      release();
    }
  });

  it('adds exactly one handler per guarded event while it supervises', () => {
    const baseline = listenerCounts();
    const child = new StandInChild();

    supervised.push({ child, release: guard(child) });

    expect(listenerCounts()).toStrictEqual(Object.fromEntries(GUARDED_EVENTS.map((event) => [event, (baseline[event] ?? 0) + 1])));
  });

  it.each([
    ['a completed run (exit 0)', { code: 0, signal: null }],
    ['a failed run (exit 1)', { code: 1, signal: null }],
    ['a killed run (SIGKILL)', { code: null, signal: 'SIGKILL' as const }],
  ])('returns to baseline when %s ends the supervision', (_label, ending) => {
    const baseline = listenerCounts();
    const child = new StandInChild();
    const release = guard(child);

    child.end(ending);
    release();

    expect(listenerCounts()).toStrictEqual(baseline);
  });

  it('returns to baseline when released before any child was spawned', () => {
    const baseline = listenerCounts();

    __internal.guardSupervision().release();

    expect(listenerCounts()).toStrictEqual(baseline);
  });

  it('returns to baseline when the child never started', () => {
    const baseline = listenerCounts();
    const child = new StandInChild();
    child.pid = undefined;

    guard(child)();

    expect(listenerCounts()).toStrictEqual(baseline);
  });

  it('never calls a child that never started still running, so nothing kills or waits on it', () => {
    const child = new StandInChild();
    child.pid = undefined;

    expect(isStillRunning(child as unknown as ChildProcess)).toBe(false);
    expect(isStillRunning(new StandInChild() as unknown as ChildProcess)).toBe(true);
  });

  // 🚨 A run settled with its child alive — a refused kill, a poll that threw — used to drop the
  // signal handlers at once: a SIGTERM meanwhile ended this process and orphaned the child.
  it('keeps every handler past a run that settled with its child alive, until the child ends', () => {
    const baseline = listenerCounts();
    const child = new StandInChild();

    guard(child)();

    expect(listenerCounts()).toStrictEqual(Object.fromEntries(GUARDED_EVENTS.map((event) => [event, (baseline[event] ?? 0) + 1])));
    child.end({ code: null, signal: 'SIGKILL' });
    expect(listenerCounts()).toStrictEqual(baseline);
  });
});

describe('the guard spans the progress log\'s whole life (withProgressLog)', () => {
  // 🚨 The guard used to be installed only once the child was spawned, and released before the
  // directory was removed — a signal between the directory's mkdtemp and the spawn, or during its
  // removal, met no handler and left the directory behind.
  it('is installed before work runs — no child yet — and the exit guard then removes the directory', async () => {
    const baseline = listenerCounts();
    let during: Record<string, number> | undefined;
    let dirExistedAfterExit = true;

    await withProgressLog('resources check', async (log) => {
      during = listenerCounts();
      const dir = dirname(log.path);
      writeFileSync(log.path, '', 'utf-8');
      const onExit = process.listeners('exit').at(-1) as () => void;
      onExit();
      dirExistedAfterExit = existsSync(dir);
    });

    expect(during).toStrictEqual(Object.fromEntries(GUARDED_EVENTS.map((event) => [event, (baseline[event] ?? 0) + 1])));
    expect(dirExistedAfterExit).toBe(false);
    expect(listenerCounts()).toStrictEqual(baseline);
  });
});

describe('the watchdog poll that throws', () => {
  // 🚨 A poll that cannot stat the progress log has no reading, and the timer it runs in is
  // outside every caller's `try`. The poll's own catch must kill the child: once the timer stops,
  // nothing else bounds it — the `exit` guard fires only if this process ends, and a caller that
  // publishes the failure (`vat validate`'s RUN_INCOMPLETE) has not ended yet.
  it('kills the child with SIGKILL and rejects with the throw', async () => {
    const baseline = listenerCounts();
    const child = spawnedStandInThatDiesOnKill();
    statMock.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied, stat progress.jsonl'), { code: 'EACCES' });
    });

    const log = progressLog();
    const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 500, format: 'json', stderr: 'inherit' });

    await expect(run).rejects.toThrow('EACCES');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    // The child's `close` releases every handler.
    log.guard.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(listenerCounts()).toStrictEqual(baseline);
  });
});

describe('a SIGKILL the kernel ACCEPTS that does not end the child', () => {
  // 🚨 A child in uninterruptible I/O takes SIGKILL and does not die until the I/O returns. The
  // kill is not refused, so no `error` fires — and the watchdog used to re-send SIGKILL forever,
  // the supervisor itself becoming the unbounded hang. It must settle, naming the pid.
  it('settles as kill-failed, not refused, naming the pid, after a bounded number of polls', async () => {
    const child = new StandInChild();
    spawnMock.mockReturnValue(child);
    statMock.mockImplementation(() => ({ size: 0 }));
    const log = progressLog();
    // The watchdog's own clock and timer, driven by hand: 20 polls on a real clock would be seconds.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 100, format: 'json', stderr: 'inherit' });
      await vi.advanceTimersByTimeAsync(5000);

      await expect(run).resolves.toMatchObject({
        outcome: 'abnormal',
        death: { kind: 'kill-failed', pid: STAND_IN_PID, refused: false },
      });
      // It kept trying — exactly as many polls as the threshold — and then stopped.
      expect(child.kill.mock.calls).toHaveLength(__internal.KILL_POLLS_BEFORE_REPORTING_UNREAPED);
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill.mock.calls).toHaveLength(__internal.KILL_POLLS_BEFORE_REPORTING_UNREAPED);
    } finally {
      vi.useRealTimers();
      child.end({ code: null, signal: 'SIGKILL' });
      log.guard.release();
    }
  });
});

describe('a SIGKILL the kernel REFUSES, every time', () => {
  // 🚨 A refused kill arrives as the child's `error`. The handler must NOT settle on it — settling
  // clears the timer, and nothing would ever retry — so the watchdog re-sends, and reports only
  // once it has tried KILL_ATTEMPTS_BEFORE_REPORTING times.
  it('does not settle on the first refusal, settles refused after exactly the retry count, and kills no more', async () => {
    const child = new StandInChild();
    child.kill.mockImplementation(() => {
      child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
      return false;
    });
    spawnMock.mockReturnValue(child);
    statMock.mockImplementation(() => ({ size: 0 }));
    const log = progressLog();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      let settled = false;
      const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 100, format: 'json', stderr: 'inherit' });
      const markSettled = (): void => {
        settled = true;
      };
      run.then(markSettled, markSettled);
      // The first breaching poll: one kill, refused — and the run still open.
      while (child.kill.mock.calls.length === 0) await vi.advanceTimersByTimeAsync(10);
      await Promise.resolve();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(5000);
      await expect(run).resolves.toMatchObject({
        outcome: 'abnormal',
        death: { kind: 'kill-failed', pid: STAND_IN_PID, refused: true },
      });
      expect(child.kill.mock.calls).toHaveLength(__internal.KILL_ATTEMPTS_BEFORE_REPORTING);
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill.mock.calls).toHaveLength(__internal.KILL_ATTEMPTS_BEFORE_REPORTING);
    } finally {
      vi.useRealTimers();
      child.end({ code: null, signal: 'SIGKILL' });
      log.guard.release();
    }
  });
});

/** A supervised stand-in whose polls and clock the case drives by hand: silent, under a 1 s budget. */
interface DrivenRun {
  readonly child: StandInChild;
  readonly run: ReturnType<typeof superviseRun>;
  /** Fire the next poll `gapMs` after the one before it, then let two event-loop turns pass. */
  poll(gapMs: number): Promise<void>;
}

/** The poll interval of a 1 s budget. */
const ON_TIME_MS = 100;

/** A gap past two of those intervals: a late poll, well inside the budget. */
const LATE_MS = 210;

/**
 * Supervise a silent stand-in with every poll and the monotonic clock driven by hand.
 *
 * @param drive - What the case does with the run
 */
async function withDrivenRun(drive: (driven: DrivenRun) => Promise<void>): Promise<void> {
  const child = new StandInChild();
  spawnMock.mockReturnValue(child);
  statMock.mockImplementation(() => ({ size: 0 }));
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const log = progressLog();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 1000, format: 'json', stderr: 'inherit' });
    const poll = async (gapMs: number): Promise<void> => {
      clock += gapMs;
      vi.advanceTimersToNextTimer();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };
    await drive({ child, run, poll });
    if (child.exitCode === null) child.end({ code: null, signal: 'SIGKILL' });
    await run;
  } finally {
    vi.useRealTimers();
    log.guard.release();
  }
}

describe('a late poll waits for the SIGCONT that says why it is late', () => {
  // 🚨 The kernel may hand SIGCONT to any thread, so its listener can run after the late poll and
  // after that poll's `setImmediate`. A judgment made by then kills a healthy run at its `fg`.
  it.skipIf(process.platform === 'win32')('a listener that runs after the late poll\'s setImmediate still saves the run, and later silence counts', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      await poll(5000);
      process.emit('SIGCONT', 'SIGCONT');
      for (let polls = 0; polls < 10; polls += 1) await poll(ON_TIME_MS);
      expect(child.kill).not.toHaveBeenCalled();

      // The stop and the wait are left out; a whole budget of silence after them is not.
      await poll(ON_TIME_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });
  });

  it.skipIf(process.platform === 'win32')('a run stopped again during the wait is not killed', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      // The second stop discards the first SIGCONT while it is still pending: only the last is seen.
      await poll(5000);
      await poll(5000);
      process.emit('SIGCONT', 'SIGCONT');
      await poll(ON_TIME_MS);
      expect(child.kill).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === 'win32')('a run already polling late when it is stopped is not killed', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      // Late, and within the budget: none of these uses up the wait the stop needs.
      for (let polls = 0; polls < 3; polls += 1) await poll(LATE_MS);
      await poll(5000);
      process.emit('SIGCONT', 'SIGCONT');
      await poll(LATE_MS);
      expect(child.kill).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === 'win32')('a stop shorter than the budget is left out too, when its SIGCONT is handled after the late poll', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      await poll(900);
      process.emit('SIGCONT', 'SIGCONT');
      for (let polls = 0; polls < 10; polls += 1) await poll(ON_TIME_MS);
      expect(child.kill).not.toHaveBeenCalled();
      await poll(ON_TIME_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });
  });

  it('a line written before a late poll starts the silence at that poll, not at a later one', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      await poll(ON_TIME_MS);
      statMock.mockImplementation(() => ({ size: 5 }));
      // Read at 500, so the budget of 1000 is gone at 1500: an on-time poll, and the kill.
      for (const gapMs of [400, 400, 400, ON_TIME_MS]) await poll(gapMs);
      expect(child.kill).not.toHaveBeenCalled();
      await poll(ON_TIME_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });
  });

  it('a silent child is killed one poll after a late one when no SIGCONT comes', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      await poll(5000);
      expect(child.kill).not.toHaveBeenCalled();
      await poll(ON_TIME_MS);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });
  });

  it('a machine on which every poll is late still kills a silent child, at the third', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      await poll(5000);
      await poll(5000);
      expect(child.kill).not.toHaveBeenCalled();
      await poll(5000);
      expect(child.kill).toHaveBeenCalledTimes(1);
    });
  });

  it('a child that exits during the wait is not killed, and nothing is left listening or polling', async () => {
    const listening = process.listenerCount('SIGCONT');
    await withDrivenRun(async ({ child, run, poll }) => {
      await poll(5000);
      child.end({ code: 3, signal: null });
      await expect(run).resolves.toMatchObject({ outcome: 'abnormal', death: { kind: 'no-output', code: 3 } });
      expect(child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
    expect(process.listenerCount('SIGCONT')).toBe(listening);
  });

  // 🚨 An exited child may be reaped and its pid reused: a kill then reaches a stranger. The polls
  // go on until the stdout grace ends, so only the poll's own check stands in the way.
  it('a child that has exited but not closed is never killed, however long the polls go on', async () => {
    await withDrivenRun(async ({ child, poll }) => {
      child.exitCode = 3;
      child.emit('exit', 3, null);
      for (let polls = 0; polls < 15; polls += 1) await poll(ON_TIME_MS);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 3, null);
    });
  });
});

describe('the child\'s death is its exit, not its close', () => {
  // 🚨 `close` waits for every holder of the child's stdout. A grandchild holding it delayed
  // `close` for ever: the watchdog kept killing a dead child and reported a kill that did not land.
  it('a child that exits and never closes settles after the stdout grace, as what it exited with — and releases the guard at exit', async () => {
    const baseline = listenerCounts();
    const child = new StandInChild();
    spawnMock.mockReturnValue(child);
    statMock.mockImplementation(() => ({ size: 0 }));
    const log = progressLog();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    try {
      const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 60_000, format: 'json', stderr: 'inherit' });
      log.guard.release();
      child.exitCode = 3;
      child.emit('exit', 3, null);

      // Released at exit: every handler gone, with `close` never emitted.
      expect(listenerCounts()).toStrictEqual(baseline);
      await vi.advanceTimersByTimeAsync(__internal.OUTPUT_GRACE_AFTER_EXIT_MS);
      // Exit 3 with nothing on stdout: the silent completion, read as the death it is.
      await expect(run).resolves.toMatchObject({ outcome: 'abnormal', death: { kind: 'no-output', code: 3 } });
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a spawn that THROWS synchronously', () => {
  // 🚨 Node throws from `spawn` itself — not through the `error` event — for an argv the OS will not
  // take (E2BIG, ENAMETOOLONG). A supervised query carries its statement on the child's command
  // line, so the throw is reachable from the operator's own input; it escaped the supervisor and
  // became whatever refusal the escaped error mapped to. It is the `spawn-failed` ending now.
  it('settles as spawn-failed naming the binary, and the query refusal names `--budget 0`', async () => {
    nextSpawnThrows();
    statMock.mockImplementation(() => ({ size: 0 }));
    const baseline = listenerCounts();
    const log = progressLog();

    const run = await superviseRun({ verb: 'resources query', args: [], log, budgetMs: 100, format: 'json', stderr: 'inherit' });
    log.guard.release();

    expect(run).toMatchObject({ outcome: 'abnormal', death: { kind: 'spawn-failed', binary: 'vat-bin.js', detail: 'spawn E2BIG' } });
    expect(listenerCounts()).toStrictEqual(baseline);
    if (run.outcome === 'completed') throw new Error('unreachable: asserted abnormal above');
    const refusal = interruptedQueryRefusal(run, 1);
    expect(refusal.refusal).toBe('RUN_INCOMPLETE');
    expect(refusal.message).toContain('`--budget 0`');
    expect(refusal.message).not.toMatch(/\bchecks?\b/i);
  });
});

describe('what a supervision counts and closes', () => {
  it('counts a started child once, given an open stdin pipe', async () => {
    spawnedStandInThatFinishes();
    statMock.mockImplementation(() => ({ size: 0 }));
    const log = progressLog();
    const before = spawnsCounted();

    await superviseRun({ verb: 'resources check', args: ['--x'], log, budgetMs: 60_000, format: 'json', stderr: 'inherit' });
    log.guard.release();

    expect(spawnsCounted() - before).toBe(1);
    expect(spawnMock.mock.lastCall).toStrictEqual([process.execPath, ['vat-bin.js', '--x'], { stdio: ['pipe', 'pipe', 'inherit', 'pipe'] }]);
  });

  it.each([
    { platform: 'win32', starts: 2, why: 'the child and the taskkill that ends its tree' },
    { platform: 'linux', starts: 1, why: 'the child alone: the kill is a signal' },
  ])('counts $starts on $platform when the watchdog kills: $why', async ({ platform, starts }) => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    vi.stubEnv('SystemRoot', String.raw`C:\Windows`);
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      spawnedStandInThatDiesOnKill();
      statMock.mockImplementation(() => ({ size: 0 }));
      const log = progressLog();
      const before = spawnsCounted();

      await superviseRun({ verb: 'resources check', args: [], log, budgetMs: 100, format: 'json', stderr: 'inherit' });
      log.guard.release();

      expect(spawnsCounted() - before).toBe(starts);
    } finally {
      Object.defineProperty(process, 'platform', realPlatform);
      vi.unstubAllEnvs();
    }
  });

  it('ends on an `error` event before any kill as spawn-failed, and kills nothing', async () => {
    const child = new StandInChild();
    child.pid = undefined;
    spawnMock.mockReturnValue(child);
    const log = progressLog();

    const run = superviseRun({ verb: 'resources check', args: [], log, budgetMs: 60_000, format: 'json', stderr: 'inherit' });
    child.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }));

    await expect(run).resolves.toMatchObject({ outcome: 'abnormal', death: { kind: 'spawn-failed', binary: 'vat-bin.js', detail: 'spawn EAGAIN' } });
    log.guard.release();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('counts a spawn that throws once, and reads a progress log no child wrote as empty', async () => {
    const before = readWorkCounters();

    const run = await refusedSpawn('/no-such-directory/progress.jsonl');

    const after = readWorkCounters();
    expect(run).toMatchObject({ outcome: 'abnormal', death: { kind: 'spawn-failed' }, log: '' });
    expect(after['io.process.spawns'] - before['io.process.spawns']).toBe(1);
    expect(after['io.fs.reads'] - before['io.fs.reads']).toBe(1);
  });

  it('hands back the whole progress log, decoded, and rethrows a log it may not read', async () => {
    const read = vi.spyOn(nodeFs, 'readFileSync');
    read.mockReturnValueOnce(Buffer.from('{"unit":"d\u00e9j\u00e0"}\n', 'utf-8'));
    await expect(refusedSpawn('progress.jsonl')).resolves.toMatchObject({ log: '{"unit":"d\u00e9j\u00e0"}\n' });

    const refusal = Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' });
    read.mockImplementationOnce(() => {
      throw refusal;
    });
    await expect(refusedSpawn('progress.jsonl')).rejects.toBe(refusal);
  });

  it('ends an overlapped spawn that throws as spawn-failed, its write end closed at once and its read end before the directory goes', async () => {
    const opened = vi.spyOn(nodeFs, 'openSync');
    const closed = vi.spyOn(nodeFs, 'closeSync');
    nextSpawnThrows();
    const before = spawnsCounted();

    const run = await startOverlappedSupervision({
      verb: 'resources check', args: () => [], budgetMs: 100, format: 'json', isArmed: () => true,
    });
    if (run === 'disarmed') throw new Error('expected an armed run');
    const { writeEnd, readEnd } = sinkDescriptorsOf(opened);
    const dir = dirname(String(opened.mock.calls.find(([path]) => String(path).endsWith('stderr.log'))?.[0]));
    expect(closed.mock.calls).toStrictEqual([[writeEnd]]);
    expect(existsSync(dir)).toBe(true);
    const turn = await run.atTurn(() => undefined);

    expect(turn).toMatchObject({ value: { outcome: 'abnormal', death: { kind: 'spawn-failed' } }, stderrBytesAtTurn: 0 });
    expect(spawnsCounted() - before).toBe(1);
    expect(closed.mock.calls.slice(0, 2)).toStrictEqual([[writeEnd], [readEnd]]);
    expect(existsSync(dir)).toBe(false);
  });

  it('closes the held output before a takedown removes the directory, and gives up a sink once per end', () => {
    // Real numbers are never closed here: both calls are stubbed.
    const opened = vi.spyOn(nodeFs, 'openSync').mockReturnValueOnce(101).mockReturnValueOnce(102);
    const closed = vi.spyOn(nodeFs, 'closeSync').mockImplementation(() => undefined);
    const sink = openOverlapSink('/minted/progress.jsonl');
    expect(opened.mock.calls).toStrictEqual([['/minted/stderr.log', 'wx', 0o600], ['/minted/stderr.log', 'r', undefined]]);
    const installed = __internal.guardSupervision();
    const takeDown = process.listeners('exit').at(-1);
    installed.holdOutput(sink);

    takeDown?.(0);

    expect(closed.mock.calls).toStrictEqual([[102]]);
    closeOverlapSink(sink);
    expect(closed.mock.calls).toStrictEqual([[102], [101]]);
    installed.release();
  });
});

describe('the child\'s process tree', () => {
  // 🚨 A process-group leader (`detached`) is outside the terminal's job control: Ctrl-Z does not
  // stop it, and under `stty tostop` its stderr write stops it with SIGTTOU, so the watchdog
  // false-kills a healthy run. The child stays in the supervisor's group on every platform.
  it.skipIf(process.platform === 'win32')('is spawned in the supervisor\'s own process group, and the watchdog kills its pid, never a group', async () => {
    const child = spawnedStandInThatDiesOnKill();
    statMock.mockImplementation(() => ({ size: 0 }));
    const log = progressLog();

    await superviseRun({ verb: 'resources check', args: [], log, budgetMs: 100, format: 'json', stderr: 'inherit' });
    log.guard.release();

    const options = spawnMock.mock.lastCall?.[2] as { detached?: boolean } | undefined;
    expect(options).toBeDefined();
    expect(options?.detached).not.toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(processKill).toHaveBeenCalledWith(STAND_IN_PID, 'SIGKILL');
    expect(processKill).not.toHaveBeenCalledWith(-STAND_IN_PID, expect.anything());
  });

  it.skipIf(process.platform === 'win32')('a terminating signal to the supervisor kills the child\'s pid, then the supervisor dies of it', () => {
    const { child, exit } = signalTheGuard('SIGINT');

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(processKill).toHaveBeenCalledWith(STAND_IN_PID, 'SIGKILL');
    expect(processKill).not.toHaveBeenCalledWith(-STAND_IN_PID, expect.anything());
    expect(processKill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(exit).toHaveBeenCalledWith(2);
  });

  // 🚨 A child that has exited may be reaped and its pid reused: a kill then reaches a stranger.
  it.skipIf(process.platform === 'win32').each([
    ['exited with a code', { code: 1, signal: null }],
    ['died of a signal', { code: null, signal: 'SIGKILL' as const }],
  ])('a terminating signal after the child %s sends it no kill', (_label, ending) => {
    const { child, exit } = signalTheGuard('SIGTERM', ending);

    expect(child.kill).not.toHaveBeenCalled();
    expect(processKill).not.toHaveBeenCalledWith(STAND_IN_PID, expect.anything());
    expect(processKill).not.toHaveBeenCalledWith(-STAND_IN_PID, expect.anything());
    expect(processKill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
    expect(exit).toHaveBeenCalledWith(2);
  });
});
