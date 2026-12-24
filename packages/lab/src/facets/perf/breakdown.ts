/**
 * `vat-lab perf breakdown`: where one run's wall time went, io and parsing in one table.
 *
 * Each repeat runs with vat's io timing and its parse timing on together. The repeat with the median wall
 * is reported whole: medians mixed across repeats would not add up. Each vat process is its own block,
 * because the times of two processes overlap.
 *
 * Three kinds of time, never added together:
 * - MAIN THREAD rows are disjoint (io rows are self time, no parse pass does counted io), so with startup
 *   and idle they add up to the wall. What is left is `unattributedMs`, never clamped: clearly below zero
 *   means something was counted twice.
 * - WAITING rows overlap one another and whatever the main thread did meanwhile. A call awaited outside
 *   vat's io module is in none of them: it shows only as idle.
 * - WORKER rows are other threads' time, and a `worker-job` holds that thread's parse passes and io.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { IO_TIMING_ENV } from '@vibe-agent-toolkit/utils/io';

import type { ReportEnvelope } from '../../envelope/envelope.js';
import { captureDumpReport } from '../../harness/dump-capture.js';
import { type DumpKind, readDumpFiles } from '../../harness/dumps.js';
import { PARSE_DUMP_KIND, PARSE_TIMING_DIR_ENV, type ParseDump, type ParseDumpPass, type ParseThreadDump } from '../../harness/parse-dump.js';
import { facetReportText, ms, noMeasurementLines, share, tally } from '../../harness/render.js';
import type { SpecMeasurement } from '../../harness/repeat.js';
import type { CacheMode, CaptureRequest, LoadReadings } from '../../harness/types.js';

import { IO_TIMING_DUMP_KIND, type IoTimeRow, type IoTimingDump } from './io-timing-dump.js';

/** The report's facet name: not `perf`'s, whose body it does not share, so `perf compare` refuses it. */
export const BREAKDOWN_FACET = 'perf-breakdown';

const DUMP_DIR_PREFIX = 'vat-lab-breakdown-';

/** Each dump's own directory under a repeat's. */
const IO_DIRECTORY = 'io';
const PARSE_DIRECTORY = 'parse';

/**
 * What a parse-tier pass's time is: `blocking` the main thread, `waiting` while it did something else, or a
 * `worker` thread's. A dump naming a pass that is not here is refused, so a new pass is never put in the
 * wrong table, or in none.
 */
export const TIER_PASS_TIME: Readonly<Record<string, 'blocking' | 'waiting' | 'worker'>> = {
  'cache-read-io': 'waiting',
  'cache-read-decode': 'blocking',
  'cache-write': 'waiting',
  'wire-dispatch': 'blocking',
  'wire-roundtrip': 'waiting',
  'wire-attach': 'blocking',
  'worker-job': 'worker',
  'worker-reply': 'worker',
  'reuse-check': 'worker',
  'reuse-collect': 'worker',
  'reuse-retire': 'worker',
};

/** One line of a table that holds time some thread spent. */
export interface BreakdownRow {
  readonly name: string;
  readonly ms: number;
  /** `null` where the line is no call: startup, idle, the rest of a parser. */
  readonly calls: number | null;
}

/** One line of the waiting table. */
export interface WaitingRow {
  readonly name: string;
  /** The time with at least one open; `null` where only the sum was recorded. */
  readonly inFlightMs: number | null;
  readonly summedMs: number;
  readonly calls: number;
  /** Still open when the process ended: in `inFlightMs`, in no sum and no call count. */
  readonly open: number;
}

/** Where one process's time went. */
export interface ProcessBreakdown {
  readonly pid: number;
  readonly role: IoTimingDump['role'];
  readonly wallMs: number;
  /** Largest first; `startup` among them. */
  readonly main: readonly BreakdownRow[];
  readonly idleMs: number;
  /**
   * The least of `idleMs` that no waiting row can explain: what is left if no two recorded waits
   * overlapped. A lower bound, 0 when the recorded waits could cover it all: the parse tier records
   * sums, so how far its waits overlapped is not known.
   */
  readonly idleUnexplainedMs: number;
  /** `wallMs` less idle and every main row. Never clamped. */
  readonly unattributedMs: number;
  /** What reading the clock cost, estimated; already inside the wall. */
  readonly clock: { readonly ms: number; readonly pairs: number };
  readonly waiting: readonly WaitingRow[];
  readonly workers: readonly BreakdownRow[];
}

/** One command's breakdown, or why it has none. */
export interface BreakdownCommand {
  readonly name: string;
  readonly args: readonly string[];
  readonly cache: CacheMode;
  /** Every repeat's wall, in order, as the lab timed it. */
  readonly wallsMs: readonly number[];
  /** Which of them the processes describe, from 1. */
  readonly reported: number | null;
  /** Longest first, so a parent precedes the children it waited for. */
  readonly processes: readonly ProcessBreakdown[];
  readonly failure: string | null;
}

/** The report's body. */
export interface BreakdownBody {
  readonly commands: readonly BreakdownCommand[];
  readonly load: LoadReadings;
}

const sumOf = (rows: readonly { readonly ms: number }[]): number => rows.reduce((sum, row) => sum + row.ms, 0);

const largestFirst = (rows: readonly BreakdownRow[]): BreakdownRow[] => [...rows].sort((a, b) => b.ms - a.ms);

/** Rows of one name added together: a pool's threads each report the same passes. */
function merged(rows: readonly BreakdownRow[]): BreakdownRow[] {
  const byName = new Map<string, BreakdownRow>();
  for (const row of rows) {
    const held = byName.get(row.name);
    byName.set(row.name, held === undefined ? row : { ...held, ms: held.ms + row.ms, calls: held.calls === null ? null : held.calls + (row.calls ?? 0) });
  }
  return largestFirst([...byName.values()]);
}

/** A worker's awaited time under its own name: added to its blocking time, waits would read as time it worked. */
const awaitedRow = (row: BreakdownRow): BreakdownRow => ({ ...row, name: `${row.name} (awaited)` });

const ioRow = ({ op, place, ms: elapsed, calls }: IoTimeRow): BreakdownRow => ({ name: place === 'none' ? op : `${op} at ${place}`, ms: elapsed, calls });

const passRow = ({ pass, elapsedMs, calls }: ParseDumpPass): BreakdownRow => ({ name: pass, ms: elapsedMs, calls });

/** One thread's parser passes, and the rest of each parser's bracket, which is never a row beside its parts. */
function parserRows(thread: ParseThreadDump): BreakdownRow[] {
  return thread.kinds.flatMap(({ kind, passes, total }) => {
    if (total.calls === 0) return [];
    const rows = passes.filter(({ calls }) => calls > 0).map((pass) => ({ ...passRow(pass), name: `${kind} ${pass.pass}` }));
    return [...rows, { name: `rest of ${kind}`, ms: total.elapsedMs - sumOf(rows), calls: null }];
  });
}

/** The parse tier's rows of one kind of time, over `threads`. */
function tierRows(threads: readonly ParseThreadDump[], time: 'blocking' | 'waiting' | 'worker'): BreakdownRow[] {
  return threads.flatMap(({ tier }) => tier.filter(({ pass, calls }) => calls > 0 && TIER_PASS_TIME[pass] === time).map((pass) => passRow(pass)));
}

/** What the main thread waited for: io by operation, then the parse tier's awaited passes. */
function waitingRows({ own }: IoTimingDump, threads: readonly ParseThreadDump[]): WaitingRow[] {
  const awaited = own.rows.filter(({ mode }) => mode === 'async');
  const io = own.inFlight.map(({ op, ms: inFlightMs, open }) => {
    const rows = op === 'all' ? awaited : awaited.filter((row) => row.op === op);
    return { name: op === 'all' ? 'any io' : op, inFlightMs, summedMs: sumOf(rows), calls: rows.reduce((sum, row) => sum + row.calls, 0), open };
  });
  const tier = tierRows(threads, 'waiting').map((row) => ({ name: row.name, inFlightMs: null, summedMs: row.ms, calls: row.calls ?? 0, open: 0 }));
  return [...io, ...tier].sort((a, b) => (b.inFlightMs ?? b.summedMs) - (a.inFlightMs ?? a.summedMs));
}

/** See {@link ProcessBreakdown.idleUnexplainedMs}. Where a row has its time in flight, `any io` already holds it. */
function unexplainedIdle(idleMs: number, waiting: readonly WaitingRow[], anyIoMs: number): number {
  const summed = waiting.filter(({ inFlightMs }) => inFlightMs === null).reduce((sum, row) => sum + row.summedMs, anyIoMs);
  return Math.max(0, idleMs - summed);
}

/**
 * Break one process down.
 *
 * @param io - Its io timing dump
 * @param threads - Its parse dump's threads; none for a process that has no parser loaded
 * @returns Where its time went
 */
function processBreakdown(io: IoTimingDump, threads: readonly ParseThreadDump[]): ProcessBreakdown {
  const own = threads.filter(({ threadId }) => threadId === 0);
  const others = threads.filter(({ threadId }) => threadId !== 0);
  const main = largestFirst([
    { name: 'startup, before io timing began', ms: io.startupMs, calls: null },
    ...io.own.rows.filter(({ mode }) => mode === 'sync').map((row) => ioRow(row)),
    ...own.flatMap((thread) => parserRows(thread)),
    ...tierRows(own, 'blocking'),
  ]);
  const waiting = waitingRows(io, own);
  return {
    pid: io.pid,
    role: io.role,
    wallMs: io.process.wallMs,
    main,
    idleMs: io.idleMs,
    idleUnexplainedMs: unexplainedIdle(io.idleMs, waiting, io.own.inFlight.find(({ op }) => op === 'all')?.ms ?? 0),
    unattributedMs: io.process.wallMs - io.idleMs - sumOf(main),
    clock: { ms: io.clock.pairs * io.clock.pairMs, pairs: io.clock.pairs },
    waiting,
    workers: merged([
      ...io.workers.map((row) => (row.mode === 'sync' ? ioRow(row) : awaitedRow(ioRow(row)))),
      ...others.flatMap((thread) => parserRows(thread)),
      ...tierRows(threads, 'worker'),
      ...tierRows(others, 'blocking'),
      ...tierRows(others, 'waiting').map((row) => awaitedRow(row)),
    ]),
  };
}

const twice = (pids: readonly number[]): number | undefined => pids.find((pid, index) => pids.indexOf(pid) !== index);

/**
 * Pair one repeat's dumps by process and break each process down.
 *
 * Only the `vat` wrapper may have an io dump alone: it loads no parser. Any other process with one dump and
 * not the other would show its missing half as unattributed time, so it is refused.
 *
 * @param io - Every io timing dump of the repeat
 * @param parse - Every parse timing dump of it
 * @returns The processes, longest first, or why there is no breakdown
 */
export function breakdownOf(io: readonly IoTimingDump[], parse: readonly ParseDump[]): ProcessBreakdown[] | string {
  const unknown = parse.flatMap(({ threads }) => threads.flatMap(({ tier }) => tier)).find(({ pass }) => !Object.hasOwn(TIER_PASS_TIME, pass));
  if (unknown !== undefined) return `the parse dump names the pass '${unknown.pass}', which this lab does not know as blocking, waiting or a worker's`;
  const repeated = twice(io.map(({ pid }) => pid)) ?? twice(parse.map(({ pid }) => pid));
  if (repeated !== undefined) return `process ${String(repeated)} wrote two dumps of one kind`;
  if (!io.some(({ role }) => role === 'cli')) return "no 'cli' process wrote an io timing dump, and the CLI is where the work happens";
  const parsedBy = new Map(parse.map((dump) => [dump.pid, dump]));
  const lone = io.find(({ pid, role }) => role === 'cli' && !parsedBy.has(pid));
  if (lone !== undefined) return `process ${String(lone.pid)} wrote an io timing dump and no parse timing dump`;
  const orphan = parse.find(({ pid }) => !io.some((dump) => dump.pid === pid));
  if (orphan !== undefined) return `process ${String(orphan.pid)} wrote a parse timing dump and no io timing dump`;
  return io.map((dump) => processBreakdown(dump, parsedBy.get(dump.pid)?.threads ?? [])).sort((a, b) => b.wallMs - a.wallMs);
}

/** The index of the median wall, the lower middle of an even count: a run that happened, never an average of two. */
export function medianRun(wallsMs: readonly number[]): number {
  const order = wallsMs.map((wall, index) => ({ wall, index })).sort((a, b) => a.wall - b.wall);
  return order[Math.floor((order.length - 1) / 2)]?.index ?? 0;
}

/** Every dump of one kind in a directory, or the refusal without its prefix. */
async function dumpsIn<TDump>(directory: string, kind: DumpKind<TDump>): Promise<readonly TDump[] | string> {
  const read = await readDumpFiles(directory, kind);
  return read.ok ? read.dumps : read.refusal;
}

/**
 * Break one command's median repeat down.
 *
 * @param measurement - Its repeats
 * @param directories - Each repeat's dump directory, in the same order
 * @returns The breakdown of the repeat `reported` names
 */
export async function commandBreakdown(measurement: SpecMeasurement, directories: readonly string[]): Promise<BreakdownCommand> {
  const wallsMs = measurement.results.map(({ wallMs }) => wallMs);
  const base = { name: measurement.spec.name, args: measurement.args, cache: measurement.cache, wallsMs };
  const failed = (failure: string): BreakdownCommand => ({ ...base, reported: null, processes: [], failure });
  if (measurement.failure !== null) return failed(measurement.failure);
  const reported = medianRun(wallsMs);
  const directory = directories[reported];
  if (directory === undefined) return failed('no repeats were requested');
  const io = await dumpsIn(safePath.join(directory, IO_DIRECTORY), IO_TIMING_DUMP_KIND);
  if (typeof io === 'string') return failed(io);
  const parse = await dumpsIn(safePath.join(directory, PARSE_DIRECTORY), PARSE_DUMP_KIND);
  if (typeof parse === 'string') return failed(parse);
  const processes = breakdownOf(io, parse);
  return typeof processes === 'string' ? failed(`REFUSED: ${processes}`) : { ...base, reported: reported + 1, processes, failure: null };
}

/** What one repeat's measured run is given: both timings on, each with its own directory under the repeat's. */
export function breakdownEnv(directory: string): Record<typeof IO_TIMING_ENV | typeof PARSE_TIMING_DIR_ENV, string> {
  return {
    [IO_TIMING_ENV]: safePath.join(directory, IO_DIRECTORY),
    [PARSE_TIMING_DIR_ENV]: safePath.join(directory, PARSE_DIRECTORY),
  };
}

/**
 * Run every command with both timings on and break its median repeat down.
 *
 * @param request - The shared capture request
 * @returns The report
 */
export function captureBreakdown(request: CaptureRequest): Promise<ReportEnvelope<BreakdownBody>> {
  return captureDumpReport(BREAKDOWN_FACET, request, DUMP_DIR_PREFIX, breakdownEnv, commandBreakdown);
}

const NAME_WIDTH = 48;
const FIGURE_WIDTH = 13;

const line = (name: string, ...figures: readonly string[]): string => `    ${name.padEnd(NAME_WIDTH)}${figures.map((figure) => figure.padStart(FIGURE_WIDTH)).join('')}`;

const callsOf = (calls: number | null): string => (calls === null ? '-' : tally(calls));

const waitingLine = ({ name, inFlightMs, summedMs, calls, open }: WaitingRow): string =>
  line(open === 0 ? name : `${name} (${tally(open)} still open)`, inFlightMs === null ? '-' : ms(inFlightMs), ms(summedMs), tally(calls));

function processLines(process: ProcessBreakdown): string[] {
  const { wallMs } = process;
  const mainLine = (name: string, elapsed: number, calls: number | null): string => line(name, ms(elapsed), share(elapsed, wallMs), callsOf(calls));
  return [
    `  ${process.role} process ${String(process.pid)}: wall ${ms(wallMs)}`,
    '',
    line('MAIN THREAD, adds up to the wall', 'time', 'share', 'calls'),
    ...process.main.map((row) => mainLine(row.name, row.ms, row.calls)),
    mainLine('idle, nothing to run', process.idleMs, null),
    mainLine('of idle, at least this has no wait listed', process.idleUnexplainedMs, null),
    mainLine('UNATTRIBUTED', process.unattributedMs, null),
    mainLine(`estimated cost of ${tally(process.clock.pairs)} io clock pairs, included above`, process.clock.ms, null),
    '',
    line('WAITING, overlaps, never added up', 'in flight', 'summed', 'calls'),
    ...(process.waiting.length === 0 ? [line('none recorded')] : process.waiting.map((row) => waitingLine(row))),
    '',
    line('WORKER THREADS, not main-thread wall', 'time', 'calls'),
    ...(process.workers.length === 0 ? [line('none ran')] : process.workers.map((row) => line(row.name, ms(row.ms), callsOf(row.calls)))),
    '',
  ];
}

function commandLines(command: BreakdownCommand): readonly string[] {
  if (command.failure !== null || command.reported === null) return noMeasurementLines(command.name, command.failure ?? 'nothing was measured');
  const walls = command.wallsMs;
  return [
    `${command.name}, ${command.cache}: run ${String(command.reported)} of ${String(walls.length)}, the median wall; range ${ms(Math.min(...walls))} to ${ms(Math.max(...walls))}`,
    ...command.processes.flatMap((process) => processLines(process)),
  ];
}

/**
 * Render a breakdown.
 *
 * @param report - From {@link captureBreakdown}
 * @returns Text for a terminal
 */
export function renderBreakdown(report: ReportEnvelope<BreakdownBody>): string {
  return facetReportText({
    coordinate: report.coordinate,
    load: report.body.load,
    phrasing: { unmeasured: 'read the shares, not the times.', contaminated: 'read the shares, not the times.' },
    legend:
      `Where the time went, one block per vat process. Both timings are on, so this explains ` +
      'a run and does not judge its speed (`perf ab` does). UNATTRIBUTED holds computing, garbage collection, SQLite, console output, modules ' +
      'loaded after startup, and blocking calls made outside vat\'s io module. A call awaited outside it, such as the vat wrapper\'s ' +
      'wait for the CLI, is in no WAITING row and shows only as idle. `io.process.spawns at git` counts vat\'s calls, not processes: one ' +
      'tree snapshot is one call that starts four. Its time is right.',
    blocks: report.body.commands.flatMap((command) => commandLines(command)),
  });
}
