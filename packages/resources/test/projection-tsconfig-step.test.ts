/**
 * The tsconfig resolve step (`projection/tsconfig-step.ts`) over the data stage's declared-reads
 * handle, with the parse job run in-process (`parseTsconfigs`): the waves, the declared
 * set, every refusal with exactly one outcome, and every `tsconfig_*` relation's rows.
 *
 * The stage runs over an in-memory fixture (`/repo`, `root-1`), store off unless an arm says so;
 * the git-content listing is the fixture's files minus the ones a test calls ignored.
 */

import { compareCodeUnits, readWorkCounters } from '@vibe-agent-toolkit/utils';
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS, ParseLimitError, ParseWorkerDiedError } from '../src/parse-limits.js';
import type { ExtractedDataNode } from '../src/projection/data-extractor.js';
import type { DataStageSeams } from '../src/projection/data-stage.js';
import { declaredReadsOver, type DeclaredPair, type DeclaredReads } from '../src/projection/declared-reads.js';
import { isStoredRowsEvicted } from '../src/projection/query-projection.js';
import { dataRoutingFor, tsRoutingFor, type DataRouting } from '../src/projection/router.js';
import type { RowSetDemand } from '../src/projection/row-set-instances.js';
import { runStoredReads } from '../src/projection/stored-reads.js';
import type { DeclaredTsconfig } from '../src/projection/tsconfig-declared.js';
import type { TsconfigJobAnswer, TsconfigJobInput } from '../src/projection/tsconfig-parse.js';
import { jsonTextOf, resolveTsconfig, type TsconfigAnswer, type TsconfigRefusal, type TsconfigRows } from '../src/projection/tsconfig-step.js';
import { NO_WORKSPACE_LINKS, workspaceLinks, type WorkspaceLinkTable } from '../src/projection/workspace-links.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../src/schemas/projection-tsconfig.js';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../src/vendored-typescript.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { extractDataRows } from './helpers/data-rows.js';
import { evictingFirstDeclaredRead, extractorOf, inProcessTsconfigParse, stage, staged, stagedWithReads, type Realized } from './helpers/data-stage-fixture.js';
import { recordingReads } from './helpers/recording-reads.js';
import { rootAt } from './helpers/run-root.js';

const ROOT_ID = 'root-1';
const ROOT_PATH = '/repo';
const PKG = 'package.json';
const APP = 'packages/app/tsconfig.json';
const LIB = 'packages/lib/tsconfig.json';
const BASE = 'tsconfig.base.json';
const WAIVER = 'tools/test-typecheck-coverage-waiver.json';
const DATA_REQUEST_UNROUTED = 'DATA_REQUEST_UNROUTED';
const PARSE_ERRORS = 'TSCONFIG_PARSE_ERRORS';

/** Only `data__routes`: the step's reads are its own. */
const ROUTES_ONLY: RowSetDemand = { tables: [], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false };

let typescript: VendoredTypeScript;

beforeAll(async () => {
  typescript = await loadVendoredTypeScript();
});

/** @returns A realization holding `value` as JSON */
function json(path: string, value: unknown): Realized {
  return { path, text: `${JSON.stringify(value, null, 2)}\n` };
}

/** @returns A source file realization */
function source(path: string): Realized {
  return { path, text: 'export {};\n' };
}

/** A root package.json running `script` as its build. */
function rootPackage(scripts: Record<string, string>): Realized {
  return json(PKG, { name: 'root', scripts });
}

/** What one run of the step saw and answered. */
interface Run {
  readonly answer: TsconfigAnswer;
  /** Every job dispatched, in order. */
  readonly jobs: TsconfigJobInput[];
  /** Every declared set the step built a handle over, in order. */
  readonly declaredSets: DeclaredPair[][];
  /** Every read through the handle: the pairs read, in order. */
  readonly reads: DeclaredPair[][];
}

/** The limits every direct call of the step passes: the defaults, the value a job would be held to. */
const DEFAULT_LIMITS = { inputBytes: DEFAULT_PARSE_LIMITS.inputBytes, outputRows: DEFAULT_PARSE_LIMITS.outputRows, outputBytes: DEFAULT_PARSE_LIMITS.outputBytes, outputDepth: DEFAULT_PARSE_LIMITS.outputDepth };

/** How one run is set up. */
interface RunOptions {
  readonly routing?: DataRouting;
  /** Files the run holds that are not git content. */
  readonly ignored?: readonly string[];
  readonly store?: FakeFactStore;
  readonly seams?: DataStageSeams;
  readonly extractor?: ReturnType<typeof extractorOf>;
  /** Replaces the parse job's dispatch. */
  readonly parse?: (job: TsconfigJobInput) => Promise<TsconfigJobAnswer>;
  /** Each root's link table; none by default. */
  readonly links?: ReadonlyMap<string, WorkspaceLinkTable>;
  /** The project's declared configs, placed (`declaredTsconfigsOf`'s answer); none by default. */
  readonly declaredConfigs?: readonly DeclaredTsconfig[];
  /** A second root after `root-1`, holding no file: its step reads nothing of its own. */
  readonly secondRoot?: boolean;
}

/** The second root of a two-root run. */
const SECOND_ROOT = { id: 'root-2', path: '/other' } as const;

/** Run the stage over `files`, then the step over its handle. */
async function resolve(files: readonly Realized[], options: RunOptions = {}): Promise<Run> {
  const { declaredReads: stageReads } = await stagedWithReads(files, {
    demand: ROUTES_ONLY,
    ...(options.routing === undefined ? {} : { routing: options.routing }),
    ...(options.store === undefined ? {} : { store: options.store, reads: runStoredReads() }),
    ...(options.seams === undefined ? {} : { seams: options.seams }),
    ...(options.extractor === undefined ? {} : { extractor: options.extractor }),
  });
  const jobs: TsconfigJobInput[] = [];
  const declaredSets: DeclaredPair[][] = [];
  const reads: DeclaredPair[][] = [];
  const declaredReads = (declared: readonly DeclaredPair[], replayOnly: readonly DeclaredPair[] = []): DeclaredReads => {
    declaredSets.push([...declared]);
    const handle = stageReads(declared, replayOnly);
    return recordingReads(handle, reads);
  };
  const ignored = new Set(options.ignored ?? []);
  const second = options.secondRoot === true ? [SECOND_ROOT] : [];
  const answer = await resolveTsconfig({
    roots: [{ id: ROOT_ID, path: ROOT_PATH }, ...second],
    files: new Map([[ROOT_ID, new Set(files.map((file) => file.path))], ...second.map((root) => [root.id, new Set<string>()] as const)]),
    declaredReads,
    gitContent: files.filter((file) => !ignored.has(file.path)).map((file) => ({ root: ROOT_ID, repository: '', path: file.path })),
    compilers: DEFAULT_TSCONFIG_COMPILERS,
    declaredConfigs: options.declaredConfigs ?? [],
    foldsCase: new Map([[ROOT_ID, false], ...second.map((root) => [root.id, false] as const)]),
    parse: options.parse ?? inProcessTsconfigParse(typescript, jobs),
    links: options.links ?? new Map(),
    limits: DEFAULT_LIMITS,
  });
  return { answer, jobs, declaredSets, reads };
}

/** @returns The rows, failing on a refusal */
function rowsOf(run: Run): TsconfigRows {
  if (run.answer.outcome !== 'rows') throw new Error(`expected rows, got ${JSON.stringify(run.answer)}`);
  return run.answer.rows;
}

/** @returns The refusal, failing on rows */
function refusalOf(run: Run): TsconfigRefusal {
  if (run.answer.outcome !== 'refused') throw new Error(`expected a refusal, got ${JSON.stringify(run.answer.rows)}`);
  return run.answer.refusal;
}

/** {@link onePackage} with the app's config text replaced verbatim (to write a repeated key). */
function withAppText(text: string, extra: readonly Realized[] = []): Realized[] {
  return onePackage({}, extra).map((file) => (file.path === APP ? { path: APP, text } : file));
}

/** One package invoking its own tsconfig, which holds `config`, plus `src/index.ts`. */
function onePackage(config: Record<string, unknown>, extra: readonly Realized[] = []): Realized[] {
  return [
    rootPackage({ typecheck: 'tsc -p packages/app' }),
    json(APP, config),
    source('packages/app/src/index.ts'),
    ...extra,
  ];
}

/** The rows fixture: two packages, a reference, an extends, paths, a missing invocation and literal reaches. */
const ROWS_FIXTURE: readonly Realized[] = [
  rootPackage({ build: 'tsc -b packages/app', check: 'tsc -p tsconfig.missing.json' }),
  json('packages/app/package.json', { name: 'app', scripts: { typecheck: 'tsc --noEmit' } }),
  json(APP, {
    extends: '../../tsconfig.base.json',
    compilerOptions: { outDir: 'dist', rootDir: 'src', composite: true, paths: { '@lib/*': ['../lib/src/*', '../lib/gen/*'] } },
    include: ['src', 'docs-literal'],
    files: ['src/gen.ts'],
    references: [{ path: '../lib' }],
  }),
  json(BASE, { compilerOptions: { allowJs: true, resolveJsonModule: true, baseUrl: '.' } }),
  json(LIB, { compilerOptions: { composite: true }, include: ['src'] }),
  source('packages/app/src/index.ts'),
  source('packages/lib/src/a.ts'),
];

/** @returns The rows the data instance extracts for `text` as jsonc */
function nodesOf(text: string): readonly ExtractedDataNode[] {
  const extraction = extractDataRows({ text, variant: 'jsonc', bom: false }, DEFAULT_PARSE_LIMITS);
  if (extraction.outcome !== 'rows') throw new Error(`expected rows, got ${JSON.stringify(extraction)}`);
  return extraction.rows.nodes;
}

describe('jsonTextOf: a config rebuilt from its rows', () => {
  it('rebuilds objects, arrays and scalars in source order, numbers as written', () => {
    const text = '{\n  // c\n  "a": [1, 2.50, -3e2, "x", true, null, {}, []],\n  "b": { "c": "d", },\n}';
    expect(JSON.parse(jsonTextOf(nodesOf(text)))).toStrictEqual({ a: [1, 2.5, -300, 'x', true, null, {}, []], b: { c: 'd' } });
    expect(jsonTextOf(nodesOf(text))).toContain('2.50');
  });

  it('keeps every occurrence of a repeated key, in source order, as TypeScript reads each one', () => {
    expect(jsonTextOf(nodesOf('{"a": {"x": 1}, "b": 2, "a": {"y": 3}}'))).toBe('{"a":{"x":1},"b":2,"a":{"y":3}}');
  });

  it('escapes strings and keys', () => {
    expect(JSON.parse(jsonTextOf(nodesOf(String.raw`{"k\"ey": "line\nnext \u0001 \\"}`)))).toStrictEqual({ 'k"ey': `line\nnext ${String.fromCodePoint(1)} \\` });
  });

  it('rebuilds a document nested past the main thread\'s comfortable recursion, without recursing', () => {
    const depth = DEFAULT_PARSE_LIMITS.outputDepth;
    const text = `${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}`;
    expect(jsonTextOf(nodesOf(text))).toBe(text);
  });

  it('answers the empty text for a file with no document', () => {
    expect(jsonTextOf([])).toBe('');
  });
});

describe('the stored-reduce answer: documents and outcomes per subject', () => {
  it('names each subject\'s outcome, root dependent only when its document leaves the root', async () => {
    const inside = await resolve(ROWS_FIXTURE);
    expect([...inside.answer.outcome === 'rows' ? inside.answer.perRoot.get(ROOT_ID)?.outcomes ?? [] : []]).toStrictEqual([[`${ROOT_ID}:${APP}`, 'storeOff'], [`${ROOT_ID}:${LIB}`, 'storeOff']]);
    const leaving = await resolve(onePackage({ compilerOptions: { outDir: '../../../shared' }, include: ['src'] }));
    expect([...leaving.answer.outcome === 'rows' ? leaving.answer.perRoot.get(ROOT_ID)?.outcomes ?? [] : []]).toStrictEqual([[`${ROOT_ID}:${APP}`, 'rootDependent']]);
  });

  it('extends of the real root\'s own name from outside it refuses outside the root: the parse knows the synthetic root only', async () => {
    const refusal = await refused(onePackage({ extends: '../../../repo/base.json' }, [json('base.json', {})]));
    expect(refusal).toMatchObject({ code: 'TSCONFIG_EXTENDS_OUTSIDE_ROOT', path: APP });
    expect(refusal.message).not.toContain('vat-root');
  });

  it('hands the job its root\'s recorded case rule, and the answer carries the rule it used', async () => {
    const run = await resolve(ROWS_FIXTURE);
    expect(run.jobs.every((job) => job.facts.foldsCase === false)).toBe(true);
    expect(run.answer.outcome === 'rows' ? [...run.answer.foldsCase] : []).toStrictEqual([[ROOT_ID, false]]);
  });

  it('keeps every row free of the synthetic root, naming a ${configDir} entry as the config wrote it and storing a path relative to its base', async () => {
    const run = await resolve(onePackage({ compilerOptions: { paths: { '#x/*': ['${configDir}/../../../shared/*'] } }, include: ['src'], files: ['${configDir}/missing.ts'] }));
    const rows = rowsOf(run);
    expect(JSON.stringify(rows)).not.toContain('vat-root');
    expect(rows.conditions.map((row) => row.message)).toStrictEqual(["the files entry '${configDir}/missing.ts' names 'packages/app/missing.ts', which is not git content; it is not a member"]);
    expect(rows.paths.map((row) => [row.target, row.basePath])).toStrictEqual([['../../../shared/*', 'packages/app']]);
  });
});

describe('the tsconfig_* rows', () => {
  it('answers every relation of the family from the final parse', async () => {
    const run = await resolve(ROWS_FIXTURE);
    const rows = rowsOf(run);
    expect(run.answer.typescript).toBe(typescript.version);
    expect(rows.invocations.map((row) => [row.path, row.script, row.config, row.buildMode])).toStrictEqual([
      [PKG, 'build', APP, true],
      [PKG, 'check', null, false],
      ['packages/app/package.json', 'typecheck', APP, false],
    ]);
    expect(rows.references).toStrictEqual([{ root: ROOT_ID, config: APP, ordinal: 0, spec: '../lib', path: LIB }]);
    expect(rows.closure).toStrictEqual([
      { root: ROOT_ID, config: APP, member: APP, distance: 0 },
      { root: ROOT_ID, config: APP, member: LIB, distance: 1 },
      { root: ROOT_ID, config: LIB, member: LIB, distance: 0 },
    ]);
    expect(rows.configs).toStrictEqual([
      { root: ROOT_ID, path: APP, outDir: 'packages/app/dist', rootDir: 'packages/app/src', baseUrl: '.', allowJs: true, resolveJsonModule: true, composite: true },
      { root: ROOT_ID, path: LIB, outDir: null, rootDir: null, baseUrl: null, allowJs: null, resolveJsonModule: null, composite: true },
    ]);
    expect(rows.extends).toStrictEqual([{ root: ROOT_ID, config: APP, ordinal: 0, path: BASE }]);
    expect(rows.files).toStrictEqual([
      { root: ROOT_ID, config: APP, path: 'packages/app/src/index.ts' },
      { root: ROOT_ID, config: LIB, path: 'packages/lib/src/a.ts' },
    ]);
    expect(rows.paths).toStrictEqual([
      { root: ROOT_ID, config: APP, pattern: '@lib/*', ordinal: 0, target: '../lib/src/*', basePath: '.' },
      { root: ROOT_ID, config: APP, pattern: '@lib/*', ordinal: 1, target: '../lib/gen/*', basePath: '.' },
    ]);
    expect(rows.conditions.map((row) => [row.path, row.code, row.seq, row.kind, row.reached])).toStrictEqual([
      [PKG, 'TSCONFIG_INVOKED_MISSING', 0, null, null],
      [APP, 'TSCONFIG_REACHES_OUTSIDE_GIT', 0, 'files-entry', 'packages/app/src/gen.ts'],
      [APP, 'TSCONFIG_REACHES_OUTSIDE_GIT', 1, 'include-entry', 'packages/app/docs-literal'],
    ]);
  });

  it('carries the final documents per root, equal to each level\'s last job answer, in canonical order', async () => {
    const run = await resolve(ROWS_FIXTURE);
    if (run.answer.outcome !== 'rows') throw new Error('expected rows');
    // One job per level: its last wave (the one over the same subjects) is the level's answer.
    const lastOfLevel = new Map(run.jobs.map((job) => [job.subjects.join('\0'), job] as const));
    const documents: unknown[] = [];
    for (const job of lastOfLevel.values()) {
      const final = await inProcessTsconfigParse(typescript)(job);
      if (final.outcome !== 'parsed') throw new Error(`expected parsed, got ${final.outcome}`);
      documents.push(...final.subjects.map((subject) => subject.document));
    }
    expect([...run.answer.perRoot.get(ROOT_ID)?.documents.values() ?? []]).toStrictEqual(documents);
    expect([...run.answer.perRoot.get(ROOT_ID)?.documents.keys() ?? []]).toStrictEqual([APP, LIB]);
  });

  it('holds no documents for a root that demanded no config', async () => {
    const run = await resolve([rootPackage({ test: 'vitest' })]);
    if (run.answer.outcome !== 'rows') throw new Error('expected rows');
    expect([...run.answer.perRoot.get(ROOT_ID)?.documents ?? []]).toStrictEqual([]);
  });

  it('counts configs, waves, entries listed and reaches outside git', async () => {
    const before = readWorkCounters();
    const run = await resolve(ROWS_FIXTURE);
    const after = readWorkCounters();
    const moved = (name: keyof typeof after): number => after[name] - before[name];
    expect(moved('resolve.tsconfig.configs')).toBe(2);
    expect(moved('resolve.tsconfig.waves')).toBe(run.jobs.length);
    expect(moved('resolve.tsconfig.entriesListed')).toBe(ROWS_FIXTURE.length);
    expect(moved('resolve.tsconfig.reachesOutsideGit')).toBe(2);
  });

  it('a reference cycle terminates: each member once, at its shortest distance', async () => {
    const run = await resolve([
      rootPackage({ build: 'tsc -b packages/a' }),
      json('packages/a/tsconfig.json', { files: [], references: [{ path: '../b' }] }),
      json('packages/b/tsconfig.json', { files: [], references: [{ path: '../c' }, { path: '../a' }] }),
      json('packages/c/tsconfig.json', { files: [], references: [{ path: '../a' }] }),
    ]);
    const a = 'packages/a/tsconfig.json';
    const b = 'packages/b/tsconfig.json';
    const c = 'packages/c/tsconfig.json';
    expect(rowsOf(run).closure.map((row) => [row.config, row.member, row.distance])).toStrictEqual([
      [a, a, 0], [a, b, 1], [a, c, 2],
      [b, a, 1], [b, b, 0], [b, c, 1],
      [c, a, 1], [c, b, 2], [c, c, 0],
    ]);
  });

  it('${configDir} in a shared base resolves against each extending config', async () => {
    const rows = rowsOf(await resolve([
      rootPackage({ a: 'tsc -p packages/a', b: 'tsc -p packages/b' }),
      json('configs/tsconfig.base.json', { compilerOptions: { outDir: '${configDir}/dist' }, include: ['${configDir}/src'] }),
      json('packages/a/tsconfig.json', { extends: '../../configs/tsconfig.base.json' }),
      json('packages/b/tsconfig.json', { extends: '../../configs/tsconfig.base.json' }),
      source('packages/a/src/x.ts'),
      source('packages/b/src/y.ts'),
      source('configs/src/z.ts'),
    ]));
    expect(rows.files.map((row) => [row.config, row.path])).toStrictEqual([
      ['packages/a/tsconfig.json', 'packages/a/src/x.ts'],
      ['packages/b/tsconfig.json', 'packages/b/src/y.ts'],
    ]);
    expect(rows.configs.map((row) => row.outDir)).toStrictEqual(['packages/a/dist', 'packages/b/dist']);
  });

  it('array extends: the chain in TypeScript\'s order', async () => {
    const rows = rowsOf(await resolve(onePackage({ extends: ['../../tsconfig.one.json', '../../tsconfig.two.json'] }, [
      json('tsconfig.one.json', { extends: './tsconfig.zero.json' }),
      json('tsconfig.zero.json', {}),
      json('tsconfig.two.json', {}),
    ])));
    expect(rows.extends.map((row) => [row.ordinal, row.path])).toStrictEqual([[0, 'tsconfig.one.json'], [1, 'tsconfig.zero.json'], [2, 'tsconfig.two.json']]);
  });

  it('no invoked config: no job, no TypeScript, empty relations but the invocations', async () => {
    const run = await resolve([rootPackage({ test: 'vitest run' }), json(APP, {})]);
    expect(run.jobs).toStrictEqual([]);
    expect(run.answer.typescript).toBeNull();
    expect(rowsOf(run).configs).toStrictEqual([]);
  });
});

describe('the waves', () => {
  /** Three packages whose chains share a base three `extends` deep (each config's bytes its own, so each is its own row set). */
  const SHARED_BASE: readonly Realized[] = [
    rootPackage({ a: 'tsc -p packages/a', b: 'tsc -p packages/b', c: 'tsc -p packages/c' }),
    ...['a', 'b', 'c'].flatMap((name) => [
      json(`packages/${name}/tsconfig.json`, { extends: '../../configs/tsconfig.lib.json', compilerOptions: { outDir: `dist-${name}` } }),
      source(`packages/${name}/src/index.ts`),
    ]),
    json('configs/tsconfig.lib.json', { extends: './tsconfig.mid.json' }),
    json('configs/tsconfig.mid.json', { extends: './tsconfig.base.json' }),
    json('configs/tsconfig.base.json', { compilerOptions: { strict: true }, include: ['${configDir}/src'] }),
  ];

  it('the shared-base fixture: one wave per extends level, each config read once, no id read twice', async () => {
    const run = await resolve(SHARED_BASE);
    expect(rowsOf(run).files).toHaveLength(3);
    expect(run.jobs).toHaveLength(4);
    const read = run.reads.flat().map((pair) => `${pair.path} ${pair.variant}`);
    expect(new Set(read).size).toBe(read.length);
    expect(read.toSorted(compareCodeUnits)).toStrictEqual([
      'configs/tsconfig.base.json jsonc', 'configs/tsconfig.lib.json jsonc', 'configs/tsconfig.mid.json jsonc',
      'package.json json',
      'packages/a/tsconfig.json jsonc', 'packages/b/tsconfig.json jsonc', 'packages/c/tsconfig.json jsonc',
    ]);
    // One read per wave after the package.json read: the demanded configs, then each level.
    expect(run.reads.map((pairs) => pairs.length)).toStrictEqual([1, 3, 1, 1, 1]);
    // Only the final job carries every text; each earlier one is short exactly the next level.
    expect(Object.keys(run.jobs.at(-1)?.texts ?? {}).toSorted(compareCodeUnits)).toStrictEqual(read.filter((entry) => entry.endsWith('jsonc')).map((entry) => entry.split(' ')[0] ?? '').toSorted(compareCodeUnits));
  });

  it('store on, cold and warm: the step decodes exactly the node rows of the files it read, never one twice', async () => {
    for (const arm of ['cold', 'warm']) {
      // Each arm its own store, whose decode ledger is the run's; the warm one holds the row sets
      // from an earlier stage, so the measured stage serves them from the store.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      if (arm === 'warm') await stage(SHARED_BASE, { demand: ROUTES_ONLY, store, reads: runStoredReads() });
      const served = readWorkCounters()['rowSet.storeServed'];
      const { declaredReads } = await stagedWithReads(SHARED_BASE, { demand: ROUTES_ONLY, store, reads: runStoredReads() });
      expect(readWorkCounters()['rowSet.storeServed'] - served, arm).toBe(arm === 'warm' ? SHARED_BASE.filter((file) => file.path.endsWith('.json')).length : 0);
      const before = readWorkCounters();
      const answer = await resolveTsconfig({
        roots: [{ id: ROOT_ID, path: ROOT_PATH }],
        files: new Map([[ROOT_ID, new Set(SHARED_BASE.map((file) => file.path))]]),
        declaredReads,
        gitContent: SHARED_BASE.map((file) => ({ root: ROOT_ID, repository: '', path: file.path })),
        compilers: DEFAULT_TSCONFIG_COMPILERS,
        declaredConfigs: [],
        foldsCase: new Map([[ROOT_ID, false]]),
        parse: inProcessTsconfigParse(typescript),
        links: new Map(),
        limits: DEFAULT_LIMITS,
      });
      const after = readWorkCounters();
      expect(answer.outcome, arm).toBe('rows');
      const readFiles = SHARED_BASE.filter((file) => file.path.endsWith('.json'));
      const nodes = readFiles.reduce((sum, file) => {
        const extraction = extractDataRows({ text: file.text ?? '', variant: file.path === PKG ? 'json' : 'jsonc', bom: false }, DEFAULT_PARSE_LIMITS);
        return sum + (extraction.outcome === 'rows' ? extraction.rows.nodes.length : Number.NaN);
      }, 0);
      expect(after['rowSet.rows.decoded'] - before['rowSet.rows.decoded'], arm).toBe(nodes);
      expect(after['store.rows.decoded.repeated'] - before['store.rows.decoded.repeated'], arm).toBe(0);
    }
  });

  it.each([
    ['a parse limit', () => new ParseLimitError('timeMs', 30_000)],
    ['a worker that died holding the job', () => new ParseWorkerDiedError({ exitCode: 134 })],
  ])('%s refuses the family retryably under the error\'s own code', async (_name, fail) => {
    const run = await resolve(onePackage({}), { parse: () => Promise.reject(fail()) });
    expect(refusalOf(run)).toMatchObject({ code: fail().code, retryable: true });
  });

  it('basePath is baseUrl when set, else the directory of the config that set paths (TypeScript\'s getPathsBasePath)', async () => {
    const paths = { '@/*': ['*'] };
    const withBase = rowsOf(await resolve(onePackage({ compilerOptions: { baseUrl: './src', paths, ignoreDeprecations: '6.0' } })));
    const without = rowsOf(await resolve(onePackage({ compilerOptions: { paths } })));
    expect([withBase.paths[0]?.basePath, without.paths[0]?.basePath]).toStrictEqual(['packages/app/src', 'packages/app']);
  });

  it('reads a repeated compilerOptions key as TypeScript does: the earlier one still sets its options', async () => {
    const run = await resolve(withAppText('{"compilerOptions":{"outDir":"out"},"compilerOptions":{"strict":true}}'));
    expect(rowsOf(run).configs.map((row) => row.outDir)).toStrictEqual(['packages/app/out']);
  });

  it('reads a shadowed extends: one outside the root still refuses TSCONFIG_EXTENDS_OUTSIDE_ROOT', async () => {
    const run = await resolve(withAppText('{"extends":"../../../shared/tsconfig.json","extends":"../../tsconfig.json"}', [json('tsconfig.json', {})]));
    expect(refusalOf(run)).toMatchObject({ code: 'TSCONFIG_EXTENDS_OUTSIDE_ROOT', path: APP });
  });

  it('serves TypeScript\'s package scope lookup from the package.json rows it already read, with no second read', async () => {
    const run = await resolve(onePackage({ extends: '@tsconfig/node20/tsconfig.json' }));
    expect(refusalOf(run)).toMatchObject({ code: PARSE_ERRORS, path: APP, retryable: false });
    expect(refusalOf(run).message).toContain('TS6053');
    expect(run.jobs.at(-1)?.texts[PKG]).toBeDefined();
    expect(run.reads.flat().filter((pair) => pair.path === PKG)).toHaveLength(1);
  });

  it('terminates when TypeScript asks for a package.json the step cannot serve: it refuses', async () => {
    // The config's directory holds no package.json, so the scope lookup walks up to the root's,
    // which is excluded; the invoking package.json is another.
    const run = await resolve([
      json(PKG, { name: 'root' }),
      json('packages/app/package.json', { name: 'app', scripts: { typecheck: 'tsc -p ../../configs/tsconfig.json' } }),
      json('configs/tsconfig.json', { extends: '@tsconfig/node20/tsconfig.json', files: ['../packages/app/src/index.ts'] }),
      source('packages/app/src/index.ts'),
    ], {
      routing: dataRoutingFor({ resources: { extractors: { data: { exclude: [PKG] } } } }),
    });
    expect(refusalOf(run)).toMatchObject({ code: DATA_REQUEST_UNROUTED, path: PKG, retryable: false });
    expect(run.jobs.length).toBeLessThanOrEqual(2);
  });
});

describe('the declared set', () => {
  /** The routing: the waiver file routed as json (an include), so it is routed, and not as jsonc. */
  const ROUTED_WAIVER = dataRoutingFor({ resources: { extractors: { data: { include: ['tools/*.json'] } } } });

  it('an undeclared pair throws naming the id, even when routed: the waiver file as jsonc, a demanded config as json', async () => {
    const files = [...onePackage({}), json(WAIVER, { uncovered: [] })];
    const run = await resolve(files, { routing: ROUTED_WAIVER });
    expect(rowsOf(run).configs).toHaveLength(1);
    const declared = run.declaredSets.at(-1) ?? [];
    expect(declared).toContainEqual({ root: ROOT_ID, path: APP, instance: 'data', variant: 'jsonc' });
    expect(declared).toContainEqual({ root: ROOT_ID, path: PKG, instance: 'data', variant: 'json' });
    const { result, declaredReads } = await stagedWithReads(files, { demand: ROUTES_ONLY, routing: ROUTED_WAIVER });
    const handle = declaredReads(declared);
    await expect(handle.read([{ root: ROOT_ID, path: WAIVER, instance: 'data', variant: 'jsonc' }], { tables: ['dataNodes'] })).rejects.toThrow(/test-typecheck-coverage-waiver\.json.*not declared/u);
    await expect(handle.read([{ root: ROOT_ID, path: APP, instance: 'data', variant: 'json' }], { tables: ['dataNodes'] })).rejects.toThrow(/packages\/app\/tsconfig\.json.*not declared/u);
    // The same handle over the run's routes reads the declared pairs.
    const direct = declaredReadsOver(declared, { routing: { data: ROUTED_WAIVER, ts: tsRoutingFor(undefined) }, roots: [rootAt('/repo', { id: ROOT_ID })], routes: (result.derived.dataRoutes ?? []).map((row) => ({ row, id: undefined })), tsRoutes: undefined, read: () => Promise.resolve({ dataNodes: [] }) as never, noRows: () => ({ remedy: '', retryable: false }) });
    await expect(direct.read([{ root: ROOT_ID, path: WAIVER, instance: 'data', variant: 'jsonc' }], { tables: ['dataNodes'] })).rejects.toThrow(/not declared/u);
  });

  it('declares the json pair of every package.json the run holds outside node_modules, and no other json pair', async () => {
    const run = await resolve([...onePackage({}), json('packages/app/package.json', { name: 'app' }), json('node_modules/x/package.json', { name: 'x' })]);
    rowsOf(run);
    const json_ = (run.declaredSets.at(-1) ?? []).filter((pair) => pair.variant === 'json').map((pair) => pair.path);
    expect(json_.toSorted(compareCodeUnits)).toStrictEqual([PKG, 'packages/app/package.json']);
  });
});

/** @returns The refusal of a run over `files` */
async function refused(files: readonly Realized[], options: RunOptions = {}): Promise<TsconfigRefusal> {
  return refusalOf(await resolve(files, options));
}

describe('refusals, each with exactly one outcome', () => {
  it('an extends target that is git content but unrouted: DATA_REQUEST_UNROUTED naming the extending config, the target and the reason', async () => {
    const refusal = await refused(onePackage({ extends: '../../shared/base.json' }, [json('shared/base.json', {})]));
    expect(refusal).toMatchObject({ code: DATA_REQUEST_UNROUTED, path: APP, retryable: false });
    expect(refusal.message).toContain('shared/base.json');
    expect(refusal.message).toMatch(/no rule of resources\.extractors\.data routes it/u);
    expect(refusal.remedy).toMatch(/resources\.extractors\.data as jsonc/u);
  });

  it('names every config of the level that refuses, the first in detail and as its path, the rest bounded and counted', async () => {
    const names = Array.from({ length: 8 }, (_, index) => `tsconfig.${String(index)}.json`);
    const refusal = await refused([
      rootPackage({ build: names.map((name) => `tsc -p ${name}`).join(' && ') }),
      ...names.map((name) => json(name, { extends: './gone.json' })),
    ]);
    expect(refusal).toMatchObject({ code: PARSE_ERRORS, path: names[0] });
    expect(names.filter((name) => refusal.message.includes(`'${name}'`))).toEqual(names.slice(0, 6));
    expect(refusal.message).toContain('7 more');
    expect(refusal.message).toContain('2 not named');
  });

  it('names the configs that cannot be read first, then the others of the level, each with its own code', async () => {
    const run = await resolve([
      rootPackage({ build: 'tsc -p tsconfig.a.json && tsc -p tsconfig.b.json && tsc -p tsconfig.c.json && tsc -p tsconfig.d.json && tsc -p tsconfig.e.json' }),
      json('tsconfig.a.json', { extends: './gone.json' }),
      { path: 'tsconfig.b.json', text: '{' },
      json('tsconfig.c.json', { files: ['../out.ts'] }),
      json('tsconfig.d.json', { files: [], references: [{ path: './gone' }] }),
      { path: 'tsconfig.e.json', text: '{"a": ' },
    ]);
    expect(refusalOf(run)).toMatchObject({ code: 'DATA_PARSE_ERROR', path: 'tsconfig.b.json' });
    expect(refusalOf(run).message).toMatch(/4 more configs of this step are refused: 'tsconfig\.e\.json' \(DATA_PARSE_ERROR\), 'tsconfig\.d\.json' \(TSCONFIG_PARSE_ERRORS\), 'tsconfig\.a\.json' \(TSCONFIG_PARSE_ERRORS\), 'tsconfig\.c\.json' \(TSCONFIG_INPUTS_OUTSIDE_ROOT\)\.$/u);
  });

  it('names two referenced configs that cannot be read by their own paths', async () => {
    const refusal = await refused(onePackage({ files: [], references: [{ path: '../b' }, { path: '../c' }] }, [
      { path: 'packages/b/tsconfig.json', text: '{' }, { path: 'packages/c/tsconfig.json', text: '{' },
    ]));
    expect(refusal).toMatchObject({ code: 'DATA_PARSE_ERROR', path: APP });
    expect(refusal.message).toContain("1 more config of this step is refused: 'packages/c/tsconfig.json' (DATA_PARSE_ERROR).");
  });

  it('a base that cannot be read ends its level: it names what was not readable so far, not the errors of the others', async () => {
    const refusal = await refused([
      rootPackage({ build: 'tsc -p tsconfig.a.json && tsc -p tsconfig.b.json && tsc -p tsconfig.c.json' }),
      json('tsconfig.a.json', { extends: './tsconfig.base.json' }),
      { path: 'tsconfig.b.json', text: '{' },
      json('tsconfig.c.json', { extends: './gone.json' }),
      { path: BASE, text: '{' },
    ]);
    expect(refusal).toMatchObject({ code: 'DATA_PARSE_ERROR', path: 'tsconfig.b.json' });
    expect(refusal.message).toContain(`1 more config of this step is refused: '${BASE}' (DATA_PARSE_ERROR).`);
  });

  it('names a config once, though it refuses for a reference and for its own errors, and each other config with its own code', async () => {
    const refusal = await refused([
      rootPackage({ build: 'tsc -p tsconfig.a.json && tsc -p tsconfig.b.json' }),
      json('tsconfig.a.json', { extends: './gone.json', references: [{ path: './gone' }] }),
      json('tsconfig.b.json', { extends: './gone.json' }),
    ]);
    expect(refusal).toMatchObject({ code: PARSE_ERRORS, path: 'tsconfig.a.json' });
    expect(refusal.message).toMatch(/1 more config of this step is refused: 'tsconfig\.b\.json' \(TSCONFIG_PARSE_ERRORS\)\.$/u);
  });

  it('names every declared config that is not git content', async () => {
    const declared = ['x.json', 'y.json'].map((project): DeclaredTsconfig => ({ root: ROOT_ID, entry: `./${project}`, project }));
    const refusal = await refused([rootPackage({})], { declaredConfigs: declared });
    expect(refusal).toMatchObject({ code: 'TSCONFIG_DECLARED_MISSING', path: 'x.json' });
    expect(refusal.message).toContain("'y.json' (TSCONFIG_DECLARED_MISSING)");
  });

  it('an extends target the credentials rule refuses: DATA_REQUEST_UNROUTED saying so, with a rename remedy, not a routing one', async () => {
    const refusal = await refused(onePackage({ extends: '../../shared/tsconfig.service-account.json' }, [json('shared/tsconfig.service-account.json', {})]));
    expect(refusal).toMatchObject({ code: DATA_REQUEST_UNROUTED, path: APP, retryable: false });
    expect(refusal.message).toContain('shared/tsconfig.service-account.json');
    expect(refusal.message).toMatch(/refused by the credentials rule/u);
    expect(refusal.message).not.toMatch(/no rule of resources\.extractors\.data routes it/u);
    expect(refusal.remedy).toMatch(/rename the file/u);
    expect(refusal.remedy).not.toMatch(/route it in resources\.extractors\.data/u);
  });

  it('an extends target that is excluded: DATA_REQUEST_UNROUTED, reason excluded', async () => {
    const refusal = await refused(onePackage({ extends: '../../configs/tsconfig.base.json' }, [json('configs/tsconfig.base.json', {})]), {
      routing: dataRoutingFor({ resources: { extractors: { data: { exclude: ['configs/**'] } } } }),
    });
    expect(refusal).toMatchObject({ code: DATA_REQUEST_UNROUTED, path: APP });
    expect(refusal.message).toContain('configs/tsconfig.base.json');
    expect(refusal.message).toMatch(/exclude routes it away/u);
  });

  it('an extends target that is gitignored, one inside node_modules, and a package name: TSCONFIG_PARSE_ERRORS, never outside the root', async () => {
    const ignored = await refused(onePackage({ extends: '../../configs/tsconfig.base.json' }, [json('configs/tsconfig.base.json', {})]), { ignored: ['configs/tsconfig.base.json'] });
    const nodeModules = await refused(onePackage({ extends: '../../node_modules/x/tsconfig' }));
    const packageName = await refused(onePackage({ extends: '@scope/config/tsconfig.json' }));
    for (const refusal of [ignored, nodeModules, packageName]) expect(refusal).toMatchObject({ code: PARSE_ERRORS, path: APP, retryable: false });
    expect(ignored.message).toMatch(/TS5083/u);
    expect(nodeModules.message).toMatch(/TS6053/u);
    expect(packageName.message).toMatch(/TS6053/u);
  });

  it('a relative extends above the root, through an ancestor\'s node_modules: TSCONFIG_EXTENDS_OUTSIDE_ROOT, not a probe', async () => {
    const refusal = await refused(onePackage({ extends: '../../../node_modules/@tsconfig/strictest/tsconfig.json' }));
    expect(refusal).toMatchObject({ code: 'TSCONFIG_EXTENDS_OUTSIDE_ROOT', path: APP });
  });

  it('TS18003, whatever its cause: a non-existent include directory, and ignored-only inputs', async () => {
    const missing = await refused(onePackage({ include: ['nothing-here'] }));
    const ignoredOnly = await refused(onePackage({ include: ['gen'] }, [source('packages/app/gen/a.ts')]), { ignored: ['packages/app/gen/a.ts'] });
    for (const refusal of [missing, ignoredOnly]) {
      expect(refusal).toMatchObject({ code: PARSE_ERRORS, path: APP });
      expect(refusal.message).toMatch(/TS18003/u);
    }
  });

  it('an extends outside the root: TSCONFIG_EXTENDS_OUTSIDE_ROOT, with the analysis-root remedy', async () => {
    const refusal = await refused(onePackage({ extends: '../../../shared/tsconfig.json' }));
    expect(refusal).toMatchObject({ code: 'TSCONFIG_EXTENDS_OUTSIDE_ROOT', path: APP, retryable: false });
    expect(refusal.message).toContain('../shared/tsconfig.json');
    expect(refusal.remedy).toMatch(/vibe-agent-toolkit\.config\.yaml/u);
    expect(refusal.remedy).toMatch(/git root/u);
  });

  it('an include outside the root: TSCONFIG_INPUTS_OUTSIDE_ROOT (and not TS18003, which it also causes)', async () => {
    const refusal = await refused(onePackage({ include: ['../../../shared/**/*'] }));
    expect(refusal).toMatchObject({ code: 'TSCONFIG_INPUTS_OUTSIDE_ROOT', path: APP });
    expect(refusal.message).toContain('../shared');
  });

  it('a reference outside the root: TSCONFIG_REFERENCE_OUTSIDE_ROOT', async () => {
    const refusal = await refused(onePackage({ references: [{ path: '../../../other' }] }));
    expect(refusal).toMatchObject({ code: 'TSCONFIG_REFERENCE_OUTSIDE_ROOT', path: APP });
    expect(refusal.message).toContain('../other');
  });

  it('a -p outside the root: TSCONFIG_INVOKED_OUTSIDE_ROOT, before any job', async () => {
    const run = await resolve([rootPackage({ build: 'tsc -p ../elsewhere/tsconfig.json' })]);
    expect(refusalOf(run)).toMatchObject({ code: 'TSCONFIG_INVOKED_OUTSIDE_ROOT', path: PKG });
    expect(refusalOf(run).message).toContain('../elsewhere/tsconfig.json');
    expect(run.jobs).toStrictEqual([]);
  });

  it('names every project outside the root once', async () => {
    const refusal = await refused([rootPackage({ a: 'tsc -p ../x.json && tsc -p ../y.json', b: 'tsc -p ../y.json && tsc -p ../x.json' })]);
    expect(refusal).toMatchObject({ code: 'TSCONFIG_INVOKED_OUTSIDE_ROOT', path: PKG });
    expect(refusal.message).toContain(`script "a" in '${PKG}' compiles the project '../x.json'`);
    expect(refusal.message).toContain("1 more config of this step is refused: '../y.json' (TSCONFIG_INVOKED_OUTSIDE_ROOT).");
  });

  it('a defective demanded config refuses naming its pair code; a refused one is retryable', async () => {
    const defective = await refused(onePackage({}).map((file) => (file.path === APP ? { path: APP, text: '{' } : file)));
    expect(defective).toMatchObject({ code: 'DATA_PARSE_ERROR', path: APP, retryable: false });
    const timedOut = await refused(onePackage({}), {
      extractor: extractorOf((variant) => (variant === 'jsonc' ? new ParseLimitError('timeMs', DEFAULT_PARSE_LIMITS.timeMs, DEFAULT_PARSE_LIMITS.timeMs + 1) : undefined)),
    });
    expect(timedOut).toMatchObject({ code: 'PARSE_LIMIT_EXCEEDED', path: APP, retryable: true });
  });

  it('a defective extends target refuses at the extending config, naming the target', async () => {
    const refusal = await refused(onePackage({ extends: '../../tsconfig.base.json' }, [{ path: BASE, text: '{"a": ' }]));
    expect(refusal).toMatchObject({ code: 'DATA_PARSE_ERROR', path: APP });
    expect(refusal.message).toContain(BASE);
  });

  it('a reference to a config that is not git content refuses TSCONFIG_PARSE_ERRORS naming it, whether absent or ignored, and never reads an ignored one', async () => {
    const absent = await refused(onePackage({ references: [{ path: '../gone' }] }));
    const ignored = await resolve(onePackage({ references: [{ path: '../gen' }] }, [json('packages/gen/tsconfig.json', {})]), { ignored: ['packages/gen/tsconfig.json'] });
    expect(absent).toMatchObject({ code: PARSE_ERRORS, path: APP });
    expect(absent.message).toContain('packages/gone/tsconfig.json');
    expect(refusalOf(ignored)).toMatchObject({ code: PARSE_ERRORS, path: APP });
    expect(refusalOf(ignored).message).toContain('not git content');
    expect(ignored.reads.flat().map((pair) => pair.path)).not.toContain('packages/gen/tsconfig.json');
  });

  it('store on: a row set evicted before a declared read throws the row-set eviction for the lane to retry', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const seams = evictingFirstDeclaredRead(store);
    const error = await resolve(onePackage({}), { store, seams }).catch((caught: unknown) => caught);
    expect(isStoredRowsEvicted(error)).toBe(true);
  });
});

/** TypeScript's diagnostic message table: internal, mutable, read by every diagnostic it builds. */
interface DiagnosticTable {
  readonly Diagnostics: Record<string, { message: string }>;
  createCompilerDiagnostic(message: { message: string }, ...args: string[]): { messageText: string };
}

describe('classification never reads TypeScript\'s diagnostic text', () => {
  /** A config per refusal the job's answer decides: three outside the root, two parse errors. */
  const CASES: ReadonlyArray<readonly Realized[]> = [
    onePackage({ extends: '../../../shared/tsconfig.json' }),
    onePackage({ include: ['../../../shared/**/*'] }),
    onePackage({ references: [{ path: '../../../other' }] }),
    onePackage({ extends: '@scope/config/tsconfig.json' }),
    onePackage({ include: ['nothing-here'] }),
  ];

  // The job carries no message text (an error is a code and a category), so no seam in the step can
  // replace it: the seam is TypeScript's own table, every message set to one constant while the
  // same parses run. Red if anything downstream of the parse classified by a message's wording.
  it('every refusal is the same with every TypeScript diagnostic message replaced by a constant', async () => {
    const CONSTANT = 'constant diagnostic text';
    const table = typescript as unknown as DiagnosticTable;
    const before = await mapRefusals(CASES);
    const saved = Object.values(table.Diagnostics).map((entry) => [entry, entry.message] as const);
    for (const [entry] of saved) entry.message = CONSTANT;
    try {
      // Positive control: a diagnostic TypeScript builds now says the constant.
      expect(table.createCompilerDiagnostic(table.Diagnostics['File_0_not_found'] ?? { message: '' }, 'x').messageText).toBe(CONSTANT);
      expect(await mapRefusals(CASES)).toStrictEqual(before);
    } finally {
      for (const [entry, message] of saved) entry.message = message;
    }
    expect(before.map((refusal) => refusal.code)).toStrictEqual(['TSCONFIG_EXTENDS_OUTSIDE_ROOT', 'TSCONFIG_INPUTS_OUTSIDE_ROOT', 'TSCONFIG_REFERENCE_OUTSIDE_ROOT', PARSE_ERRORS, PARSE_ERRORS]);
  });
});

/** @returns Each case's refusal, in order */
async function mapRefusals(cases: ReadonlyArray<readonly Realized[]>): Promise<TsconfigRefusal[]> {
  const refusals: TsconfigRefusal[] = [];
  for (const files of cases) refusals.push(refusalOf(await resolve(files)));
  return refusals;
}

// ── Workspace links: the job is handed its root's table, built from the workspace step ──

/** A pnpm workspace: `app` declares `@acme/base` and extends its config by package name. */
function linkedWorkspace(workspaceYaml = 'packages:\n  - packages/*\n'): Realized[] {
  return [
    json(PKG, { name: 'root', private: true, packageManager: 'pnpm@9.0.0', scripts: { typecheck: 'tsc -p packages/app' } }),
    { path: 'pnpm-workspace.yaml', text: workspaceYaml },
    json('packages/app/package.json', { name: 'app', devDependencies: { '@acme/base': 'workspace:*' } }),
    json(APP, { extends: '@acme/base/tsconfig.json', include: ['src'] }),
    source('packages/app/src/index.ts'),
    json('packages/base/package.json', { name: '@acme/base' }),
    json('packages/base/tsconfig.json', { compilerOptions: { outDir: './dist' } }),
  ];
}

const TSCONFIG_ONLY: RowSetDemand = { ...ROUTES_ONLY, dataRoutes: false, tsconfig: true, tsResolve: false };

/** Stage `files` with only the tsconfig family named: the stage runs the workspace step for the links. */
async function stagedTsconfig(files: readonly Realized[], demand: RowSetDemand = TSCONFIG_ONLY): Promise<{ answer: TsconfigAnswer | undefined; jobs: TsconfigJobInput[]; published: boolean; workspace: unknown }> {
  const jobs: TsconfigJobInput[] = [];
  const result = staged(await stage(files, {
    demand,
    tsconfig: { gitContent: files.map((file) => ({ root: ROOT_ID, repository: '', path: file.path })), compilers: DEFAULT_TSCONFIG_COMPILERS, declaredConfigs: () => [], parse: inProcessTsconfigParse(typescript, jobs) },
  }));
  return { answer: result.tsconfig, jobs, published: 'workspace' in result, workspace: result.workspace };
}

describe('workspace links', () => {
  it('hands every job its root\'s table, and an empty one to a root with none', async () => {
    const table = workspaceLinks(
      [{ root: ROOT_ID, path: 'packages/app/package.json', dir: 'packages/app', name: 'app', version: null, private: null, workspaceRoot: false }],
      [{ root: ROOT_ID, path: 'packages/app/package.json', field: 'devDependencies', name: '@acme/base', range: 'workspace:*', targetPath: 'packages/base/package.json', protocol: 'workspace' }],
      false,
    );
    const linked = await resolve(linkedWorkspace(), { links: new Map([[ROOT_ID, table]]) });
    expect(rowsOf(linked).extends).toStrictEqual([{ root: ROOT_ID, config: APP, ordinal: 0, path: 'packages/base/tsconfig.json' }]);
    expect(linked.jobs.map((job) => job.facts.links)).toStrictEqual(linked.jobs.map(() => table));
    const none = await resolve(onePackage({ include: ['src'] }));
    expect(none.jobs.map((job) => job.facts.links)).toStrictEqual([NO_WORKSPACE_LINKS]);
  });

  it('a tsconfig-only stage runs the workspace step for the links, canonical answers, and publishes no workspace rows', async () => {
    const { answer, published } = await stagedTsconfig(linkedWorkspace());
    expect(published).toBe(false);
    expect(answer).toMatchObject({ outcome: 'rows' });
    const rows = answer?.outcome === 'rows' ? answer.rows : undefined;
    expect(rows?.extends).toStrictEqual([{ root: ROOT_ID, config: APP, ordinal: 0, path: 'packages/base/tsconfig.json' }]);
    expect(rows?.configs).toMatchObject([{ path: APP, outDir: 'packages/base/dist' }]);
  });

  it('a workspace root that refuses has no links: TS6053 at the extending config', async () => {
    // A key written twice under `packages`: pnpm's loader refuses it, so the workspace step refuses the root.
    const duplicated = linkedWorkspace('packages:\n  - packages/*\npackages:\n  - packages/*\n');
    const { answer, jobs } = await stagedTsconfig(duplicated);
    expect((await stagedTsconfig(duplicated, { ...TSCONFIG_ONLY, workspace: true })).workspace).toMatchObject({ outcome: 'refused', refusal: { code: 'WORKSPACE_DUPLICATE_KEY' } });
    expect(jobs.map((job) => job.facts.links)).toStrictEqual(jobs.map(() => NO_WORKSPACE_LINKS));
    expect(answer).toMatchObject({ outcome: 'refused', refusal: { code: PARSE_ERRORS, path: APP } });
    expect(answer?.outcome === 'refused' ? answer.refusal.message : '').toMatch(/TS6053/u);
  });
});


/** A build config no script compiles, referencing a composite one. */
const LIB_BUILD = 'packages/lib/tsconfig.build.json';
const REF = 'packages/ref/tsconfig.json';

/** {@link onePackage} plus the library's build config and the config it references. */
const DECLARED_FIXTURE: readonly Realized[] = onePackage({ files: ['src/index.ts'] }, [
  json(LIB_BUILD, { files: ['src/index.ts'], references: [{ path: '../ref' }] }),
  source('packages/lib/src/index.ts'),
  json(REF, { files: ['src/r.ts'], compilerOptions: { composite: true } }),
  source('packages/ref/src/r.ts'),
]);

/** @returns An entry `./<project>` placed under `root` */
function declaredAt(project: string, root: string = ROOT_ID): DeclaredTsconfig {
  return { entry: `./${project}`, root, project };
}

/** @returns An entry placed under no root, charged to `root` */
function declaredOutside(entry: string, root: string = ROOT_ID): DeclaredTsconfig {
  return { entry, root, outside: true };
}

describe('declared configs (resources.typescript.configs)', () => {
  it('join level 0 after the invoked configs, each once, with their references closure', async () => {
    const run = await resolve(DECLARED_FIXTURE, { declaredConfigs: [declaredAt(LIB_BUILD), declaredAt(APP)] });
    // Level 0 is the invoked app, then the declared library; the app, declared too, is not demanded twice.
    expect(run.jobs[0]?.subjects).toEqual([APP, LIB_BUILD]);
    expect(rowsOf(run).configs.map((row) => row.path)).toEqual([APP, LIB_BUILD, REF]);
    expect(rowsOf(run).closure.filter((row) => row.config === LIB_BUILD).map((row) => [row.member, row.distance])).toEqual([[LIB_BUILD, 0], [REF, 1]]);
  });

  it('name a config as a `tsc -p` argument does: a directory holds tsconfig.json, and `.` is the root\'s', async () => {
    const files = [...DECLARED_FIXTURE, json('tsconfig.json', { files: ['packages/app/src/index.ts'] })];
    const run = await resolve(files, { declaredConfigs: [declaredAt('packages/ref'), { entry: '.', root: ROOT_ID, project: '.' }] });
    expect(run.jobs[0]?.subjects).toEqual([APP, REF, 'tsconfig.json']);
  });

  it('join when the root holds no package.json at all', async () => {
    const files = DECLARED_FIXTURE.filter((file) => file.path !== PKG);
    expect(rowsOf(await resolve(files, { declaredConfigs: [declaredAt(LIB_BUILD)] })).configs.map((row) => row.path)).toEqual([LIB_BUILD, REF]);
  });

  it('a name the default route misses needs a jsonc route: DATA_REQUEST_UNROUTED without it', async () => {
    const files = [...DECLARED_FIXTURE, json('packages/lib/build.json', { files: ['src/index.ts'] })];
    const declaredConfigs = [declaredAt('packages/lib/build.json')];
    expect(await refused(files, { declaredConfigs })).toMatchObject({ code: DATA_REQUEST_UNROUTED, path: 'packages/lib/build.json' });
    const routing = dataRoutingFor({ resources: { extractors: { data: { jsonc: ['packages/lib/build.json'] } } } });
    expect(rowsOf(await resolve(files, { declaredConfigs, routing })).configs.map((row) => row.path)).toEqual([APP, 'packages/lib/build.json']);
  });

  it.each([
    ['under no root', [declaredOutside('../x/tsconfig.json')], [], 'TSCONFIG_DECLARED_OUTSIDE_ROOT', '../x/tsconfig.json'],
    ['absent', [declaredAt('packages/none/tsconfig.json')], [], 'TSCONFIG_DECLARED_MISSING', 'packages/none/tsconfig.json'],
    ['gitignored', [declaredAt(LIB_BUILD)], [LIB_BUILD], 'TSCONFIG_DECLARED_MISSING', LIB_BUILD],
    ['under node_modules, though listed', [declaredAt('node_modules/x/tsconfig.json')], [], 'TSCONFIG_DECLARED_MISSING', 'node_modules/x/tsconfig.json'],
  ] as const)('refuse the family for an entry %s, at the entry or its config', async (_label, declaredConfigs, ignored, code, path) => {
    const files = [...DECLARED_FIXTURE, json('node_modules/x/tsconfig.json', { files: [] })];
    const refusal = await refused(files, { declaredConfigs, ignored });
    expect(refusal).toMatchObject({ code, path, root: ROOT_ID, retryable: false });
    expect(refusal.message).toContain(path);
  });

  it('refuse in the family\'s order per root: an invoked outside-root project first, then an outside entry before a missing one, both before a references target', async () => {
    const both = [declaredAt('none.json'), declaredOutside('../x/tsconfig.json')];
    const leaving = DECLARED_FIXTURE.map((file) => (file.path === PKG ? rootPackage({ typecheck: 'tsc -p ../out/tsconfig.json' }) : file));
    expect(await refused(leaving, { declaredConfigs: both })).toMatchObject({ code: 'TSCONFIG_INVOKED_OUTSIDE_ROOT' });
    expect(await refused(DECLARED_FIXTURE, { declaredConfigs: both })).toMatchObject({ code: 'TSCONFIG_DECLARED_OUTSIDE_ROOT' });
    const dangling = onePackage({ files: ['src/index.ts'], references: [{ path: '../ghost' }] });
    expect(await refused(dangling)).toMatchObject({ code: PARSE_ERRORS });
    expect(await refused(dangling, { declaredConfigs: [declaredAt('none.json')] })).toMatchObject({ code: 'TSCONFIG_DECLARED_MISSING' });
  });

  it('belong to the step of their own root only, in a two-root run', async () => {
    // Placed under root-1: root-2 (which lists nothing) never demands it, so the run answers.
    const mine = await resolve(DECLARED_FIXTURE, { secondRoot: true, declaredConfigs: [declaredAt(LIB_BUILD)] });
    expect(rowsOf(mine).configs.map((row) => row.path)).toEqual([APP, LIB_BUILD, REF]);
    // Charged to root-2: root-1 answers, and root-2's own step refuses it.
    expect(await refused(DECLARED_FIXTURE, { secondRoot: true, declaredConfigs: [declaredOutside('../x.json', SECOND_ROOT.id)] })).toMatchObject({ code: 'TSCONFIG_DECLARED_OUTSIDE_ROOT', root: SECOND_ROOT.id });
  });
});
