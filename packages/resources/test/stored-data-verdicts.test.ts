/**
 * Data-schema verdicts served from the store: a run with a store files each verdict the bytes
 * decided under its row set and schema set, and a later run serves it without loading a row. Over
 * the store double, rows built in memory: no worker, no file read.
 */
import { readWorkCounters, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PlannedVerdict, RowSetLoad, RowSetVerdict } from '../src/collection-data-validation.js';
import type { ContentKey } from '../src/content-key.js';
import { ROW_SET_ID_FIELDS, rowSetIdOf } from '../src/projection/row-set-id.js';
import type { ReduceWrite } from '../src/projection/store.js';
import { runStoredReads, type StoreReads } from '../src/projection/stored-reads.js';
import { type CompiledSchema, compileSchema } from '../src/schema-loader.js';
import { storedVerdictSource } from '../src/stored-data-verdicts.js';
import { testContentKey } from '../src/testing.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { rowsOf } from './helpers/data-rows.js';

const PERMISSIVE = { mode: 'permissive', strictSchema: false } as const;
let OBJECT: CompiledSchema;
let STRING: CompiledSchema;
beforeAll(() => {
  OBJECT = compileSchema({ type: 'object' }, PERMISSIVE);
  STRING = compileSchema({ type: 'string' }, PERMISSIVE);
});

const KEY: ContentKey = testContentKey('none', 'config/a.json');
const JSON_ID = rowSetIdOf(KEY, 'data', 'json');

/** A loader answering `text`'s rows, counting its calls. */
function loader(text: string, variant: 'json' | 'yaml' = 'json'): { calls: number; load: () => Promise<RowSetLoad> } {
  const counted = {
    calls: 0,
    load: (): Promise<RowSetLoad> => {
      counted.calls += 1;
      return Promise.resolve({ rows: rowsOf(text, variant) });
    },
  };
  return counted;
}

/** A loader that must not be called: the verdict is served. */
const UNLOADED = (): Promise<RowSetLoad> => Promise.reject(new Error('a served verdict loads no rows'));

/** The store's reads, every reduce write recorded. */
function recordingReads(store: FakeFactStore): { reads: StoreReads; writes: ReduceWrite[][] } {
  const inner = runStoredReads().of(store);
  const writes: ReduceWrite[][] = [];
  return {
    writes,
    reads: { ...inner, writeReduceSubjects: (answers, held) => {
      writes.push([...answers]);
      return inner.writeReduceSubjects(answers, held);
    } },
  };
}

/** A store that records the keys each reduce write holds. */
class HeldRecordingStore extends FakeFactStore {
  readonly held: string[][] = [];
  override writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    this.held.push([...held]);
    return super.writeReduces(writes, held);
  }
}

/** One run's verdict of each planned pair, settled; its loaders' answers by pair. */
async function runOnce(store: FakeFactStore, pairs: ReadonlyArray<PlannedVerdict & { readonly load: () => Promise<RowSetLoad> }>): Promise<RowSetVerdict[]> {
  const source = storedVerdictSource(runStoredReads().of(store));
  const verdictsFor = await source.open(pairs);
  const verdicts = await Promise.all(pairs.map(({ rowSetId, compiled, load }) => verdictsFor(rowSetId, compiled, load)));
  await source.settle();
  return verdicts;
}

/** Compute and file the verdict of {@link JSON_ID} against {@link OBJECT} through `reads`. */
async function fileOne(reads: StoreReads): Promise<void> {
  const source = storedVerdictSource(reads);
  const verdictsFor = await source.open([{ rowSetId: JSON_ID, compiled: OBJECT }]);
  await verdictsFor(JSON_ID, OBJECT, loader('{}').load);
  await source.settle();
}

/** The verdict of {@link JSON_ID} against {@link OBJECT} a run files, as written. */
async function filedWrite(): Promise<ReduceWrite> {
  const { reads, writes } = recordingReads(new FakeFactStore(WIDE_STORE_BUDGETS));
  await fileOne(reads);
  const [filed] = writes.flat();
  if (filed === undefined) throw new Error('expected one filed verdict');
  return filed;
}

const counters = (...names: WorkCounter[]): number[] => names.map((name) => readWorkCounters()[name]);

describe('storedVerdictSource', () => {
  let store: FakeFactStore;

  beforeEach(() => {
    store = new FakeFactStore(WIDE_STORE_BUDGETS);
    __resetWorkCountersForTest();
  });

  it.each([
    ['a zero-error check', '{}'],
    ['a check with errors', '[1]'],
  ])('serves %s a run filed, equal to the computed one, loading no rows', async (_, text) => {
    const [computed] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: loader(text).load }]);
    expect(counters('dataSchema.verdicts.computed', 'dataSchema.verdicts.written')).toEqual([1, 1]);
    __resetWorkCountersForTest();
    const [served] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: UNLOADED }]);
    expect(served).toStrictEqual(computed);
    expect(counters('dataSchema.verdicts.served', 'dataSchema.verdicts.computed', 'dataSchema.verdicts.written')).toEqual([1, 0, 0]);
  });

  it('serves a malformed file\'s verdict', async () => {
    const defect: RowSetLoad = { defect: { state: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 1, column: 2 }, cause: 'malformed' } };
    const [computed] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: () => Promise.resolve(defect) }]);
    const [served] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: UNLOADED }]);
    expect(served).toStrictEqual(computed);
    expect(computed).toMatchObject({ kind: 'unvalidated', reason: { kind: 'defective' } });
  });

  it('never memoizes or files a run refusal, so the next ask and the next run compute again', async () => {
    let refusals = 0;
    const refused = (): Promise<RowSetLoad> => {
      refusals += 1;
      return Promise.reject(new Error('refused by the run'));
    };
    const source = storedVerdictSource(runStoredReads().of(store));
    const verdictsFor = await source.open([{ rowSetId: JSON_ID, compiled: OBJECT }]);
    await expect(verdictsFor(JSON_ID, OBJECT, refused)).rejects.toThrow('refused by the run');
    await expect(verdictsFor(JSON_ID, OBJECT, refused)).rejects.toThrow('refused by the run');
    await source.settle();
    expect(refusals).toBe(2);
    expect(counters('dataSchema.verdicts.computed', 'dataSchema.verdicts.written')).toEqual([0, 0]);
    const counted = loader('{}');
    await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: counted.load }]);
    expect(counted.calls).toBe(1);
  });

  it('reads the store once and writes it once per run, whatever the claim count', async () => {
    const pairs = ['a', 'b', 'c', 'd'].map((name) => ({ rowSetId: rowSetIdOf(testContentKey('none', `config/${name}.json`), 'data', 'json'), compiled: OBJECT, load: loader('{}').load }));
    await runOnce(store, pairs);
    expect([store.readReducesCalls, store.writeReducesCalls]).toEqual([1, 1]);
    await runOnce(store, pairs.map((pair) => ({ ...pair, load: UNLOADED })));
    expect([store.readReducesCalls, store.writeReducesCalls]).toEqual([2, 2]);
  });

  // Red seen: the verdict write held only its own keys, so it could evict an answer the run's other stored reduces served.
  it('holds every reduce key the run held before its write', async () => {
    const recording = new HeldRecordingStore(WIDE_STORE_BUDGETS);
    const reads = runStoredReads().of(recording);
    await reads.writeReduceSubjects([], ['served-by-another-reduce']);
    await fileOne(reads);
    expect(recording.held.at(-1)).toContain('served-by-another-reduce');
  });

  it('files the verdicts of one row set under two schema sets apart, and serves both the run after', async () => {
    const pairs = [{ rowSetId: JSON_ID, compiled: OBJECT, load: loader('{}').load }, { rowSetId: JSON_ID, compiled: STRING, load: loader('{}').load }];
    const computed = await runOnce(store, pairs);
    const served = await runOnce(store, pairs.map((pair) => ({ ...pair, load: UNLOADED })));
    expect(served).toStrictEqual(computed);
  });

  it.each(ROW_SET_ID_FIELDS)('serves no verdict to a row set that differs in %s alone', async (field) => {
    const twin = { ...JSON_ID, [field]: field === 'contentKey' ? testContentKey('none', 'config/b.json') : `another-${field}` } as typeof JSON_ID;
    const [filed] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: loader('{}').load }]);
    const another = loader('[]');
    const [verdict] = await runOnce(store, [{ rowSetId: twin, compiled: OBJECT, load: another.load }]);
    expect(another.calls).toBe(1);
    expect(verdict).not.toStrictEqual(filed);
  });

  it('reads nothing and writes nothing when no pair is planned', async () => {
    const source = storedVerdictSource(runStoredReads().of(store));
    await source.open([]);
    await source.settle();
    expect([store.readReducesCalls, store.writeReducesCalls]).toEqual([0, 0]);
  });

  it.each([
    ['not the strict document', { document: JSON.stringify({ kind: 'checked', documents: 1 }) }],
    ['not JSON', { document: '{' }],
    // Its document reads back, but its key is not the key of the calls it holds.
    ['under a key its calls do not make', { calls: 'altered' }],
  ])('replaces a stored answer %s, and serves the replacement the run after', async (_, altered) => {
    const filed = await filedWrite();
    await store.writeReduces([{ ...filed, ...altered, replace: false }], []);
    __resetWorkCountersForTest();
    const counted = loader('{}');
    await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: counted.load }]);
    expect(counted.calls).toBe(1);
    expect(counters('dataSchema.verdicts.computed', 'dataSchema.verdicts.written')).toEqual([1, 1]);
    const [served] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: UNLOADED }]);
    expect(served).toEqual({ kind: 'checked', documents: 1, errors: [] });
    expect(counters('dataSchema.verdicts.served')).toEqual([1]);
  });

  it('counts no verdict written when the store write rejects', async () => {
    const failing = new FakeFactStore(WIDE_STORE_BUDGETS);
    failing.writeReduces = () => Promise.reject(new Error('disk full'));
    const source = storedVerdictSource(runStoredReads().of(failing));
    const verdictsFor = await source.open([{ rowSetId: JSON_ID, compiled: OBJECT }]);
    await verdictsFor(JSON_ID, OBJECT, loader('{}').load);
    await expect(source.settle()).rejects.toThrow('disk full');
    expect(counters('dataSchema.verdicts.computed', 'dataSchema.verdicts.written')).toEqual([1, 0]);
  });

  it('computes every run, and never files, a verdict that would not read back equal', async () => {
    // Ajv hands `const`'s schema value back as the param: an Infinity no JSON round trip keeps.
    const infinite = compileSchema({ const: Number.POSITIVE_INFINITY }, PERMISSIVE);
    for (let run = 0; run < 2; run += 1) {
      const counted = loader('1');
      const [verdict] = await runOnce(store, [{ rowSetId: JSON_ID, compiled: infinite, load: counted.load }]);
      expect(verdict).toMatchObject({ kind: 'checked', errors: [{ keyword: 'const' }] });
      expect(counted.calls).toBe(1);
    }
    expect(counters('dataSchema.verdicts.computed', 'dataSchema.verdicts.unstorable', 'dataSchema.verdicts.written')).toEqual([2, 2, 0]);
  });

  it.each([
    ['another variant', rowSetIdOf(KEY, 'data', 'yaml'), () => OBJECT, 'a: 1\n'],
    ['another schema set', JSON_ID, () => STRING, '{}'],
    ['other bytes', rowSetIdOf(testContentKey('none', 'config/b.json'), 'data', 'json'), () => OBJECT, '{}'],
  ] as const)('does not serve a pair differing only in %s', async (_, rowSetId, compiled, text) => {
    await runOnce(store, [{ rowSetId: JSON_ID, compiled: OBJECT, load: loader('{}').load }]);
    const counted = loader(text, rowSetId.variant === 'yaml' ? 'yaml' : 'json');
    await runOnce(store, [{ rowSetId, compiled: compiled(), load: counted.load }]);
    expect(counted.calls).toBe(1);
  });
});
