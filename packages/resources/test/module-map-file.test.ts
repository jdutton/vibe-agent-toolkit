/** One file through its maps: what each made of it, whose doing a failure is, and what VAT says of it. */

import vm from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import { type ModuleJob, MAPS_A_FILE, type RunModuleJob } from '../src/modules/jobs.js';
import { loadMap, type LoadedMap } from '../src/modules/load-map.js';
import { mapFile, type MapOutcome } from '../src/modules/map-file.js';
import type { ReadTree } from '../src/modules/read-tree.js';
import { runProgramJob } from '../src/modules/run-program.js';
import { DEFAULT_PARSE_LIMITS, ParseLimitError, ParseWorkerDiedError } from '../src/parse-limits.js';
import { readDataTree } from '../src/projection/data-extractor.js';

import { answering, dataAnswering, ENTRY, factsOf, filesOf, jobsHere, loadedAs, programOf, withLateFailures } from './helpers/map-modules.js';

const loaded = (source: string): Promise<LoadedMap<'raw'>> => loadedAs('raw', source);
const map = async (maps: readonly LoadedMap<'raw'>[], text = 'SECRET', runJob = jobsHere(), keepPrinted = false): Promise<readonly MapOutcome[]> =>
  mapFile(runJob, maps, { kind: 'raw', text, byteLength: Buffer.byteLength(text) }, { keepPrinted });
const failed = (state: string, code: string, message: string, rest: object = {}): object => ({ state, code, message, at: null, thrown: null, printed: [], ...rest });

const LENGTH = await loaded(answering('return text.length;'));
const STOPPING = await loaded(answering('return 0;'));
const FACTS = factsOf('6');
const DATA_LENGTH = await loadedAs('json', dataAnswering('String(file.text.length)', ['json']));
const DATA_STOPPING = await loadedAs('json', dataAnswering("'stops'", ['json']));

describe('a file through its maps', () => {
  it('is one job, however many read it', async () => {
    const jobs: ModuleJob[] = [];
    expect(await map([LENGTH, LENGTH], undefined, jobsHere((job) => { jobs.push(job); }))).toStrictEqual([FACTS, FACTS]);
    expect(jobs).toHaveLength(1);
  });

  it('is parsed once, however many read it as data', async () => {
    const parsed: string[] = [];
    const readTree: ReadTree = (job) => {
      if (job.task !== 'data') throw new Error(job.task);
      parsed.push(`${job.kind} ${job.content}`);
      return readDataTree(job.content, job.kind, DEFAULT_PARSE_LIMITS);
    };
    const programs = [DATA_LENGTH, DATA_STOPPING].map(({ program }) => program);
    const answers = await runProgramJob({ task: 'data', kind: 'json', programs, content: '[1]', keepPrinted: false }, DEFAULT_PARSE_LIMITS, () => Promise.resolve([]), readTree);
    expect(answers).toMatchObject([{ outcome: 'rows' }, { outcome: 'rows' }]);
    expect(parsed).toEqual(['json [1]']);
  });

  it('is no job when none do', async () => {
    const jobs: ModuleJob[] = [];
    expect(await map([], undefined, jobsHere((job) => { jobs.push(job); }))).toStrictEqual([]);
    expect(jobs).toStrictEqual([]);
  });

  it('gives what they printed only when asked', async () => {
    const prints = await loaded(answering("console.log('a'); return 6;"));
    expect(await map([prints])).toStrictEqual([FACTS]);
    expect(await map([prints], undefined, undefined, true)).toStrictEqual([{ ...FACTS, printed: ['a'] }]);
  });
});

it('only a job that maps a file is counted as one', () => {
  expect(Object.entries(MAPS_A_FILE).filter(([, maps]) => maps).map(([task]) => task)).toStrictEqual(['raw', 'data', 'ts', 'markdown']);
});

describe('an open program', () => {
  /** How many contexts mapping `maps` over two files opens, on top of any opened before. */
  const opened = async (maps: readonly LoadedMap<'raw'>[]): Promise<number> => {
    const spy = vi.spyOn(vm, 'createContext');
    try {
      await map(maps, 'one');
      await map(maps, 'two');
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };
  const some = (count: number, name: string): Promise<LoadedMap<'raw'>[]> => Promise.all(Array.from({ length: count }, (_, index) => loaded(answering(`return '${name}${String(index)}';`))));

  it('maps every file: one context for each map, however many there are', async () => {
    expect(await opened(await some(40, 'many'))).toBe(40);
  });
});

it('shows a terminal nothing it would act on, in what a map says as it throws', async () => {
  expect(await map([await loaded(answering(String.raw`throw new Error('\u001b[2J\u0007 gone');`))])).toMatchObject([{ message: 'tools/rule.ts:2: It threw an error', thrown: String.raw`Error: \u001b[2J\u0007 gone` }]);
});

describe('what a promise of a map throws once the map has returned', () => {
  const mapped = async (...bodies: string[]): Promise<readonly MapOutcome[]> => {
    const maps = await Promise.all(bodies.map((body) => loaded(answering(body))));
    return withLateFailures((next) => map(maps, undefined, jobsHere(undefined, next)));
  };
  const fails = (reason: string): string => `const late = async (e) => { await null; throw new Error(e); }; late('${reason}');`;

  it('fails the file as a throw does', async () => {
    expect(await mapped(`${fails('late')} return 6;`)).toStrictEqual([failed('defective', 'MAP_FAILED', 'tools/rule.ts:2: It threw an error', { at: { path: ENTRY, line: 2 }, thrown: 'Error: late' })]);
  });

  it('is a full stack if it says so', async () => {
    expect(await mapped('const deep = () => deep() + 1; const late = async () => { await null; deep(); }; late(); return 6;')).toStrictEqual([failed('refused', 'PARSE_LIMIT_EXCEEDED', 'The map ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once')]);
  });

  it("is one map's failure, never another's of the same job", async () => {
    expect(await mapped(`${fails('A late')} throw new Error('A');`, "const quiet = async () => {}; quiet(); return 'B';", `${fails('C late')} return 'C';`))
      .toMatchObject([{ thrown: 'Error: A' }, { rows: { answers: [{ value: 'B' }] } }, { thrown: 'Error: C late' }]);
  });
});

/** Fails a promise with an error that, as VAT reads its message, prints, fails another and leaves one to print later. */
const ODD = "class Odd extends Error { get message() { console.log('x'.repeat(70000)); note(); (async () => { await null; console.log('leaked'); })(); return 'odd'; } } const note = async () => { throw new Error('about ' + text); }; if (text === 'a') (async () => { throw new Odd(); })();";

describe('what a promise throws as VAT reads what another threw', () => {
  type Run = (maps: readonly LoadedMap<'raw'>[], text: string) => Promise<readonly MapOutcome[]>;
  const inTurn = async <Answer>(steps: (run: Run, runJob: RunModuleJob) => Promise<Answer>): Promise<Answer> => withLateFailures((next) => {
    const runJob = jobsHere(undefined, next);
    return steps((maps, text) => map(maps, text, runJob, true), runJob);
  });
  const odd = loaded(answering(`${ODD} console.log('mine'); return 'fine';`));
  const own = failed('defective', 'MAP_FAILED', 'tools/rule.ts:2: It threw an error', { at: { path: ENTRY, line: 2 }, thrown: 'Error: odd', printed: ['mine'] });
  const fine = factsOf('fine', ['mine']);
  const helped = loaded(answering('(async () => 1)(); return 1;'));
  const ONE = factsOf('1');

  it('is not the failure of the next map of its file', async () => {
    expect(await inTurn(async (run) => run([await odd, await helped], 'a'))).toStrictEqual([own, ONE]);
  });

  it('is not the failure of another map on the next file', async () => {
    expect(await inTurn(async (run) => [...await run([await odd], 'a'), ...await run([await helped], 'b')])).toStrictEqual([own, ONE]);
  });

  it.each([['a', 'b'], ['b', 'a']])('is not the failure of its own map on the next file, in the order %s, %s', async (...texts) => {
    const outcomes = await inTurn(async (run) => [...await run([await odd], texts[0] as string), ...await run([await odd], texts[1] as string)]);
    expect(outcomes).toStrictEqual(texts.map((text) => (text === 'a' ? own : fine)));
  });

  it('is not the failure of a module that loads next', async () => {
    expect(await inTurn(async (run, runJob) => {
      await run([await odd], 'a');
      return loadMap({ files: filesOf({ [ENTRY]: answering('return 2;', '(async () => 1)();') }), runJob }, { module: ENTRY, parameters: {} });
    })).toMatchObject({ ok: true });
  });

  it.each<readonly [string, number, string, Readonly<Record<string, string>>]>([
    ['has no `async`', 0, answering('return 1;'), {}],
    ['has it', 1, answering('(async () => 1)(); return 1;'), {}],
    ['imports what has it', 1, answering('return one();', "import { one } from './one.ts';"), { 'one.ts': 'export const one = () => { (async () => 1)(); return 1; };' }],
  ])('is waited for after a program that %s: %i', async (_what, waits, source, others) => {
    const late = vi.fn(() => Promise.resolve([]));
    expect(await jobsHere(undefined, late)({ task: 'raw', programs: [programOf(source, others)], content: 'SECRET', keepPrinted: false }, 6)).toMatchObject([{ outcome: 'rows' }]);
    expect(late).toHaveBeenCalledTimes(waits);
  });
});

it.each(['Array.fromAsync', String.raw`Array['from\u0041sync']`])("%s, which makes a promise without `async`, is not there: using it is the language's own error", async (spelled) => {
  expect(await map([await loaded(answering(`${spelled}([1], () => { throw new Error('late'); }); return 1;`))])).toStrictEqual([failed('defective', 'MAP_FAILED', 'tools/rule.ts:2: It threw an error', { at: { path: ENTRY, line: 2 }, thrown: 'TypeError: Array.fromAsync is not a function' })]);
});

describe("a failure of one map leaves the next one's rows alone", () => {
  it.each<readonly [string, string, object]>([
    ['a throw', answering('\nthrow new Error(text);'), failed('defective', 'MAP_FAILED', 'tools/rule.ts:3: It threw an error', { at: { path: ENTRY, line: 3 }, thrown: 'Error: SECRET' })],
    ['a promise', answering('return 1;').replace('map: (', 'map: async ('), failed('defective', 'MAP_FAILED', 'It returned a promise: a map is synchronous')],
    ['a revoked proxy thrown', answering('const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); throw proxy;'), failed('defective', 'MAP_FAILED', 'It threw a value that is no `Error`, so VAT cannot tell its line')],
    ['a list with an iterator of its own', answering('return 1;').replace('[{ value: String(answer(text)) }]', "new (class extends Array { *[Symbol.iterator]() { for (;;) yield { value: '' }; } })(1).fill({ value: 'one' })"), factsOf('one')],
    ['a bad row', answering(String.raw`return text + '\0';`), failed('defective', 'MAP_FAILED', 'The returned `answers[0].value` holds a NUL, which SQLite would cut the text at')],
    ['a copy of the file', answering("return 'x'.repeat(400);"), failed('defective', 'PARSE_LIMIT_EXCEEDED', 'It returned 400 bytes of free text, more than the 259 it may for this file: half of the file and 256')],
    ['a list that lies about its length', answering('return 1;').replace('[{ value: String(answer(text)) }]', "new Proxy([], { get: (list, key) => (key === 'length' ? Infinity : list[key]) })"), failed('defective', 'MAP_FAILED', expect.stringContaining('answers') as string)],
    ['too many rows', answering('return 1;').replace('[{ value: String(answer(text)) }]', "Array(16385).fill({ value: '' })"), failed('defective', 'PARSE_LIMIT_EXCEEDED', 'The map returned 16385 rows, and may return at most 16384: return fewer, or give one of its tables (a search has one for each pattern) a map of its own')],
    ['a full stack', answering('const f = () => f() + 1; return f();'), failed('refused', 'PARSE_LIMIT_EXCEEDED', 'The map ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once')],
  ])('%s', async (_what, source, outcome) => {
    expect(await map([await loaded(source), LENGTH])).toStrictEqual([outcome, FACTS]);
  });
});

it('is refused past the bytes of rows it may return', async () => {
  const wide = await loaded(answering('return 1;').replace(JSON.stringify({ type: 'text', max: 1024 }), "{ type: 'text', oneOf: ['x'.repeat(50)] }").replace('String(answer(text))', "'x'.repeat(50)"));
  const runJob = jobsHere(undefined, undefined, { outputBytes: 60 });
  expect(await map([wide, LENGTH], undefined, runJob)).toStrictEqual([failed('defective', 'PARSE_LIMIT_EXCEEDED', 'The map returned 76 bytes of rows, and may return at most 60'), FACTS]);
});

it('is copied no further than the caps, however much there is', async () => {
  const many = await loaded(answering('return 1;').replace('[{ value: String(answer(text)) }]', "Array(50).fill({ get value() { console.log('read'); return 'x'.repeat(100); } })"));
  const past = (message: string, printed: readonly string[]): object => failed('defective', 'PARSE_LIMIT_EXCEEDED', message, { printed });
  // At the least 109 bytes a row: the tenth is past 1000.
  expect(await map([many], undefined, jobsHere(undefined, undefined, { outputBytes: 1000 }), true)).toStrictEqual([past('The map returned more than 1000 bytes of rows', Array(10).fill('read'))]);
  expect(await map([many], undefined, jobsHere(undefined, undefined, { outputRows: 49 }), true)).toStrictEqual([past('The map returned 50 rows, and may return at most 49: return fewer, or give one of its tables (a search has one for each pattern) a map of its own', [])]);
});

it('is copied no further than the caps, though it asks about a name as it is copied', async () => {
  const text = 'const a = 1; a;';
  const asking = dataAnswering("(console.log(file.globalStatus(file.tree.statements[1].expression)), 'x'.repeat(100))", ['ts']);
  const many = await loadedAs('ts', asking.replace('[{ value: ', 'Array(50).fill({ get value() { return ').replace(' }] }) });', '; } }) }) });'));
  const outcomes = await mapFile(jobsHere(undefined, undefined, { outputBytes: 1000 }), [many], { kind: 'ts', text, byteLength: text.length }, { keepPrinted: true });
  expect(outcomes).toStrictEqual([failed('defective', 'PARSE_LIMIT_EXCEEDED', 'The map returned more than 1000 bytes of rows', { printed: Array(10).fill('hidden') })]);
  expect(await mapFile(jobsHere(undefined, undefined, { outputRows: 49 }), [many], { kind: 'ts', text, byteLength: text.length }, { keepPrinted: false }))
    .toMatchObject([{ state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringContaining('returned 50 rows, and may return at most 49') }]);
});

it('a file named as a script that is no text, as a video is, has no rows', async () => {
  const outcomes = await mapFile(jobsHere(), [await loadedAs('ts', dataAnswering("'read'", ['ts']))], { kind: 'ts', text: 'G\0\0\0', byteLength: 4 }, { keepPrinted: false });
  expect(outcomes).toMatchObject([{ state: 'defective', code: 'BLOB_NOT_TEXT' }]);
});

describe('a job that is stopped', () => {
  const stops = new Set([STOPPING, DATA_STOPPING].map(({ program: { id } }) => id));
  /** Stops every job that holds one of {@link stops}, as a pool stops the job of a map that never returns. */
  const stopping = (error: Error, jobs: number[] = []): RunModuleJob => {
    const here = jobsHere();
    return (job, byteLength) => {
      if (job.task !== 'raw' && job.task !== 'data') return here(job, byteLength);
      jobs.push(job.programs.length);
      return job.programs.some(({ id }) => stops.has(id)) ? Promise.reject(error) : here(job, byteLength);
    };
  };

  it.each([
    ['time', new ParseLimitError('timeMs', 5), 'PARSE_LIMIT_EXCEEDED', 'The map ran longer than 0.005 s'],
    ['heap', new ParseLimitError('heapMb', 5), 'PARSE_LIMIT_EXCEEDED', 'The map used more than 5 MiB of memory'],
    ['its thread', new ParseWorkerDiedError({ cause: new Error('/Users/host/secret') }), 'PARSE_WORKER_DIED', 'The thread that mapped it died'],
  ])('by %s is run again a map at a time, so only the one that stopped it is refused', async (_what, error, code, message) => {
    const jobs: number[] = [];
    expect(await map([LENGTH, STOPPING, LENGTH], undefined, stopping(error, jobs))).toStrictEqual([FACTS, failed('refused', code, message), FACTS]);
    expect(jobs).toStrictEqual([3, 1, 1, 1]);
  });

  it.each([
    ['timeMs', 'Reading the file or mapping it ran longer than 0.005 s'],
    ['heapMb', 'Reading the file or mapping it used more than 5 MiB of memory'],
    ['stackMb', 'Reading the file or mapping it ran out of its 5 MiB of stack'],
    ['loadMs', 'The map had no thread ready to run it within 0.005 s'],
    ['inputBytes', 'The file is larger than the 5 bytes VAT reads'],
  ] as const)('for a file it reads as data may have been stopped by that: %s', async (limit, message) => {
    const file = { kind: 'json', text: '[1, 2]', byteLength: 6 } as const;
    const outcomes = await mapFile(stopping(new ParseLimitError(limit, 5)), [DATA_LENGTH, DATA_STOPPING], file, { keepPrinted: false });
    expect(outcomes[1]).toMatchObject({ code: 'PARSE_LIMIT_EXCEEDED', message });
    // What every map of the file would meet again stops them all.
    expect(outcomes[0]).toStrictEqual(limit === 'inputBytes' || limit === 'stackMb' ? outcomes[1] : FACTS);
  });

  it('by its stack is not run again, because it overflowed as the file was read', async () => {
    const jobs: number[] = [];
    await mapFile(stopping(new ParseLimitError('stackMb', 5), jobs), [DATA_LENGTH, DATA_STOPPING], { kind: 'json', text: '[1, 2]', byteLength: 6 }, { keepPrinted: false });
    expect(jobs).toStrictEqual([2]);
  });

  it('for a script may have been stopped as TypeScript read it', async () => {
    const maps = await Promise.all(["'stops'", 'String(file.text.length)'].map((body) => loadedAs('ts', dataAnswering(body, ['ts']))));
    const jobs: string[] = [];
    const runJob: RunModuleJob = (job) => {
      jobs.push(job.task);
      return Promise.reject(new ParseLimitError('timeMs', 5));
    };
    expect(await mapFile(runJob, maps, { kind: 'ts', text: 'a;', byteLength: 2 }, { keepPrinted: false })).toMatchObject(maps.map(() => ({ message: 'Reading the file or mapping it ran longer than 0.005 s' })));
    expect(jobs).toStrictEqual(['ts', 'ts', 'ts']);
  });

  it('is not run again when it held one map', async () => {
    const jobs: number[] = [];
    expect(await map([STOPPING], undefined, stopping(new ParseLimitError('timeMs', 5), jobs))).toMatchObject([{ state: 'refused' }]);
    expect(jobs).toStrictEqual([1]);
  });

  it("is every map's failure, and no second job, when the file is too large", async () => {
    const jobs: number[] = [];
    const error = new ParseLimitError('inputBytes', 5, 6);
    expect(await map([STOPPING, LENGTH], undefined, stopping(error, jobs))).toStrictEqual(Array(2).fill(failed('defective', 'PARSE_LIMIT_EXCEEDED', 'The file is larger than the 5 bytes VAT reads')));
    expect(jobs).toStrictEqual([2]);
  });

  it('by a fault of VAT stays an error', async () => {
    await expect(map([STOPPING], undefined, stopping(new Error('broken install')))).rejects.toThrow('broken install');
  });
});
