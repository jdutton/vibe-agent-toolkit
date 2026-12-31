/**
 * The progress log `vat resources check` writes so that a run KILLED from
 * outside can still be reported.
 *
 * ## Why a file, and why a parser that expects damage
 *
 * The whole point of the log is that it survives `SIGKILL`. Nothing in-process
 * can stop a statement blocked in synchronous `node:sqlite` — the event loop is
 * not running, so no handler, no `worker.terminate()` and no `process.exit()`
 * can be scheduled — so the supervisor's only lever is an external signal, and a
 * signal lands wherever it lands. The child can therefore be cut off in the
 * middle of an append, and the parent's reader must treat a half-line
 * as ordinary rather than as a crash.
 *
 * ## What each case here would let through if it were missing
 *
 * A reader that threw on the truncated tail turns a bounded failure back into a
 * useless one — the operator would get a stack trace instead of the name of the
 * rule that hung. A reader that GUESSED at a malformed line would publish a cost
 * record nobody measured. Both are worse than the hang, because both look like
 * reports.
 */

import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import {
  createProgressWriter,
  endWhenSupervisorGone,
  letSupervisorLossSurface,
  parseProgressLog,
  reducesOf,
  rowsWatchOf,
  unitInFlight,
  type ProgressEntry,
} from '../../src/commands/resources/check-progress.js';
import { cleanupTestTempDir, createTestTempDir } from '../system/test-common.js';

/** The population line a real run writes the instant its projection is ready. */
const POPULATION: ProgressEntry = {
  kind: 'population',
  population: 'derived',
  lensPopulation: 'derived',
  populationMs: 1234.5,
  lensMs: 12.5,
  lensesEvaluated: ['authored-link'],
  membersEnumerated: 12,
};

/**
 * The line written immediately before the population's: the files the population did not admit.
 * A finding, not an empty list, so a parser that dropped the line would be seen to.
 */
const NOT_ADMITTED: ProgressEntry = {
  kind: 'not-admitted',
  findings: [{
    code: 'RESOURCE_PARSE_LIMIT_EXCEEDED',
    severity: 'warning',
    message: "'docs/deep.md' was enumerated but its parse was stopped at its stackMb limit (1 MiB), so no check saw its rows.",
    location: 'docs/deep.md',
  }],
};

/** The line the child writes the moment it has booted, before any work. */
const STARTED: ProgressEntry = { kind: 'started' };

/** One complete check: the `start` that precedes the statement and its cost. */
const FIRST_START: ProgressEntry = { kind: 'start', name: 'no-markdown' };
const FIRST_COST: ProgressEntry = { kind: 'check', name: 'no-markdown', durationMs: 3.5, rows: 2 };
const SECOND_START: ProgressEntry = { kind: 'start', name: 'no-orphans' };

/** Serialize entries the way the writer does, so a case can hand-damage the tail. */
function logOf(...entries: readonly ProgressEntry[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
}

describe('parseProgressLog', () => {
  it('reads the entries a completed unit wrote, in order', () => {
    const entries = parseProgressLog(logOf(NOT_ADMITTED, POPULATION, FIRST_START, FIRST_COST));

    expect(entries).toStrictEqual([NOT_ADMITTED, POPULATION, FIRST_START, FIRST_COST]);
  });

  it('drops a population line still carrying the not-admitted findings it used to hold', () => {
    // The findings moved to their own line, which `query` shares. A writer that kept them on the
    // population line must not half-parse: the strict schema drops the line, and the control
    // proves the same line parses without the stray field.
    const stale = { ...POPULATION, notAdmitted: [] };

    expect(parseProgressLog(`${JSON.stringify(stale)}\n`)).toStrictEqual([]);
    expect(parseProgressLog(logOf(POPULATION))).toStrictEqual([POPULATION]);
  });

  it('drops a TRUNCATED final line instead of throwing', () => {
    // 🔑 The case the whole design turns on. SIGKILL can land mid-`write`, so
    // the last line is routinely half a JSON object. Throwing here would replace
    // the report with a crash exactly when the report is the only thing the
    // operator gets.
    const damaged = `${logOf(POPULATION, FIRST_START)}{"kind":"check","name":"no-`;

    const entries = parseProgressLog(damaged);

    expect(entries).toStrictEqual([POPULATION, FIRST_START]);
  });

  it('drops a line that parses as JSON but is not a known entry', () => {
    // Dropped, never guessed at: a cost record the log did not actually contain
    // is a measurement nobody took, published beside ones somebody did.
    const entries = parseProgressLog(
      `${logOf(POPULATION)}{"kind":"check","name":"x"}\n{"kind":"nope"}\n`,
    );

    expect(entries).toStrictEqual([POPULATION]);
  });

  it('refuses a line carrying a field the entry does not declare', () => {
    // `.strict()`, so an entry shape that moved cannot half-parse. The npm
    // package version is this project's only contract; the schema is what
    // decides whether a line is readable.
    const entries = parseProgressLog('{"kind":"start","name":"a","extra":1}\n');

    expect(entries).toStrictEqual([]);
  });

  // `examined` is a count, as the published cost record states it: a log can never rebuild one
  // the completed document's schema would refuse.
  it.each([['a negative', -1], ['a fractional', 1.5]])('refuses a check line whose examined count is %s number', (_what, examined) => {
    const line = JSON.stringify({ kind: 'check', name: 'x', durationMs: 1, rows: 0, examined });

    expect(parseProgressLog(`${line}\n`)).toStrictEqual([]);
  });

  it('reads an empty log as no entries', () => {
    expect(parseProgressLog('')).toStrictEqual([]);
  });
});

describe('unitInFlight', () => {
  it('names the last check that started and never finished', () => {
    const inFlight = unitInFlight([POPULATION, FIRST_START, FIRST_COST, SECOND_START]);

    expect(inFlight).toStrictEqual({ kind: 'check', name: 'no-orphans' });
  });

  it('reports the POPULATION when the child booted and no population line arrived', () => {
    // 🔑 There is no projection, so the caller publishes its population fields
    // as null rather than inventing an extent.
    expect(unitInFlight([STARTED])).toStrictEqual({ kind: 'population' });
  });

  it('reports STARTUP when the child never said it had booted', () => {
    // 🔑 Its own unit: Node and the CLI were still loading, nothing had touched
    // the tree, and the remedy is not "size the budget against your population".
    expect(unitInFlight([])).toStrictEqual({ kind: 'startup' });
  });

  it('keys each sentinel on ITS OWN line, not on an empty log', () => {
    // Synthetic logs — a real run cannot start a check before it boots or
    // populates — and that is the point: they pin the DISCRIMINATORS. The
    // cheaper implementation (`entries.length === 0`) passes the cases above and
    // fails here, and it is wrong for the reason that matters: "no projection"
    // is a claim about the population line and "not booted" is a claim about the
    // started line, and an empty log is only one way to arrive at either.
    expect(unitInFlight([STARTED, FIRST_START])).toStrictEqual({ kind: 'population' });
    expect(unitInFlight([FIRST_START])).toStrictEqual({ kind: 'startup' });
  });

  it('reports no unit in flight when every started check also completed', () => {
    const inFlight = unitInFlight([POPULATION, FIRST_START, FIRST_COST]);

    expect(inFlight).toStrictEqual({ kind: 'idle' });
  });
});

describe('createProgressWriter', () => {
  it('appends each entry as its own line, flushed before the next unit begins', () => {
    // 🪤 The flush is the property, not the format. A buffered writer would hold
    // the line that names the hung rule in memory, where SIGKILL destroys it —
    // so the file is read back BETWEEN writes, which is exactly what the
    // supervisor does.
    const dir = createTestTempDir('vat-check-progress-');
    try {
      const path = `${dir}/progress.jsonl`;
      const write = createProgressWriter({ progressLog: path });

      write(POPULATION);
      const afterFirst = readFileSync(path, 'utf-8');
      write(FIRST_START);
      const afterSecond = readFileSync(path, 'utf-8');

      expect(parseProgressLog(afterFirst)).toStrictEqual([POPULATION]);
      expect(parseProgressLog(afterSecond)).toStrictEqual([POPULATION, FIRST_START]);
    } finally {
      cleanupTestTempDir(dir);
    }
  });
});

/** The supervisor pid the listener names. */
const SUPERVISOR_PID = 4242;

/** A stream this test owns, in the place of this process's own standard input. */
function standInForStdin(): PassThrough {
  const stdin = new PassThrough();
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  return stdin;
}

/** Install the supervisor-gone listener on a stream this test owns, with `process.exit` and stderr captured. */
function listen(): { stdin: PassThrough; exit: MockInstance; stderr: MockInstance } {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdin = standInForStdin();
  endWhenSupervisorGone('resources check', SUPERVISOR_PID);
  return { stdin, exit, stderr };
}

describe('the reduces of a run in its log', () => {
  const RAN = { state: 'ran', rowsIn: 3, rowsOut: 2, ms: 41 } as const;

  it('each open a unit and close it, one that gave no rows too', () => {
    const directory = createTestTempDir('vat-check-reduces-');
    try {
      const progressLog = `${directory}/progress.jsonl`;
      const watch = rowsWatchOf({ progressLog });
      watch.moduleEnds('It is no map.');
      watch.moduleEnds('It is no reduce.');
      watch.reduceStarts('all_words');
      watch.reduceEnds('all_words', RAN);
      watch.reduceStarts('all_loops');
      watch.reduceEnds('all_loops', { refusal: 'CONFIG_INVALID', refused: 'It is no reduce.' });
      watch.reduceStarts('all_last');
      // One that did not load is refused as its module ends and again as it would run, and told once.
      const refused = ['It is no map.', 'It is no reduce.'];
      const entries = [STARTED, POPULATION, ...parseProgressLog(readFileSync(progressLog, 'utf-8'))];

      expect(entries).toHaveLength(9);
      expect(entries.map((_, at) => unitInFlight(entries.slice(0, at + 1)))).toEqual([{ kind: 'population' }, { kind: 'idle' }, { kind: 'idle' }, { kind: 'idle' }, { kind: 'reduce', name: 'all_words', refused }, { kind: 'idle' }, { kind: 'reduce', name: 'all_loops', refused }, { kind: 'idle' }, { kind: 'reduce', name: 'all_last', refused }]);
      expect(reducesOf(entries)).toEqual({ all_words: RAN });
    } finally {
      cleanupTestTempDir(directory);
    }
  });
});

describe('the modules of a run in its log', () => {
  it('each open a unit as they load and close it, before the population and within it', () => {
    const directory = createTestTempDir('vat-check-modules-');
    try {
      const progressLog = `${directory}/progress.jsonl`;
      const watch = rowsWatchOf({ progressLog });
      watch.moduleStarts('maps', 'all_words');
      watch.moduleEnds('It is no map.');
      watch.moduleStarts('reduces', 'all_loops');
      watch.madeRows();
      const entries = [STARTED, ...parseProgressLog(readFileSync(progressLog, 'utf-8'))];

      const reduce = { kind: 'module', of: 'reduces', name: 'all_loops', refused: ['It is no map.'] };
      expect(entries.map((_, at) => unitInFlight(entries.slice(0, at + 1)))).toEqual([{ kind: 'population' }, { kind: 'module', of: 'maps', name: 'all_words', refused: [] }, { kind: 'population' }, reduce, reduce]);
      expect(unitInFlight([...entries, POPULATION])).toEqual({ kind: 'idle' });
    } finally {
      cleanupTestTempDir(directory);
    }
  });
});

describe('rowsWatchOf', () => {
  it('reports each file computed again on a line of its own, and leaves the population in flight', () => {
    const directory = createTestTempDir('vat-check-recompute-');
    try {
      const progressLog = `${directory}/progress.jsonl`;
      const watch = rowsWatchOf({ progressLog });

      watch.madeRows();
      watch.madeRows();

      const entries = parseProgressLog(readFileSync(progressLog, 'utf-8'));
      expect(entries).toEqual([{ kind: 'madeRows' }, { kind: 'madeRows' }]);
      expect(unitInFlight([{ kind: 'started' }, ...entries])).toEqual(unitInFlight([{ kind: 'started' }]));
      expect(watch.directory, 'the directory the supervisor removes').toBe(directory);
    } finally {
      cleanupTestTempDir(directory);
    }
  });
});

describe('endWhenSupervisorGone', () => {
  // 🚨 A supervisor killed where none of its code runs (SIGKILL, an OOM killer, a Windows
  // TerminateProcess) cannot take its child down. The OS closes the stdin pipe the supervisor held,
  // and the child must end itself on that end-of-file rather than run on unbounded.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing while the supervisor holds the pipe open', async () => {
    const { exit, stderr } = listen();

    await new Promise((resolve) => setImmediate(resolve));

    expect(exit).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([
    ['its end of the pipe closes (end-of-file)', (stdin: PassThrough) => stdin.end()],
    ['the pipe breaks (a read error)', (stdin: PassThrough) => stdin.destroy(new Error('EPIPE'))],
  ])('ends the child — exit 2, one stderr line naming the supervisor — when %s', async (_label, sever) => {
    const { stdin, exit, stderr } = listen();

    sever(stdin);
    await new Promise((resolve) => setImmediate(resolve));

    expect(exit.mock.calls).toStrictEqual([[2]]);
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0])).toContain(`pid ${String(SUPERVISOR_PID)}`);
  });

  it('names the query, never a check, when the supervised run is `vat resources query --budget`', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdin = standInForStdin();
    endWhenSupervisorGone('resources query', SUPERVISOR_PID);

    stdin.end();
    await new Promise((resolve) => setImmediate(resolve));

    expect(exit.mock.calls).toStrictEqual([[2]]);
    const line = String(stderr.mock.calls[0]?.[0]);
    expect(line).toMatch(/^vat resources query: /);
    expect(line).toContain(`pid ${String(SUPERVISOR_PID)}`);
    expect(line).not.toMatch(/\bchecks?\b/i);
  });
});

describe('letSupervisorLossSurface', () => {
  // The child's synchronous check loop holds the thread; an end-of-file pending meanwhile must be
  // read — and end the child — before it publishes. Its system proof is
  // `checks-supervisor-orphan-loop.system.test.ts`; this pins that it crosses event-loop turns.
  it('resolves only after the event loop has turned twice', async () => {
    const turns: string[] = [];
    setImmediate(() => turns.push('first'));
    setImmediate(() => setImmediate(() => turns.push('second')));

    await letSupervisorLossSurface();

    expect(turns).toStrictEqual(['first', 'second']);
  });
});
