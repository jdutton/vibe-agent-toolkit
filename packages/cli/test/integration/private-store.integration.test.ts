/**
 * The query lane when its store cannot keep the run's row sets: another run pushes them out, or the
 * store is locked, damaged or deleted, before the run or half way through it. The run computes them
 * into a private file and answers as on a good store. Every run here may hold only
 * {@link HELD_BYTES} of rows in hand, so one that did without a file would refuse the larger files.
 */

import { cpSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type * as ProjectionSqlite from '@vibe-agent-toolkit/projection-sqlite';
import type * as Resources from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, PROJECTION_STORE_ENV, TEST_STORE_FAULT_ENV, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { createTempDir, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { freshWatchdog, pollWatchdog } from '../../src/commands/resources/check-supervisor.js';
import { resetUnscopedNoticeLedger } from '../../src/utils/operator-notices.js';
import { openPrivateStore } from '../../src/utils/projection-store.js';
import { askOverProjection } from '../helpers/data-stage-ask.js';
import { askAll, NO_MODULES, PATHS, queryLaneDirs } from '../helpers/query-lane-asks.js';
import { storeFileIn, zeroPages } from '../helpers/store-faults.js';
import { captureStderr } from '../projection-store-test-doubles.js';

/** Less than one of the tree's row sets: a run with no file to write to refuses the second. */
const HELD_BYTES = 200;
/** More than all of them. */
const FITS_IN_HAND = 1_000_000;

/** How SQLite says a call failed. */
const sqliteError = (errcode: number, message: string): Error => Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode });

/** What a full disk makes of any of the private file's calls. */
const FULL = sqliteError(13, 'database or disk is full');

const hooks = vi.hoisted(() => ({
  /** What happens before the machine's store takes row sets. */
  beforeRowSetsWritten: undefined as (() => Promise<void> | void) | undefined,
  /** What happens once the machine's store has taken row sets, before the run reads them back. */
  afterRowSetsWritten: undefined as (() => Promise<void> | void) | undefined,
  /** The machine store's row-set budget, or its own. */
  rowSetBudget: undefined as number | undefined,
  /** Every directory a store other than the machine's was opened in. */
  privateDirectories: [] as string[],
  /** Called as the computing of each file begins, one file at a time. */
  computing: undefined as (() => void) | undefined,
  /** The call of the private store's that fails, and how, if any. */
  privateFailure: undefined as { readonly call: 'open' | 'writeRowSets' | 'readRowSets' | 'readMapRowSets' | 'attachedTo'; readonly error: Error } | undefined,
  /** The bytes of rows a run may hold in hand, or {@link HELD_BYTES}. */
  heldBytes: undefined as number | undefined,
  /** How often the runtime's digest was made. */
  runtimeDigests: 0,
  /** What making it throws, if anything. */
  runtimeFailure: undefined as Error | undefined,
  /** Given each run database, before it is filled. */
  onRunDatabase: undefined as ((database: ProjectionSqlite.RunDatabase) => void) | undefined,
}));

vi.mock('@vibe-agent-toolkit/resources', async (original) => {
  const actual = await original<typeof Resources>();
  return {
    ...actual,
    runDataStage: ({ extractor, ...input }: Parameters<typeof actual.runDataStage>[0]) => {
      let last: Promise<unknown> = Promise.resolve();
      const rowSets: typeof extractor.rowSets = (...job) => {
        const answer = last.then(() => {
          hooks.computing?.();
          return extractor.rowSets(...job);
        });
        last = answer.catch(() => undefined);
        return answer;
      };
      return actual.runDataStage({ ...input, extractor: { rowSets }, rowBytesHeld: hooks.heldBytes ?? HELD_BYTES });
    },
  };
});

vi.mock('@vibe-agent-toolkit/projection-sqlite', async (original) => {
  const actual = await original<typeof ProjectionSqlite>();
  return {
    ...actual,
    thisRuntimeDigest: () => {
      hooks.runtimeDigests += 1;
      if (hooks.runtimeFailure !== undefined) throw hooks.runtimeFailure;
      return actual.thisRuntimeDigest();
    },
    hydrateRunDatabase: (...given: Parameters<typeof actual.hydrateRunDatabase>) => {
      const database = actual.hydrateRunDatabase(...given);
      hooks.onRunDatabase?.(database);
      return database;
    },
    openSqliteFactStore: (options: ProjectionSqlite.SqliteStoreOptions) => {
      if (options.directory !== undefined) {
        hooks.privateDirectories.push(options.directory);
        const { call, error } = hooks.privateFailure ?? {};
        if (call === 'open') throw error;
        const store = actual.openSqliteFactStore(options);
        if (call === 'attachedTo') return Object.assign(store, { attachedTo: () => { throw error; } });
        return call === undefined ? store : Object.assign(store, { [call]: () => Promise.reject(error) });
      }
      const store = actual.openSqliteFactStore({ ...options, rowSetTierBudgetBytes: hooks.rowSetBudget ?? options.rowSetTierBudgetBytes });
      const readRowSets = store.readRowSets.bind(store);
      const writeRowSets = store.writeRowSets.bind(store);
      let written = false;
      store.writeRowSets = async (write) => {
        await hooks.beforeRowSetsWritten?.();
        const answer = await writeRowSets(write);
        written = true;
        // One row set pushed out says the store is full as well as many do.
        return Math.min(answer, 1);
      };
      // The first read after a write is the read-back of what the run wrote.
      store.readRowSets = async (ids, request) => {
        const meanwhile = hooks.afterRowSetsWritten;
        if (written && meanwhile !== undefined) {
          written = false;
          await meanwhile();
        }
        return readRowSets(ids, request);
      };
      return store;
    },
  };
});

/** Four data files and two sources, each data file's rows past {@link HELD_BYTES}. */
function treeNamed(name: string): Record<string, string> {
  return {
    'README.md': `# ${name}\n`,
    'package.json': `{"name": "${name}", "private": true, "keywords": ["one", "two", "three", "four"]}\n`,
    'tsconfig.json': `{"compilerOptions": {"strict": true, "noEmit": true, "outDir": "${name}"}, "include": ["src"]}\n`,
    'packages/a/package.json': `{"name": "${name}-a", "private": true, "keywords": ["one", "two", "three", "four"]}\n`,
    'packages/b/package.json': `{"name": "${name}-b", "private": true, "keywords": ["one", "two", "three", "four"]}\n`,
    'src/a.ts': `import { b } from './b.js';\nexport const ${name} = b;\n`,
    'src/b.ts': `export const b = '${name}';\n`,
  };
}

/** One of each: a table copied, a join in the run database, a second instance's table, and a stored reduce. */
const STATEMENTS = [
  'SELECT blob, pointer FROM data__nodes ORDER BY blob, pointer',
  'SELECT path, pointer, value FROM data__values ORDER BY path, pointer',
  'SELECT blob, variant FROM ts__files ORDER BY blob, variant',
  'SELECT config, path, target FROM ts_import_targets ORDER BY config, path, target',
];

/** Those that load no TypeScript, for a case about the store and not its rows. */
const DATA_STATEMENTS = STATEMENTS.slice(0, 2);

const { plantTree, freshCache, removeAll } = queryLaneDirs();
type Answer = Awaited<ReturnType<typeof askAll>>;
let tree: string;
let other: string;
/** A store that holds both trees' rows. No case changes it. */
let filled: string;
/** What that store held when only the other tree had been asked: copied, never opened. */
let filledByOther: string;
/** How often the run that filled it reported a file. A count, because a mock's calls are cleared before each test. */
let reportedByFirstRun = 0;
let good: Answer;
let goodData: Answer;
/** The answer of a run given no store, whose blobs have other names, when its rows fit in hand. */
let goodInHand: Answer;
/** What that run populated. */
let populated: Parameters<typeof askOverProjection>[0]['projection'];
let otherGood: Answer;
/** What holds the two directories below. */
let workspace: string;
/** The temporary directory of one test: what a run leaves there is what it did not delete. */
let temporary: string;
/** The store directory of one test, made when it asks. Both are always at one path, for a parse thread is kept for the next run only where the environment is the same. */
let ownCache: string;

/** How many listeners this process has for what a private file's run guards against. */
const guards = (): readonly number[] => ['SIGINT', 'SIGTERM', 'exit'].map((event) => process.listenerCount(event));
/** Those it has before any run. */
let unguarded: readonly number[];

beforeAll(async () => {
  unguarded = guards();
  workspace = createTempDir('vat-private-store-tmp-');
  temporary = safePath.join(workspace, 'tmp');
  ownCache = safePath.join(workspace, 'cache');
  tree = plantTree(treeNamed('first'));
  other = plantTree(treeNamed('second'));
  filledByOther = createTempDir('vat-private-store-other-');
  filled = freshCache();
  otherGood = await askAll(other, DATA_STATEMENTS);
  cpSync(filled, filledByOther, { recursive: true });
  good = await askAll(tree, STATEMENTS, { watched: { ...NO_MODULES, directory: filled, madeRows: () => { reportedByFirstRun += 1; } } });
  goodData = { ...good, rows: good.rows.slice(0, DATA_STATEMENTS.length) };
  expect(good.findings, 'the premise: a good store refuses no file').toEqual([]);
  hooks.heldBytes = FITS_IN_HAND;
  vi.stubEnv(PROJECTION_STORE_ENV, 'off');
  goodInHand = await askAll(tree, DATA_STATEMENTS, { asking: (projection) => { populated = projection; } });
  hooks.heldBytes = undefined;
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mkdirSyncReal(temporary);
  vi.stubEnv(TEST_STORE_FAULT_ENV, '0');
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, temporary);
  resetUnscopedNoticeLedger();
});

afterEach(() => {
  Object.assign(hooks, { beforeRowSetsWritten: undefined, afterRowSetsWritten: undefined, rowSetBudget: undefined, computing: undefined, privateDirectories: [], privateFailure: undefined, heldBytes: undefined, runtimeDigests: 0, runtimeFailure: undefined, onRunDatabase: undefined });
  vi.unstubAllEnvs();
  for (const made of [temporary, ownCache]) rmSync(made, { recursive: true, force: true });
});

afterAll(() => {
  removeAll();
  removeTempDir(filledByOther);
  removeTempDir(workspace);
});

/** Point the run at an empty store directory of this test's. */
function emptyCache(): string {
  mkdirSyncReal(ownCache);
  vi.stubEnv(VAT_CACHE_DIR_ENV, ownCache);
  return ownCache;
}

/** What a run answered, without where its population came from. */
const answerOf = ({ rows, findings }: Answer): unknown => ({ rows, findings });

/** Ask the tree, its notices kept off the terminal. */
async function askQuietly(options?: Parameters<typeof askAll>[2], statements: readonly string[] = STATEMENTS): Promise<Answer> {
  const stderr = captureStderr();
  try {
    return await askAll(tree, statements, options);
  } finally {
    stderr.restore();
  }
}

/** Hold the run to one private file, made in the temporary directory and gone now with its directory and its guards. */
function expectOnePrivateFileGone(): void {
  expect(guards(), 'a signal must end what runs after').toEqual(unguarded);
  expect(hooks.privateDirectories).toHaveLength(1);
  expect(basename(dirname(hooks.privateDirectories[0] ?? ''))).toBe(basename(temporary));
  expect(privateDirectoriesLeft()).toEqual([]);
}

/** The private files' directories there are now. */
const privateDirectoriesLeft = (): string[] => readdirSync(temporary).filter((name) => name.startsWith('vat-private-store-'));

/** Run `once` the first time the returned function is called. */
function firstTime(once: () => Promise<void> | void): () => Promise<void> | void {
  let called = false;
  return () => {
    if (called) return undefined;
    called = true;
    return once();
  };
}

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
/** Another connection's lock on `file`, held until the test ends. */
const lock = (file: string, kind: 'EXCLUSIVE' | 'IMMEDIATE'): void => {
  const holder = new DatabaseSync(file);
  closers.push(() => { holder.close(); });
  holder.exec(`BEGIN ${kind}`);
};

/** The bound of a run without progress, as `vat validate` sets it. */
const BUDGET_MS = 300_000;

/**
 * A supervisor's watchdog over the next run: each file takes `fileMs` on its clock and none in real
 * time, and it looks once a file.
 */
function supervised(fileMs: number): { readonly watched: NonNullable<Parameters<typeof askAll>[2]>['watched']; readonly seen: { files: number; breached: boolean } } {
  const seen = { files: 0, breached: false };
  let bytes = 0;
  let state = freshWatchdog(0);
  hooks.computing = () => {
    seen.files += 1;
    const polled = pollWatchdog(state, { bytes, now: seen.files * fileMs, continuedSincePoll: false, budgetMs: BUDGET_MS });
    state = polled.state;
    seen.breached ||= polled.breach;
  };
  return { watched: { ...NO_MODULES, directory: temporary, madeRows: () => { bytes += 1; } }, seen };
}

describe('a store too small for two trees', () => {
  it('two runs at once: each gives the answer it gives alone, the one that computes its rows again within its time budget', async () => {
    emptyCache();
    hooks.rowSetBudget = 1;
    let otherAnswer: Answer | undefined;
    // The first attempt's six files fit the budget, and all twelve do not.
    const { watched, seen } = supervised(BUDGET_MS / 8);
    hooks.afterRowSetsWritten = firstTime(async () => {
      const { computing } = hooks;
      hooks.computing = undefined;
      otherAnswer = await askAll(other, DATA_STATEMENTS);
      hooks.computing = computing;
    });

    const answer = await askQuietly({ watched });

    expect(answerOf(answer)).toEqual(answerOf(good));
    expect(otherAnswer === undefined ? undefined : answerOf(otherAnswer)).toEqual(answerOf(otherGood));
    expect(seen).toEqual({ files: 12, breached: false });
    expectOnePrivateFileGone();
  });

  it('filled by the other tree before the run begins: the run reports from its first write on, and meets its time budget', async () => {
    cpSync(filledByOther, emptyCache(), { recursive: true });
    hooks.rowSetBudget = 1;
    // Three of the four files fit the budget.
    const { watched, seen } = supervised(BUDGET_MS * 0.3);

    expect(answerOf(await askQuietly({ watched }, DATA_STATEMENTS))).toEqual(answerOf(goodData));
    expect(seen).toEqual({ files: 4, breached: false });
    expect(hooks.privateDirectories, 'the store kept the rows of the run that wrote last').toEqual([]);
  });
});

/** Point the run at {@link filled}, which another run's lock keeps from it. */
function loseFilledStore(): void {
  vi.stubEnv(VAT_CACHE_DIR_ENV, filled);
  lock(`${storeFileIn(filled)}.lock`, 'EXCLUSIVE');
}

/** A copy of {@link filled}, which the run is pointed at. */
function filledCopy(): string {
  const own = emptyCache();
  cpSync(filled, own, { recursive: true });
  return own;
}

/** Lose the store at a moment of the run, and hold the run to the good answer. */
async function expectAnswerWithout(moment: 'beforeRowSetsWritten' | 'afterRowSetsWritten', lose: (file: string) => void): Promise<void> {
  const cache = emptyCache();
  hooks[moment] = firstTime(() => { lose(storeFileIn(cache)); });

  expect(answerOf(await askQuietly({}, DATA_STATEMENTS))).toEqual(answerOf(goodData));
  expectOnePrivateFileGone();
}

/** Make one call of a private store, which fails with `error`. */
async function failing(call: NonNullable<typeof hooks.privateFailure>['call'], error: Error): Promise<unknown> {
  hooks.privateFailure = { call, error };
  const store = await openPrivateStore(temporary, () => undefined);
  try {
    if (call === 'writeRowSets') return await store.writeRowSets({ sets: [], coveredAtRead: [], restampsCovered: true });
    if (call === 'readRowSets') return await store.readRowSets([], { tables: [] });
    if (call === 'readMapRowSets') return await store.readMapRowSets([]);
    return store.attachedTo(new DatabaseSync(':memory:'), 'store', () => undefined);
  } finally {
    await store.close();
  }
}

describe('a store lost', () => {
  it('to another run\'s lock before the run: the same answer, within its time budget, its file and guards gone before the SQL runs', async () => {
    loseFilledStore();
    const { watched, seen } = supervised(BUDGET_MS * 0.6);
    let asked: unknown;
    const asking = (): void => { asked = { guards: guards(), left: privateDirectoriesLeft() }; };

    expect(answerOf(await askQuietly({ watched, asking }, DATA_STATEMENTS))).toEqual(answerOf(goodData));
    expect(asked, 'a guarded process cannot be interrupted inside a statement').toEqual({ guards: unguarded, left: [] });
    expect(seen).toEqual({ files: 4, breached: false });
    expectOnePrivateFileGone();
  });

  it('locked half way: the same answer', () => expectAnswerWithout('beforeRowSetsWritten', (file) => { lock(file, 'IMMEDIATE'); }));

  it('damaged half way: the same answer', () => expectAnswerWithout('afterRowSetsWritten', (file) => { zeroPages(file, (table) => table === 'data__nodes'); }));

  // Not on Windows, which deletes no file a connection has open.
  it.skipIf(process.platform === 'win32')('deleted half way: the same answer', () => expectAnswerWithout('afterRowSetsWritten', (file) => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
  }));
});

/** Ask {@link populated} as a run that lost its store: the lane without its population. */
function askWithLostStore(privateDirectory = temporary): Promise<unknown> {
  return askOverProjection({ root: tree, projection: populated, statements: DATA_STATEMENTS, privateDirectory }, (ask, findings) => ({
    rows: DATA_STATEMENTS.map((statement) => ask(statement)),
    findings,
  }));
}

describe('the private file', () => {
  it('is not made by a run whose store is good, nor by one whose store is turned off', async () => {
    vi.stubEnv(VAT_CACHE_DIR_ENV, filled);
    const madeRows = vi.fn();
    await askQuietly({ watched: { ...NO_MODULES, directory: temporary, madeRows } }, DATA_STATEMENTS);
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const off = await askQuietly({}, DATA_STATEMENTS);

    expect(hooks.privateDirectories).toEqual([]);
    expect(reportedByFirstRun, 'a run whose store has room is held to its budget as a whole').toBe(0);
    expect(madeRows, 'a warm run computes nothing again').not.toHaveBeenCalled();
    expect(off.findings, 'a store turned off keeps its cap').not.toEqual([]);
  });

  // The first call the run makes of it, whose error the run's reader wraps, and the last.
  it.each(['readRowSets', 'attachedTo'] as const)('is done without when %s fails and the rows fit in hand', async (call) => {
    hooks.privateFailure = { call, error: FULL };
    hooks.heldBytes = FITS_IN_HAND;

    expect(await askWithLostStore()).toEqual(answerOf(goodInHand));
    expectOnePrivateFileGone();
  });

  it('refuses the run when no directory can be made for it and the rows do not fit in hand, with no word of space', async () => {
    const refused = askWithLostStore(`${temporary}/missing`);
    await expect(refused).rejects.toMatchObject({ refusal: 'BACKEND_UNAVAILABLE' });
    await expect(refused).rejects.toThrow(/missing\/vat-private-store-.*: ENOENT(?!.*Free some space)/u);
  });

  it('does not hide a defect of VAT\'s', async () => {
    const error = sqliteError(21, 'bad parameter or other API misuse');
    hooks.privateFailure = { call: 'readRowSets', error };

    await expect(askWithLostStore()).rejects.toBe(error);
    expectOnePrivateFileGone();
  });

  it.skipIf(process.platform === 'win32')('is in a directory only its user can enter', async () => {
    const modes: number[] = [];
    const store = await openPrivateStore(temporary, (directory) => { modes.push(statSync(directory).mode & 0o777); });
    await store.close();

    expect(modes).toEqual([0o700]);
  });

  it.each(['open', 'writeRowSets', 'readRowSets', 'readMapRowSets', 'attachedTo'] as const)('says what failed in %s: the machine, by its file, or VAT', async (call) => {
    await expect(failing(call, FULL)).rejects.toThrow(/vat-private-store-.*disk is full\. Free some space/u);
    await expect(failing(call, sqliteError(10, 'disk I/O error'))).rejects.toThrow(/vat-private-store-.*disk I\/O error\. Point the temporary directory/u);
    for (const own of [sqliteError(21, 'bad parameter or other API misuse'), sqliteError(19, 'NOT NULL constraint failed'), new TypeError('row is not iterable')]) {
      await expect(failing(call, own)).rejects.toBe(own);
    }
  });
});

describe('a run that reaches a map', () => {
  /** A map whose rows pass {@link HELD_BYTES}. */
  const MAPPED = {
    'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { maps: { raw_lines: { module: './map.ts', include: ['a.txt'] } } } }),
    'map.ts': "import { defineMap } from 'vibe-agent-toolkit/authoring';\nexport default defineMap({ input: { kinds: ['raw'] }, tables: { lines: { line: { type: 'text', max: 64 } } }, map: ({ text }) => ({ lines: text.split(' ').map((line) => ({ line })) }) });\n",
    'a.txt': 'some words '.repeat(20),
  };
  const LINES = 'SELECT line FROM raw_lines__lines';
  let root: string;
  beforeAll(() => { root = plantTree(MAPPED); });

  it('refuses it once, with the store\'s reason, when no file can hold its rows and they do not fit in hand', async () => {
    lock(`${storeFileIn(filledCopy())}.lock`, 'EXCLUSIVE');
    hooks.privateFailure = { call: 'open', error: FULL };
    const stderr = captureStderr();
    try {
      await expect(askAll(root, [LINES])).rejects.toMatchObject({ refusal: 'BACKEND_UNAVAILABLE' });
    } finally {
      stderr.restore();
    }
  });

  it('is the one that asks what the runtime is: a run of the same tree that names no row set does not, nor makes a private file', async () => {
    loseFilledStore();
    const stderr = captureStderr();
    try {
      await askAll(root, [PATHS]);
    } finally {
      stderr.restore();
    }

    expect(hooks.runtimeDigests).toBe(0);
    expect(hooks.privateDirectories).toEqual([]);
  });

  it('ends with what no git answer explains, and does not call it a map\'s refusal', async () => {
    emptyCache();
    hooks.runtimeFailure = new TypeError('a defect');
    await expect(askAll(root, [LINES])).rejects.toBe(hooks.runtimeFailure);
  });

  it('names the runtime in its rows, and closes its database when a map\'s tables cannot be filled', async () => {
    emptyCache();
    const close = vi.fn();
    hooks.onRunDatabase = (database) => {
      const closed = database.close.bind(database);
      Object.assign(database, { writeMaps: () => Promise.reject(FULL), close: () => { close(); return closed(); } });
    };
    await expect(askAll(root, [LINES])).rejects.toBe(FULL);
    expect(hooks.runtimeDigests).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });
});
