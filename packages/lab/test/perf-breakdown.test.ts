/**
 * `perf breakdown` over written dumps: the main rows and the remainder add up to the wall, waiting and
 * worker time stay out of that sum, and a repeat with half its dumps is refused.
 */

import { afterAll, describe, expect, it } from 'vitest';

import type { ParseDump, ParseDumpPass, ParseThreadDump } from '../src/facets/parse/dump.js';
import { BREAKDOWN_FACET, breakdownOf, type BreakdownBody, captureBreakdown, medianRun, type ProcessBreakdown, renderBreakdown } from '../src/facets/perf/breakdown.js';
import { type IoTimeRow, type IoTimingDump, IoTimingDumpSchema } from '../src/facets/perf/io-timing-dump.js';
import { EMPTY_ARM_ENVIRONMENT } from '../src/harness/arm-env.js';

import { probeSubject } from './capture-fixtures.js';
import { cleanupProbes, probeCaptureDefaults, setupProbe } from './command-probe.js';
import { CLEAN_LOAD, makeReport } from './report-fixtures.js';

afterAll(cleanupProbes);

const PID = 7;

const ioRow = (op: string, mode: 'sync' | 'async', calls: number, ms: number): IoTimeRow => ({ op, place: 'root', mode, calls, ms, longestMs: ms });

/** A 1000 ms CLI process: 100 startup, 50 idle, 200 of sync io, and io it waited for or its workers did. */
function ioDump(over: Partial<IoTimingDump> = {}): IoTimingDump {
  return {
    pid: PID,
    role: 'cli',
    process: { wallMs: 1000, cpuUserMs: 900, cpuSystemMs: 50 },
    startupMs: 100,
    idleMs: 50,
    clockPairMs: 0.5,
    own: {
      rows: [ioRow('io.fs.lstat', 'sync', 8, 200), ioRow('io.fs.reads', 'async', 2, 5000)],
      inFlight: [
        { op: 'all', ms: 400, open: 1 },
        { op: 'io.fs.reads', ms: 400, open: 1 },
      ],
    },
    workers: [ioRow('io.fs.reads', 'sync', 4, 7000)],
    ...over,
  };
}

const pass = (name: string, calls: number, elapsedMs: number): ParseDumpPass => ({ pass: name, calls, elapsedMs });

function thread(threadId: number, tier: readonly ParseDumpPass[], parsed = true): ParseThreadDump {
  return {
    threadId,
    cache: { hits: 0, misses: 0 },
    kinds: [
      {
        kind: 'markdown',
        documents: { count: parsed ? 3 : 0, bytes: 0 },
        total: parsed ? pass('markdown-total', 3, 300) : pass('markdown-total', 0, 0),
        passes: parsed ? [pass('remark-parse', 3, 250), pass('skill-text', 0, 0)] : [],
      },
    ],
    tier,
    reuseHeap: null,
    outputs: null,
  };
}

const TIER = [pass('cache-read-decode', 5, 40), pass('cache-read-io', 5, 6000), pass('worker-job', 3, 8000), pass('wire-attach', 0, 0)];

function parseDump(over: Partial<ParseDump> = {}): ParseDump {
  return { pid: PID, process: { wallMs: 1000, cpuUserMs: 900, cpuSystemMs: 50 }, threads: [thread(0, TIER), thread(1, [])], ...over };
}

/** The processes, where a refusal fails the test. */
function processesOf(io: readonly IoTimingDump[], parse: readonly ParseDump[]): ProcessBreakdown[] {
  const processes = breakdownOf(io, parse);
  if (typeof processes === 'string') throw new Error(processes);
  return processes;
}

function onlyProcess(io: IoTimingDump, parse: ParseDump): ProcessBreakdown {
  const [process, ...others] = processesOf([io], [parse]);
  if (process === undefined || others.length > 0) throw new Error('expected one process');
  return process;
}

describe('one process', () => {
  const process = onlyProcess(ioDump(), parseDump());

  it('ranks the main rows, and they, idle and the remainder add up to the wall', () => {
    expect(process.main).toEqual([
      { name: 'markdown remark-parse', ms: 250, calls: 3 },
      { name: 'io.fs.lstat at root', ms: 200, calls: 8 },
      { name: "startup, before the entry point's first line", ms: 100, calls: null },
      { name: 'rest of markdown', ms: 50, calls: null },
      { name: 'cache-read-decode', ms: 40, calls: 5 },
    ]);
    expect(process.unattributedMs).toBe(1000 - 50 - 640);
  });

  it('keeps what it waited for and what its workers did in tables of their own', () => {
    expect(process.waiting).toEqual([
      { name: 'cache-read-io', inFlightMs: null, summedMs: 6000, calls: 5, open: 0 },
      { name: 'any io', inFlightMs: 400, summedMs: 5000, calls: 2, open: 1 },
      { name: 'io.fs.reads', inFlightMs: 400, summedMs: 5000, calls: 2, open: 1 },
    ]);
    expect(process.workers).toEqual([
      { name: 'worker-job', ms: 8000, calls: 3 },
      { name: 'io.fs.reads at root', ms: 7000, calls: 4 },
      { name: 'markdown remark-parse', ms: 250, calls: 3 },
      { name: 'rest of markdown', ms: 50, calls: null },
    ]);
  });

  it('adds up the same pass on every worker thread', () => {
    const { workers } = onlyProcess(ioDump(), parseDump({ threads: [thread(0, [], false), thread(1, []), thread(2, [])] }));
    expect(workers.find(({ name }) => name === 'markdown remark-parse')).toEqual({ name: 'markdown remark-parse', ms: 500, calls: 6 });
  });

  it('estimates the clock over every call it timed itself, waited for or not', () => {
    expect(process.clock).toEqual({ ms: 5, calls: 10 });
  });

  it('shows a negative remainder: something was counted twice', () => {
    expect(onlyProcess(ioDump({ idleMs: 700 }), parseDump()).unattributedMs).toBe(-340);
  });
});

describe('the dumps of one repeat', () => {
  it('blocks by process, longest first, and lets the wrapper have no parse dump', () => {
    const wrapper = ioDump({ pid: 1, role: 'wrapper', process: { wallMs: 1100, cpuUserMs: 1, cpuSystemMs: 1 } });
    expect(processesOf([ioDump(), wrapper], [parseDump()]).map(({ pid }) => pid)).toEqual([1, PID]);
  });

  it.each([
    ['a CLI process with no parse dump', [ioDump(), ioDump({ pid: 8 })], [parseDump()], /process 8 wrote an io timing dump and no parse/],
    ['a process with no io dump', [ioDump()], [parseDump(), parseDump({ pid: 9 })], /process 9 wrote a parse timing dump and no io/],
    ['no CLI process', [ioDump({ role: 'wrapper' })], [], /no 'cli' process/],
    ['one process twice', [ioDump(), ioDump()], [parseDump()], /process 7 wrote two dumps/],
    ['a pass nobody classified', [ioDump()], [parseDump({ threads: [thread(0, [pass('new-pass', 0, 0)])] })], /'new-pass'/],
  ])('refuses %s', (_case, io, parse, refusal) => {
    expect(breakdownOf(io, parse)).toMatch(refusal);
  });

  it('reads no dump of another shape', () => {
    expect(IoTimingDumpSchema.safeParse(ioDump()).success).toBe(true);
    expect(IoTimingDumpSchema.safeParse({ ...ioDump(), extra: 1 }).success).toBe(false);
  });
});

it.each([
  [[30, 10, 20], 2],
  [[40, 10, 20, 30], 2],
  [[5], 0],
])('reports the run with the median wall of %j', (walls, index) => {
  expect(medianRun(walls)).toBe(index);
});

it('refuses a build that writes no io timing dump', async () => {
  const probe = setupProbe('lab-breakdown-');
  const report = await captureBreakdown({ ...probeCaptureDefaults(probe, probeSubject(probe.cwd, 'probe', 'f'.repeat(64)), '2026-08-09T00:00:00.000Z'), env: EMPTY_ARM_ENVIRONMENT });
  expect(report.facet).toBe(BREAKDOWN_FACET);
  expect(report.body.commands).toHaveLength(1);
  expect(report.body.commands[0]).toMatchObject({ reported: null, processes: [], failure: expect.stringMatching(/^REFUSED: .*io timing dump/) as string });
});

it('prints the three tables, the remainder always', () => {
  const body: BreakdownBody = {
    commands: [
      { name: 'validate', args: ['validate'], cache: 'warm', wallsMs: [1300, 1010, 1100], reported: 3, processes: processesOf([ioDump({ idleMs: 700 }), ioDump({ pid: 1, role: 'wrapper', workers: [] })], [parseDump()]), failure: null },
      { name: 'audit', args: ['audit'], cache: 'warm', wallsMs: [], reported: null, processes: [], failure: 'REFUSED: no dumps' },
    ],
    load: CLEAN_LOAD,
  };
  const lines = renderBreakdown({ ...makeReport({ facet: BREAKDOWN_FACET }), body })
    .split('\n')
    .map((each) => each.trim().replaceAll(/ {2,}/g, ' | '));
  expect(lines).toEqual(
    expect.arrayContaining([
      'validate, warm: run 3 of 3, the median wall; range 1010.0ms to 1300.0ms',
      'MAIN THREAD, adds up to the wall | time | share | calls',
      'markdown remark-parse | 250.0ms | 25.0% | 3',
      'UNATTRIBUTED | -340.0ms | -34.0% | -',
      'WAITING, overlaps, never added up | in flight | summed | calls',
      'cache-read-io | - | 6000.0ms | 5',
      'any io (1 still open) | 400.0ms | 5000.0ms | 2',
      'WORKER THREADS, not main-thread wall | time | calls',
      'none ran',
    ]),
  );
  expect(lines.join('\n')).toContain('REFUSED: no dumps');
});
