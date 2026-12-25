/**
 * Stored reduce, end to end over the data stage and a fake store: a config's answer is stored under
 * the calls it made, validated against the current tree, and served when every call still answers as
 * recorded; otherwise it is computed and filed. Runs over fakes (the tsconfig job in process, the
 * vendored TypeScript loaded once): well under half a second a file.
 *
 * Planted reds, each seeded once, seen failing, and reverted. The observable that goes red, and why
 * a correct build stays green, are named at the test:
 *
 * - tsconfig order: parsing before validating (computing before serving in the walk (`#answerLevel`)) calls the
 *   fake parse on a fully served run.
 * - resolve order: reading (loading TypeScript, asking the handle for rows) ahead of validation loads
 *   TypeScript and asks the handle for `ts_imports` rows on a fully served run.
 * - write scan: skipping `rootPlaceIn` files a subject holding the real root path.
 * - switching back: keeping one candidate per subject serves state A the third run from nothing.
 * - served refusal: returning a served refusal before the miss's requests answered.
 * - key order: digesting a re-encoded document instead of the stored text changes the digest.
 * - input bytes: dropping the `limits` call serves a subject stored under another cap.
 * - two roots: one `serveReduce` over both roots' subjects with the first root's answers.
 * - declared places: skipping `identify` for served subjects drops a served defect's place.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { readWorkCounters, safePath, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { callsDigest } from '@vibe-agent-toolkit/utils/recorded-calls';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import { NO_DATA_STAGE_SEAMS, rowSetDefectIssues, type DataStageSeams, type RowSetDemand } from '../src/projection/data-stage.js';
import { isStoredRowsEvicted } from '../src/projection/query-projection.js';
import { __resetReduceOutcomesDumpForTest, installReduceOutcomesDump, writeReduceOutcomesDump } from '../src/projection/reduce-outcomes-dump.js';
import { dataRoutingFor } from '../src/projection/router.js';
import type { ReduceCandidate, ReduceSubjectId, ReduceWrite } from '../src/projection/store.js';
import { reduceKeyOf } from '../src/projection/stored-reduce.js';
import type { DeclaredTsconfig } from '../src/projection/tsconfig-declared.js';
import type { TsconfigJobInput } from '../src/projection/tsconfig-parse.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../src/schemas/projection-tsconfig.js';
import { ReduceOutcomesDumpSchema } from '../src/schemas/reduce-outcomes.js';
import type * as VendoredTypeScriptModule from '../src/vendored-typescript.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { extractorOf, inProcessTsconfigParse, stage, staged, type Realized } from './helpers/data-stage-fixture.js';

/** How many times the vendored TypeScript was asked for since the last reset. */
const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/vendored-typescript.js', async (original) => {
  const real = await original<typeof VendoredTypeScriptModule>();
  return { ...real, loadVendoredTypeScript: () => { loads.count += 1; return real.loadVendoredTypeScript(); } };
});

const BOTH: RowSetDemand = { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: true };
const TSCONFIG_ONLY: RowSetDemand = { ...BOTH, tsResolve: false };
const NO_TS_DEMAND: RowSetDemand = { tables: ['dataFiles'], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false };

/** The vendored TypeScript, in process, for the tsconfig parse the stage is handed. */
const typescript: VendoredTypeScriptModule.VendoredTypeScript = await loadVendoredTypeScript();

afterEach(() => {
  __resetReduceOutcomesDumpForTest();
});

/** Code-unit order, for comparing sets of names. */
function byText(a: string, b: string): number {
  return a.localeCompare(b);
}

/** A workspace root running `tsc -p tsconfig.json` over two files. */
function project(overrides: Record<string, string> = {}): Realized[] {
  const files: Record<string, string> = {
    'package.json': '{"name": "root", "scripts": {"build": "tsc -p tsconfig.json"}}\n',
    'tsconfig.json': '{"include": ["src"]}\n',
    'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
    'src/b.ts': 'export const b = 1;\n',
    ...overrides,
  };
  return Object.entries(files).map(([path, text]) => ({ path, text }));
}

/** What one staged run did. */
interface Run {
  readonly result: ReturnType<typeof staged>;
  /** The parse jobs handed to the fake tsconfig parse. */
  readonly jobs: TsconfigJobInput[];
  /** Each counter this run moved, by name. */
  readonly moved: Partial<Record<WorkCounter, number>>;
  /** The relations of every declared read the run made. */
  readonly declaredReads: number;
  /** How many times the vendored TypeScript was loaded during the run. */
  readonly tsLoads: number;
}

interface RunOptions {
  store?: FakeFactStore;
  demand?: RowSetDemand;
  reduceTier?: 'on' | 'off';
  parse?: (job: TsconfigJobInput) => never;
  inputBytes?: number;
  routing?: ReturnType<typeof dataRoutingFor>;
  seams?: DataStageSeams;
  /** The project's declared configs, as `declaredTsconfigsOf` places them; none unless given. */
  declaredConfigs?: readonly DeclaredTsconfig[];
}

/** Stage `files` over `store` (none: store off) with the in-process tsconfig parse. */
async function run(files: readonly Realized[], options: RunOptions = {}): Promise<Run> {
  const jobs: TsconfigJobInput[] = [];
  const parse = options.parse ?? inProcessTsconfigParse(typescript, jobs);
  const before = readWorkCounters();
  let declaredReads = 0;
  loads.count = 0;
  const extractor = options.inputBytes === undefined ? extractorOf() : { ...extractorOf(), limits: { ...DEFAULT_PARSE_LIMITS, inputBytes: options.inputBytes } };
  const result = staged(await stage(files, {
    demand: options.demand ?? BOTH,
    extractor,
    seams: options.seams ?? { afterWrite: () => undefined, beforeValues: () => undefined, beforeDeclaredRead: () => { declaredReads += 1; }, beforeReducedRead: () => undefined, beforeReducedWrite: () => undefined },
    ...(options.routing === undefined ? {} : { routing: options.routing }),
    ...(options.store === undefined ? {} : { store: options.store }),
    ...(options.reduceTier === undefined ? {} : { reduceTier: options.reduceTier }),
    tsconfig: { gitContent: files.map((file) => ({ root: file.root ?? 'root-1', repository: '', path: file.path })), compilers: DEFAULT_TSCONFIG_COMPILERS, declaredConfigs: () => options.declaredConfigs ?? [], parse },
  }));
  const after = readWorkCounters();
  const moved: Partial<Record<WorkCounter, number>> = {};
  for (const name of Object.keys(after) as WorkCounter[]) {
    const delta = after[name] - before[name];
    if (delta !== 0) moved[name] = delta;
  }
  return { result, jobs, moved, declaredReads, tsLoads: loads.count };
}

/** @returns What a staged run answered: both steps' rows and the version that answered */
function rowsOf(result: Run['result']): unknown {
  const tsconfig = result.tsconfig?.outcome === 'rows' ? { typescript: result.tsconfig.typescript, rows: result.tsconfig.rows } : result.tsconfig;
  const resolve = result.tsResolve?.outcome === 'rows' ? { typescript: result.tsResolve.typescript, rows: result.tsResolve.rows } : result.tsResolve;
  return { tsconfig, resolve };
}

/** @returns The outcome of the one subject named, in either step */
function outcomeOf(result: Run['result'], step: 'tsconfig' | 'tsResolve', subject: string, root = 'root-1'): string | undefined {
  return result.reduces[step].get(`${root}:${subject}`);
}

/** @returns How many stored reduce answers the store holds */
function storedCount(store: FakeFactStore): number {
  return Object.keys(store.reduceLedgerBytes()).length;
}

/** A store that records each write's held keys. */
class HeldRecordingStore extends FakeFactStore {
  readonly held: string[][] = [];
  readonly writes: ReduceWrite[][] = [];
  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    this.writes.push([...writes]);
    this.held.push([...held]);
    return super.writeReduces(writes, held);
  }
}

/** A store whose writes of the stored reduces fail once told to. */
class FailingWriteStore extends FakeFactStore {
  failing = false;
  /** What a write that files an answer throws while failing. */
  fault: Error = Object.assign(new Error('the write failed'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  /** A re-stamp alone is best-effort: while failing, it reports that it did not land, as a backend does. */
  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    if (!this.failing) return super.writeReduces(writes, held);
    return writes.length === 0 ? Promise.resolve(false) : Promise.reject(this.fault);
  }
}

/** A store whose reads, once told to, hand back every candidate under a key that is not the digest of its calls. */
class KeyAlteringStore extends FakeFactStore {
  altering = false;
  override readReduces(subjects: readonly ReduceSubjectId[], limit: number): Promise<ReadonlyMap<string, readonly ReduceCandidate[]>> {
    return super.readReduces(subjects, limit).then((found) => (this.altering
      ? new Map([...found].map(([subject, candidates]) => [subject, candidates.map((candidate) => ({ ...candidate, key: `${candidate.key}x` }))] as const))
      : found));
  }
}

/** A store that, once told to, files every document of both steps as text no strict schema reads back. */
class DocumentCorruptingStore extends FakeFactStore {
  corrupting = false;
  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    return super.writeReduces(this.corrupting ? writes.map((write) => ({ ...write, document: '{' })) : writes, held);
  }
}

/** A store that rewrites each filed tsconfig document's keys in reverse order, and each resolve answer's anchor to match. */
class ReorderingStore extends FakeFactStore {
  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    const reordered = (text: string): string => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, unknown>).reverse()));
    const anchors = new Map(writes.filter((write) => write.reduce === 'tsconfig').map((write) => [callsDigest(write.document), callsDigest(reordered(write.document))] as const));
    // The resolve answers are filed as if made over the reordered documents, so each carries the key of its own calls.
    const rekeyed = (write: ReduceWrite): ReduceWrite => ({ ...write, key: reduceKeyOf(write, write.calls) });
    return super.writeReduces(writes.map((write) => (write.reduce === 'tsconfig'
      ? { ...write, document: reordered(write.document) }
      : rekeyed({ ...write, anchor: anchors.get(write.anchor) ?? write.anchor, calls: [...anchors].reduce((calls, [from, to]) => calls.replaceAll(from, to), write.calls) }))), held);
  }
}

const REFUSING_CONFIG = '{"include": ["nothing/**"]}\n';

describe('serving a stored answer', () => {
  it('computes every subject cold (absent), then serves both steps warm without a parse', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cold = await run(project(), { store });
    expect(outcomeOf(cold.result, 'tsconfig', 'tsconfig.json')).toBe('absent');
    expect(outcomeOf(cold.result, 'tsResolve', 'tsconfig.json')).toBe('absent');
    const warm = await run(project(), { store, parse: () => { throw new Error('the parse must not run when every config is served'); } });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(warm.moved['reduce.tsconfig.subjectsServed']).toBe(1);
    expect(warm.moved['reduce.tsResolve.subjectsServed']).toBe(1);
    expect(warm.moved['reduce.tsResolve.subjectsRecomputed']).toBeUndefined();
    expect(warm.moved['resolve.ts.configs']).toBe(1);
  });

  it('answers the same rows served as computed with the store off', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const off = await run(project());
    await run(project(), { store });
    const warm = await run(project(), { store });
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(off.result));
  });

  // Red (resolve order): reading ahead of validation, `RootResolution.resolve` asking `facadeOf()`
  // before `#serve`, loads TypeScript on a fully served run. A correct build loads it only when a
  // subject misses, so a warm run's load count is 0.
  it('loads no TypeScript and asks the handle for no rows when every subject is served', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    const warm = await run(project(), { store });
    const tsconfigOnly = await run(project(), { store, demand: TSCONFIG_ONLY });
    expect(warm.tsLoads).toBe(0);
    // The reads the workspace and tsconfig steps make are the same with and without the resolve step: it asks the handle for none.
    expect(warm.declaredReads).toBe(tsconfigOnly.declaredReads);
    expect(warm.jobs).toHaveLength(0);
  });

  // Red (tsconfig order): computing before serving calls the parse on a warm run: the
  // fake parse in the first test throws, here the jobs recorded are not empty.
  it('runs no parse job for a served closure, and one job over only the missed subjects otherwise', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({ 'package.json': '{"name": "root", "scripts": {"a": "tsc -p tsconfig.json", "b": "tsc -p packages/x/tsconfig.json"}}\n', 'packages/x/tsconfig.json': '{"include": ["src"]}\n', 'packages/x/src/x.ts': 'export const x = 1;\n' });
    await run(files, { store });
    const edited = files.map((file) => (file.path === 'packages/x/tsconfig.json' ? { ...file, text: '{"include": ["src"], "compilerOptions": {"strict": true}}\n' } : file));
    const warm = await run(edited, { store });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(warm.result, 'tsconfig', 'packages/x/tsconfig.json')).toBe('absent');
    expect(warm.jobs).toHaveLength(1);
    expect(warm.jobs[0]?.subjects).toStrictEqual(['packages/x/tsconfig.json']);
  });
});

describe('why a subject was computed', () => {
  it('names changed when every candidate fails, and absent when none is stored', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    // A file added under `src` changes what the config's file listing answers; its text, so its resolve key, does not move.
    const listing = await run(project({ 'src/c.ts': 'export const c = 1;\n' }), { store });
    expect(outcomeOf(listing.result, 'tsconfig', 'tsconfig.json')).toBe('changed');
    // A changed source moves only what the resolve subject read.
    const source = await run(project({ 'src/b.ts': 'export const b = 2;\nexport const more = 3;\n' }), { store });
    expect(outcomeOf(source.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(source.result, 'tsResolve', 'tsconfig.json')).toBe('changed');
    expect(source.moved['reduce.tsResolve.recomputed.changed']).toBe(1);
    expect(source.moved['reduce.tsResolve.subjectsRecomputed']).toBe(1);
  });

  // Red: returning early when nothing was computed leaves the served keys unstamped, so a live set that
  // is served every run becomes the oldest in the ledger and is the first another run's write evicts.
  it('re-stamps the keys a fully served run held, in one write that files no answer', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    const filed = store.writeReducesCalls;
    const warm = await run(project(), { store });
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(store.writeReducesCalls - filed).toBe(1);
    expect(storedCount(store)).toBe(2);
  });

  it('names rootDependent for a computed subject that depends on the root, and never writes it', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({ 'tsconfig.json': '{"include": ["src"], "compilerOptions": {"outDir": "../out"}}\n' });
    const first = await run(files, { store });
    expect(outcomeOf(first.result, 'tsconfig', 'tsconfig.json')).toBe('rootDependent');
    expect(first.moved['reduce.tsconfig.recomputed.rootDependent']).toBe(1);
    expect(first.moved['reduce.tsconfig.rootDependent.output']).toBe(1);
    expect(store.writeReducesCalls).toBe(0);
    expect(storedCount(store)).toBe(0);
    const second = await run(files, { store });
    expect(outcomeOf(second.result, 'tsconfig', 'tsconfig.json')).toBe('rootDependent');
  });

  // Red: restoring `dependent.add('outside-question')` in the resolve handle's `outside` makes the second run
  // recompute, because TypeScript asks `/vat/vat-ro/<peer>` (the first 11 characters of a member's real path) for a peer dependency.
  it('serves a resolve subject that reaches a workspace member with peerDependencies on the second run', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({
      'package.json': '{"name": "root", "workspaces": ["packages/*"], "dependencies": {"lib": "workspace:*"}, "scripts": {"build": "tsc -p tsconfig.json"}}\n',
      'packages/lib/package.json': '{"name": "lib", "version": "1.0.0", "exports": {".": "./index.ts"}, "peerDependencies": {"peerdep": "*"}}\n',
      'packages/lib/index.ts': 'export const lib = 1;\n',
      'src/a.ts': "import { b } from './b';\nimport { lib } from 'lib';\nexport const a = b + lib;\n",
    });
    const first = await run(files, { store });
    expect(JSON.stringify(rowsOf(first.result))).toContain('"targetKind":"member"');
    expect(outcomeOf(first.result, 'tsResolve', 'tsconfig.json')).toBe('absent');
    const second = await run(files, { store });
    expect(outcomeOf(second.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(second.moved['reduce.tsResolve.recomputed.rootDependent']).toBeUndefined();
    expect(second.moved['reduce.tsResolve.subjectsRecomputed']).toBeUndefined();
    expect(rowsOf(second.result)).toStrictEqual(rowsOf(first.result));
  });

  // An absolute import outside the root is answered absent by rule, so it decides nothing about the root: served on the second run.
  it('serves a resolve subject that imports an absolute path outside the root on the second run', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({ 'src/a.ts': "import { b } from './b';\nimport { o } from '/elsewhere/outside';\nexport const a = b + o;\n" });
    await run(files, { store });
    const second = await run(files, { store });
    expect(outcomeOf(second.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(second.moved['reduce.tsResolve.recomputed.rootDependent']).toBeUndefined();
  });

  it('names storeOff with no store, or with the tier off, and touches no reduce method then', async () => {
    const none = await run(project());
    expect(outcomeOf(none.result, 'tsconfig', 'tsconfig.json')).toBe('storeOff');
    expect(outcomeOf(none.result, 'tsResolve', 'tsconfig.json')).toBe('storeOff');
    expect(none.moved['reduce.tsconfig.recomputed.storeOff']).toBe(1);
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const off = await run(project(), { store, reduceTier: 'off' });
    expect(outcomeOf(off.result, 'tsconfig', 'tsconfig.json')).toBe('storeOff');
    expect([store.readReducesCalls, store.writeReducesCalls]).toStrictEqual([0, 0]);
  });
});

describe('the write scan', () => {
  // Red: skipping `rootPlaceIn` in `writeScanFactory` files a subject whose paths row holds the real
  // root. A correct build refuses that subject's write and reports it absolute-in-write.
  it('refuses to write a subject holding the real root and reports it rootDependent', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({ 'tsconfig.json': '{"include": ["src"], "compilerOptions": {"paths": {"x": ["/repo/src/a.ts"]}}}\n' });
    const first = await run(files, { store });
    expect(outcomeOf(first.result, 'tsconfig', 'tsconfig.json')).toBe('rootDependent');
    expect(first.moved['reduce.tsconfig.rootDependent.absoluteInWrite']).toBe(1);
    expect(storedCount(store)).toBe(0);
  });
});

describe('switching back', () => {
  // Red: reading one candidate per subject (`REDUCE_CANDIDATE_LIMIT = 1`) cannot serve state A on
  // the third run, whose answer is the older of the two candidates.
  it('serves state A on the third run of A, B, A', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const a = project();
    const b = project({ 'src/c.ts': 'export const c = 1;\n' });
    expect(outcomeOf((await run(a, { store })).result, 'tsconfig', 'tsconfig.json')).toBe('absent');
    expect(outcomeOf((await run(b, { store })).result, 'tsconfig', 'tsconfig.json')).toBe('changed');
    expect(outcomeOf((await run(a, { store })).result, 'tsconfig', 'tsconfig.json')).toBe('served');
  });
});

describe('refusals', () => {
  // Red: returning a served refusal before requesting. The run carries a served config that refuses
  // and a new one that needs a parse job; the job runs before the refusal.
  it('answers a miss before the served refusal of the same run, and the refusal equals a cold run\'s', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const one = project({ 'tsconfig.json': REFUSING_CONFIG });
    const cold = await run(one, { store });
    expect(cold.result.tsconfig?.outcome).toBe('refused');
    const two = project({
      'tsconfig.json': REFUSING_CONFIG,
      'package.json': '{"name": "root", "scripts": {"a": "tsc -p tsconfig.json", "b": "tsc -p packages/x/tsconfig.json"}}\n',
      'packages/x/tsconfig.json': '{"include": ["src"]}\n',
      'packages/x/src/x.ts': 'export const x = 1;\n',
    });
    const warm = await run(two, { store });
    expect(warm.jobs).toHaveLength(1);
    const coldTwo = await run(two);
    expect(warm.result.tsconfig).toMatchObject({ outcome: 'refused' });
    expect(warm.result.tsconfig).toStrictEqual(coldTwo.result.tsconfig);
  });

  // Red seen: the served documents' references were demanded before the misses computed, so the
  // served `b` put its refusing reference `d` ahead of the computed `a`'s `c`: warm named `d`, cold `c`.
  it('names the same refusal warm and cold when two referenced configs refuse', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const tree = (a: string): Realized[] => [
      { path: 'package.json', text: '{"name": "root", "scripts": {"build": "tsc -p a/tsconfig.json && tsc -p b/tsconfig.json"}}\n' },
      { path: 'a/tsconfig.json', text: `{"files": ["a.ts"], "references": [{"path": "../c"}]${a}}\n` },
      { path: 'a/a.ts', text: 'export const a = 1;\n' },
      { path: 'b/tsconfig.json', text: '{"files": ["b.ts"], "references": [{"path": "../d"}]}\n' },
      { path: 'b/b.ts', text: 'export const b = 1;\n' },
      { path: 'c/tsconfig.json', text: REFUSING_CONFIG },
      { path: 'd/tsconfig.json', text: REFUSING_CONFIG },
    ];
    await run(tree(''), { store, demand: TSCONFIG_ONLY });
    const edited = tree(', "compilerOptions": {"strict": true}');
    const warm = await run(edited, { store, demand: TSCONFIG_ONLY });
    const cold = await run(edited, { demand: TSCONFIG_ONLY });
    expect(outcomeOf(warm.result, 'tsconfig', 'b/tsconfig.json')).toBe('served');
    expect(outcomeOf(warm.result, 'tsconfig', 'a/tsconfig.json')).toBe('absent');
    expect(cold.result.tsconfig).toMatchObject({ outcome: 'refused', refusal: { path: 'c/tsconfig.json' } });
    expect(warm.result.tsconfig).toStrictEqual(cold.result.tsconfig);
  });

  /** Two invoked configs, `a` referencing `c` referencing `e`, and `b` referencing `d`: the order the walk visits them is the order a refusal names them. */
  const configText = (name: string, reference: string | undefined, options = ''): string => {
    const references = reference === undefined ? '' : `, "references": [{"path": "../${reference}"}]`;
    return `{"files": ["${name}.ts"]${references}${options}}\n`;
  };
  const chain = (edits: Readonly<Record<string, string>> = {}): Realized[] => {
    const config = (name: string, reference: string | undefined): Realized => ({
      path: `${name}/tsconfig.json`,
      text: edits[name] ?? configText(name, reference),
    });
    return [
      { path: 'package.json', text: '{"name": "root", "scripts": {"build": "tsc -p a/tsconfig.json && tsc -p b/tsconfig.json"}}\n' },
      config('a', 'c'), config('b', 'd'), config('c', 'e'), config('d', undefined), config('e', undefined),
      ...['a', 'b', 'c', 'd', 'e'].map((name): Realized => ({ path: `${name}/${name}.ts`, text: `export const ${name} = 1;\n` })),
    ];
  };

  // Red seen: a served config's references were walked depth-first ahead of the rest, so warm met `e` (a's
  // reference's reference) before `d` (b's reference): warm named `e`, cold `d`. Breadth-first, level by
  // level, both read level 1 (`c`, `d`) before level 2 (`e`).
  it('names the config of the lowest level that cannot be read, warm and cold', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(chain(), { store, demand: TSCONFIG_ONLY });
    const edited = chain({ b: '{"files": ["b.ts"], "references": [{"path": "../d"}], "compilerOptions": {"strict": true}}\n', d: '{"files": [', e: '{"files": [' });
    const warm = await run(edited, { store, demand: TSCONFIG_ONLY });
    const cold = await run(edited, { demand: TSCONFIG_ONLY });
    expect(cold.result.tsconfig).toMatchObject({ outcome: 'refused', refusal: { path: 'b/tsconfig.json', message: expect.stringContaining("'d/tsconfig.json'") as string } });
    expect(warm.result.tsconfig).toStrictEqual(cold.result.tsconfig);
    // The level ran to its end, so `c` was answered beside `d`; the next never began: `e`, which cannot be read either, was not
    // declared (a run reports the defects of all it declares), served or computed.
    expect(outcomeOf(warm.result, 'tsconfig', 'c/tsconfig.json')).toBe('served');
    expect(outcomeOf(cold.result, 'tsconfig', 'c/tsconfig.json')).toBe('storeOff');
    for (const { result, jobs } of [warm, cold]) {
      expect(result.defects.map((defect) => defect.path)).toStrictEqual(['d/tsconfig.json']);
      expect(outcomeOf(result, 'tsconfig', 'e/tsconfig.json')).toBeUndefined();
      expect(jobs.flatMap((job) => [...job.subjects, ...Object.keys(job.texts)])).not.toContain('e/tsconfig.json');
    }
  });

  // Red seen: a run that served one config reported the TypeScript version, and a cold one that refused at read time
  // before any job reported null. The vendored version is reported whenever a config was demanded.
  it('reports the vendored TypeScript version on a refusal, warm and cold', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(chain(), { store, demand: TSCONFIG_ONLY });
    const edited = chain({ b: '{"files": [' });
    const warm = await run(edited, { store, demand: TSCONFIG_ONLY });
    const cold = await run(edited, { demand: TSCONFIG_ONLY });
    expect(cold.result.tsconfig).toMatchObject({ outcome: 'refused', typescript: typescript.version });
    expect(warm.result.tsconfig).toStrictEqual(cold.result.tsconfig);
  });

  // Red seen: as above, with the stop a parse limit: the job over `e` and `d` together named `e` first.
  it('names the config of the lowest level a parse limit stops, warm and cold', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const stopping = (job: TsconfigJobInput): never => {
      const heavy = job.subjects.find((subject) => (job.texts[subject] ?? '').includes('heavy'));
      if (heavy === undefined) return inProcessTsconfigParse(typescript)(job) as never;
      throw Object.assign(new Error(`stopped at ${heavy}`), { code: 'PARSE_LIMIT_EXCEEDED', limit: 'timeMs', bound: '1 ms' });
    };
    await run(chain(), { store, demand: TSCONFIG_ONLY, parse: stopping });
    const heavy = (name: string, reference: string | undefined): string => configText(name, reference, ', "compilerOptions": {"heavy": true}');
    const edited = chain({ b: '{"files": ["b.ts"], "references": [{"path": "../d"}], "compilerOptions": {"strict": true}}\n', d: heavy('d', undefined), e: heavy('e', undefined) });
    const warm = await run(edited, { store, demand: TSCONFIG_ONLY, parse: stopping });
    const cold = await run(edited, { demand: TSCONFIG_ONLY, parse: stopping });
    expect(cold.result.tsconfig).toMatchObject({ outcome: 'refused', refusal: { message: 'stopped at d/tsconfig.json', retryable: true } });
    expect(warm.result.tsconfig).toStrictEqual(cold.result.tsconfig);
  });

  it('refuses from a stored stuck document with the message a cold run gives, and never writes a retryable absence', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const stuck = project({ 'src/b.ts': "import { from 'x';\n" });
    const cold = await run(stuck, { store });
    expect(cold.result.tsResolve?.outcome).toBe('refused');
    const warm = await run(stuck, { store });
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(warm.result.tsResolve).toStrictEqual(cold.result.tsResolve);

    const retry = new FakeFactStore(WIDE_STORE_BUDGETS);
    const unreadable = project().map((file) => (file.path === 'src/b.ts' ? { path: file.path, state: 'unreadable' as const } : file));
    const first = await run(unreadable, { store: retry });
    expect(first.result.tsResolve).toMatchObject({ outcome: 'refused', refusal: { retryable: true } });
    expect(storedCount(retry)).toBe(1);
    const second = await run(unreadable, { store: retry });
    expect(outcomeOf(second.result, 'tsResolve', 'tsconfig.json')).not.toBe('served');
  });
});

describe('the stored text', () => {
  // Red: digesting a re-encoded document instead of the stored text moves the resolve subject's
  // anchor, so its stored answer is no longer found.
  it('keeps the stored key order, so the resolve subjects are served', async () => {
    const store = new ReorderingStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    const warm = await run(project(), { store });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
  });

  // Red: dropping the `limits` answer (answering the defaults) serves a subject stored under another cap.
  it('does not serve a subject stored under one inputBytes to a lower one', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    const lower = await run(project(), { store, inputBytes: DEFAULT_PARSE_LIMITS.inputBytes - 1 });
    expect(outcomeOf(lower.result, 'tsconfig', 'tsconfig.json')).toBe('changed');
  });
});

describe('the parse limits', () => {
  // Red: the dispatcher injecting its own limits, not the step's, records the defaults while validation reads the extractor's: a warm run at a non-default cap recomputes.
  it('hands the job the extractor\'s limits, and a warm run at a non-default cap still serves', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const inputBytes = DEFAULT_PARSE_LIMITS.inputBytes - 1;
    const cold = await run(project(), { store, inputBytes });
    expect(cold.jobs.length).toBeGreaterThan(0);
    expect(cold.jobs.every((job) => job.limits.inputBytes === inputBytes)).toBe(true);
    const warm = await run(project(), { store, inputBytes });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(warm.jobs).toStrictEqual([]);
  });
});

describe('a stored candidate', () => {
  // Red seen: a candidate re-filed under another key (its rows no longer the answer its key names) was served.
  it('is not served when its key is not the key of what it holds', async () => {
    const store = new KeyAlteringStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    store.altering = true;
    const warm = await run(project(), { store });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('changed');
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('changed');
    const cold = await run(project());
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(cold.result));
  });
});

describe('a stored candidate that does not read back', () => {
  // Red seen: the recomputed answer carries the corrupt candidate's key, so its write only re-stamped
  // the corrupt one, and every later run recomputed.
  it('is replaced by the recomputed answer, which the run after serves', async () => {
    const store = new DocumentCorruptingStore(WIDE_STORE_BUDGETS);
    store.corrupting = true;
    await run(project(), { store });
    store.corrupting = false;
    const replacing = await run(project(), { store });
    expect(outcomeOf(replacing.result, 'tsconfig', 'tsconfig.json')).toBe('changed');
    expect(outcomeOf(replacing.result, 'tsResolve', 'tsconfig.json')).toBe('changed');
    const after = await run(project(), { store });
    expect(outcomeOf(after.result, 'tsconfig', 'tsconfig.json')).toBe('served');
    expect(outcomeOf(after.result, 'tsResolve', 'tsconfig.json')).toBe('served');
  });
});

describe('declared places', () => {
  // The plan's red (skipping `identify` for served subjects) cannot be seen failing on its own: a
  // served subject's identities are asked of the handle, so skipping them fails every served answer
  // (seen: 14 tests red), and the one data place only the resolve step declares is the same
  // `package.json` the workspace step declares, so no finding depends on it. Kept as the equality.
  it('reports a defect and its remedy as a cold run does when every subject is served', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = project({ 'src/package.json': '{bad' });
    const cold = await run(files, { store });
    const warm = await run(files, { store });
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('served');
    expect(cold.result.defects.map((defect) => defect.path)).toStrictEqual(['src/package.json']);
    expect(rowSetDefectIssues(warm.result.defects)).toStrictEqual(rowSetDefectIssues(cold.result.defects));
  });

  // Red seen: replaying a stale candidate declared the `base.json` it recorded, so the warm run
  // reported its defect and the cold run did not (warm defects `['base.json']`, cold `[]`).
  it('does not report a defect at a place only a stale candidate recorded: warm equals cold', async () => {
    const routing = dataRoutingFor({ resources: { extractors: { data: { jsonc: ['base', 'base.json'] } } } } as never);
    const extending = project({ 'tsconfig.json': '{"extends": "./base", "include": ["src"]}\n', 'base.json': '{"compilerOptions": {}}\n' });
    // `./base` now names a file, which TypeScript tries before `./base.json`, and the old base is broken.
    const edited = [...extending.filter((file) => file.path !== 'base.json'), { path: 'base', text: '{"compilerOptions": {}}\n' }, { path: 'base.json', text: '{bad' }];
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(extending, { store, routing, demand: TSCONFIG_ONLY });
    const warm = await run(edited, { store, routing, demand: TSCONFIG_ONLY });
    const cold = await run(edited, { routing, demand: TSCONFIG_ONLY });
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json')).toBe('changed');
    expect(cold.result.defects.map((defect) => defect.path)).toStrictEqual([]);
    expect(rowSetDefectIssues(warm.result.defects)).toStrictEqual(rowSetDefectIssues(cold.result.defects));
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(cold.result));
  });
});

describe('the demand', () => {
  it('calls no reduce method of the store when no tsconfig or resolve relation is demanded', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    await run(project(), { store, demand: NO_TS_DEMAND });
    expect([store.readReducesCalls, store.writeReducesCalls]).toStrictEqual([0, 0]);
  });

  it('drops a referenced config from the demand when an edit removes the reference', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const withReference = project({ 'tsconfig.json': '{"files": [], "references": [{"path": "./packages/x"}]}\n', 'packages/x/tsconfig.json': '{"include": ["src"], "compilerOptions": {"composite": true}}\n', 'packages/x/src/x.ts': 'export const x = 1;\n' });
    const first = await run(withReference, { store, demand: TSCONFIG_ONLY });
    expect([...first.result.reduces.tsconfig.keys()].toSorted(byText)).toStrictEqual(['root-1:packages/x/tsconfig.json', 'root-1:tsconfig.json']);
    const edited = withReference.map((file) => (file.path === 'tsconfig.json' ? { ...file, text: '{"files": []}\n' } : file));
    const second = await run(edited, { store, demand: TSCONFIG_ONLY });
    expect([...second.result.reduces.tsconfig.entries()]).toStrictEqual([['root-1:tsconfig.json', 'absent']]);
  });
});

describe('two roots over one store', () => {
  const second = (files: Realized[]): Realized[] => files.map((file) => ({ ...file, root: 'root-2' as const }));

  it('serves each root its own answer for the same subject path with different texts', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const files = [...project(), ...second(project({ 'tsconfig.json': '{"include": ["src"], "compilerOptions": {"strict": true}}\n' }))];
    await run(files, { store });
    const warm = await run(files, { store });
    const off = await run(files);
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json', 'root-1')).toBe('served');
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json', 'root-2')).toBe('served');
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(off.result));
  });

  // Red: one `serveReduce` over both roots' subjects with the first root's answers serves the second
  // root a stored answer that lists a file its tree lacks.
  it('serves a root only when its own recorded calls match its own tree, in one run and across two', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const smaller = second(project()).filter((file) => file.path !== 'src/b.ts').map((file) => (file.path === 'src/a.ts' ? { ...file, text: 'export const a = 1;\n' } : file));
    const files = [...project(), ...smaller];
    const cold = await run(files, { store });
    const warm = await run(files, { store });
    const off = await run(files);
    expect(outcomeOf(cold.result, 'tsconfig', 'tsconfig.json', 'root-2')).toBe('absent');
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json', 'root-1')).toBe('served');
    expect(outcomeOf(warm.result, 'tsconfig', 'tsconfig.json', 'root-2')).toBe('served');
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(off.result));
    const files2 = [...project(), ...second(project()).filter((file) => file.path !== 'src/b.ts')];
    const crossed = await run(files2, { store });
    expect(rowsOf(crossed.result)).toStrictEqual(rowsOf((await run(files2)).result));
  });
});

describe('held keys', () => {
  it('passes every key served or written this run as held', async () => {
    const store = new HeldRecordingStore(WIDE_STORE_BUDGETS);
    await run(project(), { store });
    await run(project({ 'src/b.ts': 'export const b = 2;\nexport const more = 3;\n' }), { store });
    expect(store.writes).toHaveLength(2);
    const [second] = store.writes.slice(1);
    expect(second?.map((write) => write.reduce)).toStrictEqual(['tsResolve']);
    const ledger = Object.keys(store.reduceLedgerBytes());
    expect(store.held[1]?.every((key) => ledger.includes(key))).toBe(true);
    expect(store.held[1]).toContain(second?.[0]?.key);
    expect(store.held[1]).toHaveLength(2);
  });
});

describe('a failed write', () => {
  const two = (b: string): Realized[] => [
    { path: 'package.json', text: '{"name": "root", "scripts": {"build": "tsc -p a/tsconfig.json && tsc -p b/tsconfig.json"}}\n' },
    { path: 'a/tsconfig.json', text: '{"files": ["a.ts"]}\n' },
    { path: 'a/a.ts', text: 'export const a = 1;\n' },
    { path: 'b/tsconfig.json', text: `{"files": ["b.ts"]${b}}\n` },
    { path: 'b/b.ts', text: 'export const b = 1;\n' },
  ];

  // Red seen: the flush ran in a `finally`, so its error replaced the eviction and the query was not retried.
  it('does not hide the eviction that stopped a step', async () => {
    const store = new FailingWriteStore(WIDE_STORE_BUDGETS);
    await run(two(''), { store });
    store.failing = true;
    // `b` changed, so the tsconfig step computes it and queues its answer; the resolve step then finds a `ts` row set gone,
    // and the write that would file `b` fails too.
    const evictTs: DataStageSeams = { ...NO_DATA_STAGE_SEAMS, beforeDeclaredRead: (ids) => { for (const id of ids) if (id.instance === 'ts') store.forgetRowSet(id); } };
    const stopped = run(two(', "compilerOptions": {"strict": true}'), { store, seams: evictTs });
    await expect(stopped).rejects.toSatisfy(isStoredRowsEvicted);
  });

  it('does not fail a run that served everything and could only not re-stamp, and counts it', async () => {
    const store = new FailingWriteStore(WIDE_STORE_BUDGETS);
    await run(two(''), { store, demand: TSCONFIG_ONLY });
    store.failing = true;
    const warm = await run(two(''), { store, demand: TSCONFIG_ONLY });
    expect(outcomeOf(warm.result, 'tsconfig', 'b/tsconfig.json')).toBe('served');
    expect(warm.moved['reduce.restampFailed']).toBe(1);
  });

  it('fails a run whose write files a computed answer', async () => {
    const store = new FailingWriteStore(WIDE_STORE_BUDGETS);
    store.failing = true;
    await expect(run(two(''), { store, demand: TSCONFIG_ONLY })).rejects.toThrow('the write failed');
  });
});

describe('the outcomes dump', () => {
  it('reads the real environment when none is injected, and an injected one instead of it', () => {
    vi.stubEnv('VAT_REDUCE_OUTCOMES', safePath.join(normalizedTmpdir(), `reduce-outcomes-${randomUUID()}`));
    try {
      installReduceOutcomesDump({});
      expect(writeReduceOutcomesDump()).toBeNull();
      installReduceOutcomesDump();
      expect(writeReduceOutcomesDump()).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('holds every subject of reduces with the same outcome, parses under its schema, and is written only when asked', async () => {
    const directory = safePath.join(normalizedTmpdir(), `reduce-outcomes-${randomUUID()}`);
    installReduceOutcomesDump({});
    expect(writeReduceOutcomesDump()).toBeNull();
    expect(existsSync(directory)).toBe(false);
    installReduceOutcomesDump({ VAT_REDUCE_OUTCOMES: directory });
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cold = await run(project(), { store });
    const warm = await run(project(), { store });
    const written = writeReduceOutcomesDump();
    expect(written).not.toBeNull();
    const dump = ReduceOutcomesDumpSchema.parse(JSON.parse(readFileSync(written as string, 'utf-8')));
    expect(dump.runs).toHaveLength(2);
    for (const [index, each] of [cold, warm].entries()) {
      const recorded = dump.runs[index];
      for (const step of ['tsconfig', 'tsResolve'] as const) {
        const subjects = recorded?.[step].flatMap((root) => root.subjects.map((subject) => [`${root.root}:${subject.subject}`, subject.outcome] as const));
        expect(subjects).toStrictEqual([...each.result.reduces[step].entries()]);
      }
    }
    expect(dump.runs[1]?.tsResolve[0]?.subjects[0]).toMatchObject({ outcome: 'served', walkedFiles: null });
    expect(dump.runs[0]?.tsResolve[0]?.subjects[0]?.walkedFiles).toBeGreaterThan(0);
  });
});

describe('a declared config (resources.typescript.configs)', () => {
  const LIB_BUILD = 'packages/lib/tsconfig.build.json';
  const declaredConfigs: readonly DeclaredTsconfig[] = [{ entry: `./${LIB_BUILD}`, root: 'root-1', project: LIB_BUILD }];

  it('is served warm like an invoked one, with its resolve subject, and store on equals store off', async () => {
    const files = project({ [LIB_BUILD]: '{"files": ["src/index.ts"]}\n', 'packages/lib/src/index.ts': 'export const lib = 1;\n' });
    const off = await run(files, { declaredConfigs });
    expect(off.moved['resolve.tsconfig.declared']).toBe(1);
    expect(outcomeOf(off.result, 'tsResolve', LIB_BUILD)).toBe('storeOff');
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    expect(rowsOf((await run(files, { store, declaredConfigs })).result)).toStrictEqual(rowsOf(off.result));
    const warm = await run(files, { store, declaredConfigs, parse: () => { throw new Error('the parse must not run when every config is served'); } });
    expect([outcomeOf(warm.result, 'tsconfig', LIB_BUILD), outcomeOf(warm.result, 'tsResolve', LIB_BUILD)]).toEqual(['served', 'served']);
    expect(warm.moved['reduce.tsconfig.subjectsServed']).toBe(2);
    expect(warm.moved['reduce.tsconfig.subjectsRecomputed']).toBeUndefined();
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(off.result));
  });

  it('added to a warm-served run, recomputes the resolve subject whose import it redirects to a member, and warm equals cold', async () => {
    const files = project({
      'package.json': '{"name": "root", "workspaces": ["packages/*"], "dependencies": {"lib": "workspace:*"}, "scripts": {"build": "tsc -p tsconfig.json"}}\n',
      'packages/lib/package.json': '{"name": "lib", "version": "1.0.0", "types": "./dist/index.d.ts"}\n',
      [LIB_BUILD]: '{"compilerOptions": {"outDir": "dist", "rootDir": "src", "declaration": true}, "files": ["src/index.ts"]}\n',
      'packages/lib/src/index.ts': 'export const lib = 1;\n',
      'src/a.ts': "import { b } from './b';\nimport { lib } from 'lib';\nexport const a = b + lib;\n",
    });
    const targetKind = (result: Run['result']): unknown => (result.tsResolve?.outcome === 'rows' ? result.tsResolve.rows.targets.find((row) => row.config === 'tsconfig.json' && row.specifier === 'lib')?.targetKind : undefined);
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const before = await run(files, { store });
    await run(files, { store });
    const warm = await run(files, { store, declaredConfigs });
    const off = await run(files, { declaredConfigs });
    expect([targetKind(before.result), targetKind(warm.result)]).toEqual(['unresolved', 'member']);
    expect(outcomeOf(warm.result, 'tsResolve', 'tsconfig.json')).toBe('changed');
    expect(rowsOf(warm.result)).toStrictEqual(rowsOf(off.result));
  });
});
