/**
 * The `data` instance's stage: routing states, extraction outcomes, the defects it lists, and the
 * store-on and store-off backings answering the same relations. Bytes come from an in-memory
 * reader and extraction runs the real extractor in-thread; the store is the in-memory fake.
 */

import { FS_CONCURRENCY, readWorkCounters, safePath, toForwardSlash, type FsFaultClass } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { orderContentKeys, type ContentKey, type KeyedContent } from '../src/content-key.js';
import { ParseLimitError, ParseWorkerDiedError, type ParseLimitName, resolveDataOutputCaps } from '../src/parse-limits.js';
import { NO_GIT_MEMBERS, RunContentCache } from '../src/projection/content-cache.js';
import { instanceDemanded, rowSetDefectIssues, rowSetDemandOf, NO_DATA_STAGE_SEAMS } from '../src/projection/data-stage.js';
import { CAUSE_DECIDED_BY, isBytesDecided, type NoRowsCause } from '../src/projection/pair-failure-codes.js';
import { isStoredRowsEvicted } from '../src/projection/query-projection.js';
import { collectRealization } from '../src/projection/realizations.js';
import { dataRoutingFor } from '../src/projection/router.js';
import type { RowSetId } from '../src/projection/row-set-id.js';
import type { RowSetWrite } from '../src/projection/store.js';
import type { DeclaredTsconfig } from '../src/projection/tsconfig-declared.js';
import type { TsconfigJobInput } from '../src/projection/tsconfig-parse.js';
import { DEFAULT_TSCONFIG_COMPILERS } from '../src/schemas/projection-tsconfig.js';
import { testKeyed } from '../src/testing/test-content-key.js';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { claimingRouting } from './helpers/claiming-routing.js';
import { extractDataRows } from './helpers/data-rows.js';
import { countersMovedBy, EVERYTHING, extractorOf, inProcessTsconfigParse, recordingStore, stage, staged, stagedWithReads, type Realized } from './helpers/data-stage-fixture.js';
import { dataStageOverCache } from './helpers/data-stage-over-cache.js';

/** The config mechanism a defective pair's remedy ends on. */
const ROUTE_AWAY = 'route it away with resources.extractors.data.exclude';
const EXHAUSTED_REMEDY = 'free open files, disk space or quota on this machine, then run again';
const BUSY_REMEDY = 'wait for whatever holds the file to release it, then run again';

const PACKAGE = '{\n  "name": "a",\n  "name": "b",\n  "version": "1.0.0"\n}\n';
const TSCONFIG = '{\n  // comment\n  "compilerOptions": { "strict": true, },\n}\n';

describe('CAUSE_DECIDED_BY', () => {
  // A failure the bytes alone decide is a property of the row set (a stored verdict may hold it). Any
  // other is the run's: a cap is configurable and the heap and stack are the machine's, so neither
  // the byte caps nor the memory caps are the bytes' alone. Keyed by every cause, so one the stage
  // adds fails the typecheck here.
  const DECIDED_BY: Readonly<Record<NoRowsCause, 'bytes' | 'run'>> = {
    'malformed': 'bytes',
    'bytes-cap': 'run',
    'memory-cap': 'run',
    'time-cap': 'run',
    'held-cap': 'run',
    'changed': 'run',
    'worker-died': 'run',
    'fs': 'run',
  };
  it.each(Object.entries(DECIDED_BY) as [NoRowsCause, 'bytes' | 'run'][])('%s is decided by the %s', (cause, decidedBy) => {
    expect(CAUSE_DECIDED_BY[cause]).toBe(decidedBy);
    expect(isBytesDecided(cause)).toBe(decidedBy === 'bytes');
  });
});

describe('rowSetDemandOf', () => {
  it('is undefined when no relation of the instance is named, and names exactly what is', () => {
    expect(rowSetDemandOf(new Set(['blobs', 'edges']))).toBeUndefined();
    expect(rowSetDemandOf(new Set(['data__nodes', 'data__files']))).toStrictEqual({ tables: ['dataFiles', 'dataNodes'], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false });
    expect(rowSetDemandOf(new Set(['data__values']))).toStrictEqual({ tables: [], dataRoutes: false, dataValues: true, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false });
    expect(rowSetDemandOf(new Set(['data__routes']))).toStrictEqual({ tables: [], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false });
    expect(rowSetDemandOf(new Set(['workspace_dependencies']))).toStrictEqual({ tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: true, tsconfig: false, tsResolve: false });
    expect(rowSetDemandOf(new Set(['tsconfig_files']))).toStrictEqual({ tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: false });
  });

  it.each(['ts_import_targets', 'ts_program_files', 'ts_import_conditions'])('names the resolve step for %s, which stages both instances', (name) => {
    const demand = rowSetDemandOf(new Set([name]));
    expect(demand).toStrictEqual({ tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: true });
    if (demand === undefined) throw new Error('expected a demand');
    expect([instanceDemanded(demand, 'data'), instanceDemanded(demand, 'ts')]).toStrictEqual([true, true]);
  });
});

describe('runDataStage: routing states', () => {
  it('routes by path and gives each content state its pair state', async () => {
    const result = staged(await stage([
      { path: 'package.json', text: '{"name":"a"}' },
      { path: 'packages/x/package.json', state: 'unreadable' },
      { path: 'big/package.json', state: 'oversize' },
      { path: 'dangling/package.json', state: 'none' },
      { path: 'gitignored/package.json', state: 'deferred', text: '{"name":"d"}' },
      { path: 'gone/package.json', state: 'deferred' },
      { path: 'README.md', text: '# not data' },
    ]));
    expect(result.derived.dataRoutes?.map(({ path, state, code, variant }) => ({ path, state, code, variant }))).toStrictEqual([
      { path: 'package.json', state: 'facts', code: null, variant: 'json' },
      { path: 'packages/x/package.json', state: 'refused', code: 'BLOB_UNREADABLE', variant: 'json' },
      { path: 'big/package.json', state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', variant: 'json' },
      { path: 'gitignored/package.json', state: 'facts', code: null, variant: 'json' },
      { path: 'gone/package.json', state: 'refused', code: 'BLOB_UNREADABLE', variant: 'json' },
    ]);
    expect(result.derived.dataRoutes?.[3]?.blob).toBe(testKeyed('{"name":"d"}', 'none').key);
    expect(result.derived.dataRoutes?.every((row) => row.root === 'root-1')).toBe(true);
  });

  it('names each extraction failure by its state and code', async () => {
    const changed = testKeyed('{"was": 1}', 'none').key;
    const limitOn = (limit: ParseLimitName) => (_variant: string, input: KeyedContent): Error | undefined =>
      input.content.includes(limit) ? new ParseLimitError(limit, 1) : undefined;
    const result = staged(await stage([
      { path: 'malformed/package.json', text: '{"a": }' },
      { path: 'strict/package.json', text: '{"a": 1 /* no */}' },
      { path: 'binary/package.json', text: '{"a": "\u0000"}' },
      { path: 'changed/package.json', text: '{"is": 2}', recorded: changed },
      { path: 'rows/package.json', text: '{"outputRows": 1}' },
      { path: 'time/package.json', text: '{"timeMs": 1}' },
      { path: 'died/package.json', text: '{"died": 1}' },
    ], {
      extractor: extractorOf((variant, input) => {
        if (input.content.includes('died')) return new ParseWorkerDiedError({ exitCode: 1 });
        return limitOn('outputRows')(variant, input) ?? limitOn('timeMs')(variant, input);
      }),
    }));
    expect(result.derived.dataRoutes?.map(({ path, state, code }) => `${path} ${state} ${code ?? ''}`)).toStrictEqual([
      'malformed/package.json defective DATA_PARSE_ERROR',
      'strict/package.json defective DATA_PARSE_ERROR',
      'binary/package.json defective BLOB_NOT_TEXT',
      'changed/package.json refused BLOB_CONTENT_CHANGED',
      'rows/package.json defective PARSE_LIMIT_EXCEEDED',
      'time/package.json refused PARSE_LIMIT_EXCEEDED',
      'died/package.json refused PARSE_WORKER_DIED',
    ]);
  });

  it('refuses CONFIG_INVALID-worthy emptiness only when the instance is declared and not allowEmpty', async () => {
    const files = [{ path: 'README.md', text: '# none' }];
    expect((await stage(files)).outcome).toBe('staged');
    expect((await stage(files, { routing: dataRoutingFor({ resources: { extractors: { data: {} } } }) })).outcome).toBe('examined-nothing');
    expect((await stage(files, { routing: dataRoutingFor({ resources: { extractors: { data: { allowEmpty: true } } } }) })).outcome).toBe('staged');
  });

  it('stages the files the defaults route when an include glob routes nothing: that glob is a finding, not a refusal', async () => {
    const files = [{ path: 'package.json', text: '{"name":"a"}' }, { path: 'notes/a.toml', text: 'a = 1' }];
    const result = await stage(files, { routing: dataRoutingFor({ resources: { extractors: { data: { include: ['notes/*.toml'] } } } }) });
    expect(result.outcome).toBe('staged');
  });

  it('routes the pnpm-workspace.yaml default and an included .yml as yaml row sets, and a %YAML 1.1 stream defective', async () => {
    const result = staged(await stage([
      { path: 'pnpm-workspace.yaml', text: 'packages:\n  - packages/*\n' },
      { path: 'ci/build.yml', text: 'on: &t [push]\nalso: *t\n' },
      { path: 'ci/old.yml', text: '%YAML 1.1\n---\na: 1\n' },
    ], { routing: dataRoutingFor({ resources: { extractors: { data: { include: ['ci/*.yml'] } } } }) }));
    expect(result.derived.dataRoutes?.map(({ path, state, code, variant }) => `${path} ${variant} ${state} ${code ?? ''}`)).toStrictEqual([
      'pnpm-workspace.yaml yaml facts ',
      'ci/build.yml yaml facts ',
      'ci/old.yml yaml defective DATA_YAML_VERSION',
    ]);
    expect(result.defects[0]?.remedy).toMatch(/exclude/u);
    const rows = result.sources.get('dataNodes');
    if (rows === undefined || !('rows' in rows)) throw new Error('expected rows in hand');
    const variants = new Set((rows.rows as ReadonlyArray<{ variant: string }>).map((row) => row.variant));
    expect([...variants]).toStrictEqual(['yaml']);
  });
});

describe('runDataStage: the defects it lists, beside the rows of every other file', () => {
  /** One healthy file beside a malformed one and an unreadable one. */
  const MIXED: readonly Realized[] = [
    { path: 'package.json', text: '{"name":"a"}' },
    { path: 'bad/package.json', text: '{' },
    { path: 'x/package.json', state: 'unreadable' },
  ];

  it('lists every pair that is not facts, and still answers every relation from the facts pairs', async () => {
    const result = staged(await stage(MIXED));
    expect(result.defects.map(({ path, state, code }) => ({ path, state, code }))).toStrictEqual([
      { path: 'bad/package.json', state: 'defective', code: 'DATA_PARSE_ERROR' },
      { path: 'x/package.json', state: 'refused', code: 'BLOB_UNREADABLE' },
    ]);
    expect(result.defects[0]?.remedy).toMatch(/exclude/u);
    expect(result.defects[0]?.detail).not.toBe('DATA_PARSE_ERROR');
    expect(result.derived.dataRoutes).toHaveLength(3);
    // `data__values` is joined by the backend: every route is handed over, whatever its state, and the facts pair's nodes.
    expect(result.dataValues?.routes).toStrictEqual(result.derived.dataRoutes);
    const nodes = result.dataValues?.nodes;
    expect(nodes !== undefined && 'rows' in nodes ? nodes.rows.filter((row) => row['pointer'] === '/name').map((row) => row['value']) : undefined).toStrictEqual(['a']);
  });

  it('answers the same relations and lists the same defects store on, cold and warm', async () => {
    const off = staged(await stage(MIXED));
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    for (const arm of [staged(await stage(MIXED, { store })), staged(await stage(MIXED, { store }))]) {
      expect(arm.derived).toStrictEqual(off.derived);
      expect(arm.defects).toStrictEqual(off.defects);
    }
  });

  it('lists nothing when every pair is facts', async () => {
    expect(staged(await stage([{ path: 'package.json', text: '{}' }])).defects).toStrictEqual([]);
  });

  it('makes each defect one error finding at its path, carrying its state, code, detail and remedy', async () => {
    const { defects } = staged(await stage(MIXED));
    const issues = rowSetDefectIssues(defects);
    expect(issues.map(({ code, severity, location }) => ({ code, severity, location }))).toStrictEqual([
      { code: 'DATA_FILE_NO_ROWS', severity: 'error', location: 'bad/package.json' },
      { code: 'DATA_FILE_NO_ROWS', severity: 'error', location: 'x/package.json' },
    ]);
    expect(issues[0]?.message).toContain('defective DATA_PARSE_ERROR');
    expect(issues[0]?.message).toContain(defects[0]?.detail ?? '');
    expect(issues[0]?.fix).toBe(defects[0]?.remedy);
    expect(issues[1]?.message).toContain('refused BLOB_UNREADABLE');
  });

  it('counts every failed routed pair in rowSet.refused, two paths sharing one row set twice, and each extraction once', async () => {
    const moved = await countersMovedBy(() => stage([
      { path: 'a/package.json', text: '{"a":1}' },
      { path: 'b/package.json', text: '{"a":1}' },
      { path: 'c/package.json', text: '{' },
      { path: 'd/package.json', text: '{' },
      { path: 'e/package.json', state: 'unreadable' },
    ]));
    expect(moved).toStrictEqual({ 'rowSet.extracted': 1, 'rowSet.storeServed': 0, 'rowSet.refused': 3, 'rowSet.rows.decoded': 0 });
  });
});

describe('runDataStage: a filesystem fault takes its refusal from the one fault table', () => {
  it('makes a refused or failed read (EACCES, EPERM, EIO) defective, with a remedy for a routed file', async () => {
    const result = staged(await stage([
      { path: 'keyed/package.json', text: '{}', fault: 'EACCES' },
      { path: 'deferred/package.json', state: 'deferred', fault: 'EPERM' },
      { path: 'device/package.json', text: '{"d":1}', fault: 'EIO' },
    ]));
    expect(result.derived.dataRoutes?.map(({ path, state, code }) => `${path} ${state} ${code ?? ''}`)).toStrictEqual([
      'keyed/package.json defective BLOB_UNREADABLE',
      'deferred/package.json defective BLOB_UNREADABLE',
      'device/package.json defective BLOB_UNREADABLE',
    ]);
    expect(result.defects[0]?.remedy).toBe(`grant read permission on the file, or ${ROUTE_AWAY}`);
    expect(result.defects[2]?.remedy).toBe(`check the disk or network share holding the file, then run again, or ${ROUTE_AWAY}`);
    expect(result.defects[0]?.detail).toBe('reading it failed with EACCES');
  });

  it('keeps a machine fault (EMFILE, ENFILE, EBUSY) refused, with a remedy for a routed file', async () => {
    const result = staged(await stage([
      { path: 'a/package.json', text: '{}', fault: 'EMFILE' },
      { path: 'b/package.json', state: 'deferred', fault: 'ENFILE' },
      { path: 'c/package.json', text: '{"c":1}', fault: 'EBUSY' },
    ]));
    expect(result.derived.dataRoutes?.map(({ state, code }) => `${state} ${code ?? ''}`)).toStrictEqual(Array.from({ length: 3 }, () => 'refused BLOB_UNREADABLE'));
    expect(result.defects.map((pair) => pair.remedy)).toStrictEqual([
      EXHAUSTED_REMEDY,
      EXHAUSTED_REMEDY,
      BUSY_REMEDY,
    ]);
  });

  it('takes an unreadable route state from the fault the population recorded, and reads it no more', async () => {
    const contentReads = new Map<string, number>();
    const result = staged(await stage([
      { path: 'denied/package.json', state: 'unreadable', faultClass: 'refused', text: '{"now": true}' },
      { path: 'exhausted/package.json', state: 'unreadable', faultClass: 'exhausted' },
      { path: 'gone/package.json', state: 'unreadable', faultClass: 'absent' },
    ], { contentReads }));
    expect(result.derived.dataRoutes?.map(({ path, state, code }) => `${path} ${state} ${code ?? ''}`)).toStrictEqual([
      'denied/package.json defective BLOB_UNREADABLE',
      'exhausted/package.json refused BLOB_UNREADABLE',
      'gone/package.json refused BLOB_UNREADABLE',
    ]);
    expect(result.defects.map(({ detail }) => detail)).toStrictEqual([
      'the population could not read it: permission was refused',
      'the population could not read it: the machine ran out of open files, disk space or quota',
      'the file is gone',
    ]);
    expect(contentReads.size).toBe(0);
  });

  // Every class but absence, pinned: a routed file is one the user never named, so no remedy may
  // send them to "the message" or tell them to "point the command" anywhere.
  it.each<[Exclude<FsFaultClass, 'absent'>, 'defective' | 'refused', string, string]>([
    ['refused', 'defective', 'permission was refused', `grant read permission on the file, or ${ROUTE_AWAY}`],
    ['wrong-type', 'defective', 'it is not a regular file (a directory, a pipe, socket or device, a link loop, or a name too long)', `make the path a regular file, or ${ROUTE_AWAY}`],
    ['occupied', 'defective', 'something was in the way at the path', `remove what is in the way at the path, or ${ROUTE_AWAY}`],
    ['unsupported', 'defective', 'its filesystem does not support reading it', `move the file to a filesystem that can read it, or ${ROUTE_AWAY}`],
    ['device', 'defective', 'its disk or network share failed', `check the disk or network share holding the file, then run again, or ${ROUTE_AWAY}`],
    ['exhausted', 'refused', 'the machine ran out of open files, disk space or quota', EXHAUSTED_REMEDY],
    ['busy', 'refused', 'the file was busy', BUSY_REMEDY],
  ])('gives a population fault of class %s the state %s, its words and a remedy for a routed file', async (faultClass, state, words, remedy) => {
    const result = staged(await stage([{ path: 'a/package.json', state: 'unreadable', faultClass }]));
    expect(result.defects).toStrictEqual([{
      instance: 'data', finding: { code: 'DATA_FILE_NO_ROWS', answering: 'Every data__* relation', routesRelation: 'data__routes' },
      path: 'a/package.json', state, code: 'BLOB_UNREADABLE', detail: `the population could not read it: ${words}`, cause: 'fs', remedy,
    }]);
  });

  it('reads a file the population found unreadable once per run, through the run cache both read through', async () => {
    // A root never written, so the one real read fails ENOENT: absence, whatever the uid.
    const root = toForwardSlash(safePath.join(import.meta.dirname, 'never-written-root'));
    const cache = new RunContentCache(NO_GIT_MEMBERS);
    const realization = await collectRealization(safePath.join(root, 'package.json'), 'res-1', {
      root, extentId: 'extent-1', contentCache: cache, observedShape: 'file',
    });
    expect(realization.contentState).toBe('unreadable');
    const result = staged(await dataStageOverCache({ root, realizations: [realization], cache, demand: EVERYTHING, extractor: extractorOf() }));
    expect(result.defects.map(({ state, detail }) => `${state} ${detail}`)).toStrictEqual(['refused the file is gone']);
    expect(cache.stats.misses).toBe(1);
  });

  it('names what a refused pair is and what a user can do about it, never a limit no one can set', async () => {
    const result = staged(await stage([{ path: 'time/package.json', text: '{"timeMs": 1}' }], {
      extractor: extractorOf((_variant, input) => (input.content.includes('timeMs') ? new ParseLimitError('timeMs', 1) : undefined)),
    }));
    const remedy = result.defects[0]?.remedy ?? '';
    expect(remedy).toMatch(/^run again/u);
    expect(remedy).toMatch(/resources\.extractors\.data\.exclude/u);
    expect(remedy).not.toMatch(/too low/u);
  });
});

/** A clean corpus: duplicate keys, a JSONC file, and the same bytes read under both variants. */
const CLEAN: readonly Realized[] = [
  { path: 'package.json', text: PACKAGE },
  { path: 'tsconfig.json', text: TSCONFIG },
  { path: 'packages/a/package.json', text: '{"name": "a", "nested": {"list": [1, 1.0, "x"]}}' },
  { path: 'packages/a/tsconfig.json', text: '{"name": "a", "nested": {"list": [1, 1.0, "x"]}}' },
];

describe('runDataStage: store on and store off', () => {
  it('answers data__routes identically on both backings, cold and warm, and hands data__values the source data__nodes has', async () => {
    const off = staged(await stage(CLEAN));
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cold = staged(await stage(CLEAN, { store }));
    const warm = staged(await stage(CLEAN, { store }));
    expect(off.defects).toStrictEqual([]);
    for (const arm of [cold, warm]) {
      expect(arm.derived).toStrictEqual(off.derived);
      expect(arm.defects).toStrictEqual([]);
    }
    // One value for both, so the backend reads the nodes once when a run names both relations.
    for (const arm of [off, cold, warm]) expect(arm.dataValues?.nodes).toBe(arm.sources.get('dataNodes'));
  });

  it('hands rows in hand store off and a copy of exactly the facts row sets store on', async () => {
    const off = staged(await stage(CLEAN));
    expect(off.sources.get('dataNodes')).toStrictEqual({ rows: expect.any(Array) });
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const on = staged(await stage([...CLEAN, { path: 'bad/package.json', text: '{' }], { store }));
    const source = on.sources.get('dataNodes');
    if (source === undefined || !('stored' in source)) throw new Error('expected a stored source');
    expect(source.stored.store).toBe(store);
    expect(source.stored.ids.map((id) => `${id.variant}`)).toStrictEqual(['json', 'jsonc', 'json', 'jsonc']);
    expect([...on.sources.keys()]).toStrictEqual(['dataFiles', 'dataDocuments', 'dataNodes', 'dataConditions']);
  });

  it('extracts cold and serves warm: decoded head rows only, then the extending node read', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const ids = 4;
    const cold = await countersMovedBy(() => stage(CLEAN, { store, demand: { tables: ['dataNodes'], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false } }));
    expect(cold).toMatchObject({ 'rowSet.extracted': ids, 'rowSet.storeServed': 0, 'rowSet.rows.decoded': ids });
    const warm = await countersMovedBy(() => stage(CLEAN, { store, demand: { tables: ['dataNodes'], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false } }));
    expect(warm).toMatchObject({ 'rowSet.extracted': 0, 'rowSet.storeServed': ids, 'rowSet.rows.decoded': ids });
    expect(store.writeRowSetsCalls).toBe(1);
  });

  it('files only what it extracted, and lists what it was served as covered', async () => {
    const { store, writes } = recordingStore();
    await stage(CLEAN.slice(0, 1), { store });
    await stage(CLEAN.slice(0, 2), { store });
    const write = writes[1];
    expect(write?.coveredAtRead.map((id) => id.variant)).toStrictEqual(['json']);
    expect(write?.sets.map(({ id }) => id.variant)).toStrictEqual(['jsonc']);
  });
});

/** The bytes of one small file's row set, as the data byte cap counts them. */
function oneRowSetBytes(): number {
  const extraction = extractDataRows({ text: '{"a":1}', variant: 'json', bom: false }, resolveDataOutputCaps(undefined));
  if (extraction.outcome !== 'rows') throw new Error('expected rows');
  return extraction.bytes;
}

describe('runDataStage: what a run holds of the rows it extracts', () => {
  /** Three files whose row sets are distinct and the same size. */
  const SAME_SIZE: readonly Realized[] = [
    { path: 'a/package.json', text: '{"a":1}' },
    { path: 'b/package.json', text: '{"b":1}' },
    { path: 'c/package.json', text: '{"c":1}' },
  ];

  it('store on, writes the row sets in batches of the bytes it holds, each later write covering every earlier one', async () => {
    const { store, writes } = recordingStore();
    const batched = staged(await stage(SAME_SIZE, { store, rowBytesHeld: 1 }));

    // One row set per write: the stage never held two before writing.
    expect(writes.map((write) => write.coveredAtRead.length)).toStrictEqual([0, 1, 2]);
    expect(writes.map((write) => write.sets.map(({ rows }) => rows['dataNodes']?.length))).toStrictEqual([[2], [2], [2]]);
    expect(batched.defects).toStrictEqual([]);
    expect(batched.derived).toStrictEqual(staged(await stage(SAME_SIZE)).derived);
  });

  it('store on, writes after sixteen files however few their rows, then each time it has as many again', async () => {
    const { store, writes } = recordingStore();
    const files = Array.from({ length: 70 }, (_, index) => ({ path: `p${String(index)}/package.json`, text: `{"a":${String(index)}}` }));

    expect(staged(await stage(files, { store })).defects).toStrictEqual([]);
    expect(writes.map((write) => write.sets.length)).toStrictEqual([16, 16, 32, 6]);
  });

  it('extracts a bounded number of files at once, so it never holds the text of every file it reads', async () => {
    const real = extractorOf();
    let [running, most] = [0, 0];
    const files = Array.from({ length: 100 }, (_, index) => ({ path: `p${String(index)}/package.json`, text: `{"a":${String(index)}}` }));

    const answer = staged(await stage(files, {
      extractor: {
        rowSets: async (job, input) => {
          running += 1;
          most = Math.max(most, running);
          await new Promise(setImmediate);
          running -= 1;
          return await real.rowSets(job, input);
        },
      },
    }));

    expect(answer.defects).toStrictEqual([]);
    expect(most).toBe(FS_CONCURRENCY);
  });

  it('writes a batch in id order, whichever extraction settles first', async () => {
    const real = extractorOf();
    /** The stage's one batch, its extractions settling in the order `turns` names their content. */
    const batchOf = async (turns: readonly string[]): Promise<readonly ContentKey[]> => {
      const { store, writes } = recordingStore();
      const settledTurns = turns.map(() => Promise.withResolvers<undefined>());
      await stage(SAME_SIZE, {
        store,
        extractor: {
          rowSets: async (job, input) => {
            const turn = turns.findIndex((text) => text === input.content);
            if (turn > 0) await settledTurns[turn - 1]?.promise;
            const answers = await real.rowSets(job, input);
            setImmediate(() => settledTurns[turn]?.resolve(undefined));
            return answers;
          },
        },
      });
      expect(writes).toHaveLength(1);
      return (writes[0]?.sets ?? []).map(({ id }) => id.contentKey);
    };
    const texts = SAME_SIZE.map(({ text }) => text ?? '');
    const inOrder = await batchOf(texts);
    expect(inOrder).toStrictEqual(inOrder.toSorted(orderContentKeys));
    await expect(batchOf(texts.toReversed())).resolves.toStrictEqual(inOrder);
  });

  it('fails the run on a job that leaves a consumer unanswered, never reading it as a file with no rows', async () => {
    await expect(stage(SAME_SIZE, { extractor: { rowSets: () => Promise.resolve([]) } })).rejects.toThrow('A row-set job left a consumer unanswered.');
  });

  it('store off, holds no more than the bytes it may, refusing each file past them by name', async () => {
    const result = staged(await stage(SAME_SIZE, { rowBytesHeld: 2 * oneRowSetBytes() }));

    expect(result.derived.dataRoutes?.filter((row) => row.state === 'facts')).toHaveLength(2);
    expect(result.defects.map(({ state, code }) => `${state} ${code}`)).toStrictEqual(['refused PARSE_LIMIT_EXCEEDED']);
    expect(result.defects[0]?.detail).toMatch(/no store to write them to/u);
    expect(result.defects[0]?.remedy).toMatch(/projection store on/u);
    const files = result.sources.get('dataFiles');
    expect(files !== undefined && 'rows' in files ? files.rows.length : undefined).toBe(2);
  });

  it('store off, answers a pair past the hold as refused and not retryable, and tells a root input only the store-on fix', async () => {
    const HELD_CAP_FIX = 'run with the projection store on, in a tree git can key, so each row set is written as it is extracted instead of held';
    const files: readonly Realized[] = [{ path: 'package.json', text: '{"a":1}' }, { path: 'a/package.json', text: '{"b":1}' }];
    const demand = { ...EVERYTHING, workspace: true };
    const { declaredReads } = await stagedWithReads(files, { demand, rowBytesHeld: 1 });
    const declared = [{ root: 'root-1', path: 'package.json', instance: 'data' as const, variant: 'json' as const }, { root: 'root-1', path: 'a/package.json', instance: 'data' as const, variant: 'json' as const }];
    const [root, member] = await declaredReads(declared).read(declared, { tables: ['dataNodes'] });
    const refused = { state: 'absent', cause: 'no-rows', code: 'PARSE_LIMIT_EXCEEDED', routeState: 'refused', retryable: false };
    // A root input is never told to route itself away (that refuses its root); any other pair may be.
    expect(root).toMatchObject({ ...refused, remedy: HELD_CAP_FIX });
    expect(member).toMatchObject({ ...refused, remedy: `${HELD_CAP_FIX}, or ${ROUTE_AWAY}` });
  });

  it('store off, holds every row set when they fit', async () => {
    expect(staged(await stage(SAME_SIZE, { rowBytesHeld: 3 * oneRowSetBytes() })).defects).toStrictEqual([]);
  });
});

describe('runDataStage: a row set gone from the store refuses the attempt by tier', () => {
  it('names a written row set the read-back finds gone', async () => {
    const dropping = new (class extends FakeFactStore {
      override async writeRowSets(write: RowSetWrite): Promise<number> {
        const evicted = await super.writeRowSets(write);
        const [first] = write.sets;
        if (first !== undefined) this.forgetRowSet(first.id);
        return evicted;
      }
    })(WIDE_STORE_BUDGETS);
    const thrown = await stage(CLEAN.slice(0, 1), { store: dropping }).catch((error: unknown) => error);
    expect(isStoredRowsEvicted(thrown) && thrown.eviction.tier === 'rowSet' ? thrown.eviction.ids.length : 0).toBe(1);
  });

  it('runs the after-write seam with the facts row sets, after the read-back', async () => {
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const seen: RowSetId[][] = [];
    const result = staged(await stage(CLEAN, { store, seams: { ...NO_DATA_STAGE_SEAMS, afterWrite: (facts) => seen.push([...facts()]) } }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.length).toBe(4);
    expect(result.defects).toStrictEqual([]);
  });
});

/** The tsconfig step's inputs over `held`, parsed in-process. */
async function tsconfigInput(held: readonly Realized[]): Promise<NonNullable<NonNullable<Parameters<typeof stage>[1]>['tsconfig']>> {
  return { gitContent: held.map((file) => ({ root: 'root-1', repository: '', path: file.path })), compilers: DEFAULT_TSCONFIG_COMPILERS, declaredConfigs: () => [], parse: inProcessTsconfigParse(await loadVendoredTypeScript()) };
}
describe('runDataStage: the tsconfig step', () => {
  const files: Realized[] = [
    { path: 'package.json', text: '{"name": "root", "scripts": {"build": "tsc -p tsconfig.json"}}\n' },
    { path: 'tsconfig.json', text: '{"include": ["src"]}\n' },
    { path: 'src/a.ts', text: 'export {};\n' },
  ];

  it('runs over the stage when the family is demanded, on the parse it is handed, with the git content it is handed', async () => {
    const typescript = await loadVendoredTypeScript();
    const jobs: TsconfigJobInput[] = [];
    const result = staged(await stage(files, {
      demand: { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: false },
      tsconfig: {
        gitContent: files.map((file) => ({ root: 'root-1', repository: '', path: file.path })),
        compilers: DEFAULT_TSCONFIG_COMPILERS,
        declaredConfigs: () => [],
        parse: inProcessTsconfigParse(typescript, jobs),
      },
    }));
    expect(jobs.map((job) => job.facts.listing)).toStrictEqual([['package.json', 'tsconfig.json', 'src/a.ts']]);
    expect(result.tsconfig).toMatchObject({ outcome: 'rows', typescript: typescript.version, rows: { files: [{ root: 'root-1', config: 'tsconfig.json', path: 'src/a.ts' }] } });
  });

  const TSCONFIG_ONLY = { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: false } as const;

  it('store off, a declared file past the hold is refused as the held cap: not retryable, the store-on remedy', async () => {
    const manifest = { path: 'package.json', text: '{"scripts": {"build": "tsc -p tsconfig.json"}}\n' };
    const held = extractDataRows({ text: manifest.text, variant: 'json', bom: false }, resolveDataOutputCaps(undefined));
    if (held.outcome !== 'rows') throw new Error('expected rows');
    const two: Realized[] = [manifest, { path: 'tsconfig.json', text: '{}\n' }];
    // The hold fits the manifest's rows and no more, so the config it invokes is refused as past the hold.
    const answer = staged(await stage(two, { demand: TSCONFIG_ONLY, tsconfig: await tsconfigInput(two), rowBytesHeld: held.bytes })).tsconfig;
    expect(answer).toMatchObject({ outcome: 'refused', refusal: { code: 'PARSE_LIMIT_EXCEEDED', retryable: false } });
    const remedy = answer?.outcome === 'refused' ? answer.refusal.remedy : '';
    expect(remedy).toMatch(/projection store on/u);
    expect(remedy).not.toMatch(/run VAT again/u);
  });

  it.each(['package.json', 'tsconfig.json'])('a tsconfig-only run never tells the root %s to route itself away', async (path) => {
    const broken: Realized[] = files.map((file) => (file.path === path ? { path, text: '{' } : file));
    const result = staged(await stage(broken, { demand: TSCONFIG_ONLY, tsconfig: await tsconfigInput(broken) }));
    const defect = result.defects.find((entry) => entry.path === path);
    expect(defect?.remedy).toBe('fix the file');
  });

  it('does not run when the family is not demanded', async () => {
    const result = staged(await stage(files, { demand: { tables: [], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: false } }));
    expect(result).not.toHaveProperty('tsconfig');
  });

  it('a run naming no TypeScript relation never asks for the declared configs; one running the step asks once', async () => {
    let asked = 0;
    const counting = { ...await tsconfigInput(files), declaredConfigs: (): readonly DeclaredTsconfig[] => {
      asked += 1;
      return [];
    } };
    const before = readWorkCounters()['resolve.tsconfig.declared'];
    const result = staged(await stage(files, { demand: { tables: [], dataRoutes: true, dataValues: false, tsRoutes: false, tsImports: false, workspace: true, tsconfig: false, tsResolve: false }, tsconfig: counting }));
    expect(result.workspace).toMatchObject({ outcome: 'rows' });
    expect([asked, readWorkCounters()['resolve.tsconfig.declared'] - before]).toStrictEqual([0, 0]);
    expect(staged(await stage(files, { demand: TSCONFIG_ONLY, tsconfig: counting })).tsconfig).toMatchObject({ outcome: 'rows' });
    expect(asked).toBe(1);
  });

  it('a demand without the step\'s inputs is a defect of the caller', async () => {
    await expect(stage(files, { demand: { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: true, tsResolve: false } })).rejects.toThrow(/tsconfig/u);
  });
});

describe('runDataStage: the TypeScript resolve step', () => {
  const files: Realized[] = [
    { path: 'package.json', text: '{"name": "root", "scripts": {"build": "tsc -p tsconfig.json"}}\n' },
    { path: 'tsconfig.json', text: '{"include": ["src/a.ts"]}\n' },
    { path: 'src/a.ts', text: "import { b } from './b';\nexport const a = b;\n" },
    { path: 'src/b.ts', text: 'export const b = 1;\n' },
  ];
  const RESOLVE_ONLY = { tables: [], dataRoutes: false, dataValues: false, tsRoutes: false, tsImports: false, workspace: false, tsconfig: false, tsResolve: true } as const;

  it('runs after the tsconfig step and the workspace step, and publishes only its own answer', async () => {
    const result = staged(await stage(files, { demand: RESOLVE_ONLY, tsconfig: await tsconfigInput(files) }));
    expect(result).not.toHaveProperty('tsconfig');
    expect(result).not.toHaveProperty('workspace');
    expect(result.derived).toStrictEqual({});
    const typescript = await loadVendoredTypeScript();
    expect(result.tsResolve).toMatchObject({ outcome: 'rows', typescript: typescript.version });
    const rows = result.tsResolve?.outcome === 'rows' ? result.tsResolve.rows : undefined;
    expect(rows?.programFiles.map(({ path, distance }) => ({ path, distance }))).toStrictEqual([{ path: 'src/a.ts', distance: 0 }, { path: 'src/b.ts', distance: 1 }]);
    expect(rows?.targets.map(({ path, targetKind, target }) => ({ path, targetKind, target }))).toStrictEqual([{ path: 'src/a.ts', targetKind: 'file', target: 'src/b.ts' }]);
  });

  it('carries the tsconfig family\'s refusal as its own, and publishes the family beside it when both are named', async () => {
    const broken: Realized[] = [files[0] as Realized, { path: 'tsconfig.json', text: '{"extends": "./missing.json"}\n' }, ...files.slice(2)];
    const result = staged(await stage(broken, { demand: { ...RESOLVE_ONLY, tsconfig: true }, tsconfig: await tsconfigInput(broken) }));
    expect(result.tsconfig?.outcome).toBe('refused');
    expect(result.tsResolve).toStrictEqual({ outcome: 'refused', typescript: result.tsconfig?.typescript, refusal: result.tsconfig?.outcome === 'refused' ? result.tsconfig.refusal : undefined });
  });

  it('reports every demanded config on `reduces`: storeOff with no store, and empty maps when no step ran', async () => {
    const off = staged(await stage(files, { demand: RESOLVE_ONLY, tsconfig: await tsconfigInput(files) }));
    expect([...off.reduces.tsconfig]).toStrictEqual([['root-1:tsconfig.json', 'storeOff']]);
    expect([...off.reduces.tsResolve]).toStrictEqual([['root-1:tsconfig.json', 'storeOff']]);
    const none = staged(await stage(files));
    expect([none.reduces.tsconfig.size, none.reduces.tsResolve.size]).toStrictEqual([0, 0]);
  });

  it('does not run when none of its relations is named', async () => {
    const result = staged(await stage(files, { demand: { ...RESOLVE_ONLY, tsResolve: false, tsconfig: true }, tsconfig: await tsconfigInput(files) }));
    expect(result).not.toHaveProperty('tsResolve');
  });
});

describe('the query lane routes what a collection claims', () => {
  const claimFiles = [
    { path: 'config/a.json', text: '{"a":1}' },
    { path: 'config/b.jsonl', text: '{"b":1}\n' },
    { path: 'other/c.json', text: '{"c":1}' },
  ];
  const claiming = (dataSchema: boolean) => claimingRouting({ include: ['config/**/*.{json,jsonl}'], dataSchema });

  it('routes claimed json and JSON Lines files with no include glob, and not an unclaimed one', async () => {
    const result = staged(await stage(claimFiles, { routing: claiming(true), demand: EVERYTHING }));
    expect(result.derived.dataRoutes?.map(({ path, variant, state }) => `${path} ${variant} ${state}`))
      .toStrictEqual(['config/a.json json facts', 'config/b.jsonl jsonl facts']);
  });

  it('routes nothing when the collection declares no dataSchema', async () => {
    const result = staged(await stage(claimFiles, { routing: claiming(false), demand: EVERYTHING }));
    expect(result.derived.dataRoutes).toStrictEqual([]);
  });
});
