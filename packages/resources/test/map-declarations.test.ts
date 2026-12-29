/** What the module of a map declares, as a store keeps it: served while every file of its code reads the same. */

import type { TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { beforeEach, describe, expect, it } from 'vitest';

import { type DeclaredByMap, readMapDeclaration } from '../src/modules/declaration.js';
import type { ModuleFiles } from '../src/modules/files.js';
import type { LoadedMap } from '../src/modules/load-map.js';
import { digestOf } from '../src/projection/map-declaration-subject.js';
import { type DeclaredModule, readingOnce, storedDeclarations } from '../src/projection/map-declarations.js';
import { reduceSubjectText } from '../src/projection/store.js';
import { type StoreReads, runStoredReads } from '../src/projection/stored-reads.js';
import { reduceKeyOf } from '../src/projection/stored-reduce.js';

import { FakeFactStore, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { filesOf } from './helpers/map-modules.js';

const MODULE = 'tools/rule.ts';
const TABLES: TableSpecs = { second: { flag: { type: 'boolean' } }, first: { words: { type: 'text', max: 9, nullable: true }, kind: { type: 'text', oneOf: ['b', 'a'] } } };
/** As a load gives it: checked, and so in the order the check leaves. */
const DECLARED = declaredBy({ input: { kinds: ['raw'] }, tables: TABLES, parameters: { limit: { type: 'integer', nullable: true }, names: { type: 'list', of: { type: 'text' } } } });
function declaredBy(declaration: unknown): DeclaredByMap {
  const read = readMapDeclaration(declaration);
  if (!read.ok) throw new Error(read.problem);
  return { kinds: read.kinds, tables: read.tables, parameters: read.parameters };
}
const TEXTS = { [MODULE]: 'the module', 'tools/words.ts': 'an import', 'tools/data.json': '{}' };

let store: FakeFactStore;
beforeEach(() => { store = new FakeFactStore(WIDE_STORE_BUDGETS); });
/** Another run's reader of the store. */
const reads = (): StoreReads => runStoredReads().of(store);

/** A load that reads every file of `texts`, and gives what {@link DECLARED} says. */
const loadOf = (texts: Readonly<Record<string, string>>) => (files: ModuleFiles) => {
  for (const path of Object.keys(texts)) files.read(path);
  const { kinds, tables, parameters: takes } = DECLARED;
  return Promise.resolve({ ok: true as const, map: { kinds, tables, takes, parameters: {}, program: undefined as unknown as LoadedMap['program'] } });
};

/** Files what the module declares, read from `texts`. */
async function filed(texts: Readonly<Record<string, string>> = TEXTS, runtimeDigest = 'r', module = MODULE): Promise<string> {
  const declarations = await storedDeclarations([module], readingOnce(filesOf(texts)), { reads: reads(), runtimeDigest });
  const { codeDigest } = await declarations.load(module, loadOf(texts));
  await declarations.settle();
  return codeDigest;
}

/** What a later run is served, and settles as such a run does. */
async function servedFrom(texts: Readonly<Record<string, string>>, runtimeDigest = 'r'): Promise<DeclaredModule | undefined> {
  const declarations = await storedDeclarations([MODULE], filesOf(texts), { reads: reads(), runtimeDigest });
  const served = declarations.served(MODULE);
  await declarations.settle();
  return served;
}

describe('what a module declares', () => {
  it('is served as it was filed, its tables and columns in the order it declares them, with the digest of its code', async () => {
    const codeDigest = await filed();
    const served = await servedFrom(TEXTS);
    expect(served).toMatchObject({ codeDigest, declared: DECLARED });
    // The digest of its tables is of this text.
    expect(Object.keys(served?.declared.tables ?? {})).toEqual(['second', 'first']);
    expect(JSON.stringify(served?.declared.tables)).toBe(JSON.stringify(DECLARED.tables));
  });

  it.each<readonly [string, Readonly<Record<string, string>>]>([
    ['the module', { ...TEXTS, [MODULE]: 'edited' }],
    ['a file it imports', { ...TEXTS, 'tools/words.ts': 'edited' }],
    ['a file it imports, gone or not to be read', { [MODULE]: TEXTS[MODULE] ?? '', 'tools/data.json': '{}' }],
    ['all of it', {}],
  ])('is not served once this is another: %s', async (_name, texts) => {
    await filed();
    expect(await servedFrom(texts)).toBeUndefined();
  });

  it('is not served to another runtime', async () => {
    await filed();
    expect(await servedFrom(TEXTS, 'another')).toBeUndefined();
  });

  it('is found again when an edit is taken back, and has another digest for other code', async () => {
    const [one, two] = [await filed(), await filed({ ...TEXTS, 'tools/words.ts': 'edited' })];
    expect(one).not.toBe(two);
    expect([(await servedFrom(TEXTS))?.codeDigest, (await servedFrom({ ...TEXTS, 'tools/words.ts': 'edited' }))?.codeDigest]).toEqual([one, two]);
  });

  it('is let go by the budget of the answers a store keeps, the oldest first', async () => {
    store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, reduceTierBudgetBytes: 1 });
    await filed();
    await filed({ ...TEXTS, [MODULE]: 'another module' });
    expect(await servedFrom(TEXTS)).toBeUndefined();
  });

  it('is kept past the budget by the run it is served to, which files another', async () => {
    store = new FakeFactStore({ ...WIDE_STORE_BUDGETS, reduceTierBudgetBytes: 1 });
    await filed();
    const declarations = await storedDeclarations([MODULE, 'tools/words.ts'], readingOnce(filesOf(TEXTS)), { reads: reads(), runtimeDigest: 'r' });
    expect(declarations.served(MODULE)).toBeDefined();
    await declarations.load('tools/words.ts', loadOf(TEXTS));
    await declarations.settle();
    expect(await servedFrom(TEXTS)).toBeDefined();
  });

  it('is filed again over a record that cannot be read', async () => {
    const id = { reduce: 'mapDeclaration', subject: JSON.stringify([MODULE, digestOf(TEXTS[MODULE])]), anchor: 'r' } as const;
    await filed();
    const [{ calls } = { calls: '' }] = (await reads().reduces([id], 1)).get(reduceSubjectText(id)) ?? [];
    await store.writeReduces([{ ...id, key: reduceKeyOf(id, calls), calls, document: '{}', rows: {}, replace: true }], []);
    expect(await servedFrom(TEXTS)).toBeUndefined();
    await filed();
    expect(await servedFrom(TEXTS)).toMatchObject({ declared: DECLARED });
  });

  it('has another digest for another module of the same files', async () => {
    expect(await filed(TEXTS, 'r', 'tools/words.ts')).not.toBe(await filed());
  });

  it('is digested by the text that was compiled, though a file changes as it loads', async () => {
    let edits = 0;
    const changing: ModuleFiles = { read: (path) => filesOf({ ...TEXTS, [path]: `edit ${String(edits++)}` }).read(path) };
    const files = readingOnce(changing);
    const compiled = files.read(MODULE);
    expect(files.read(MODULE)).toBe(compiled);
    const declarations = await storedDeclarations([MODULE], files, { reads: reads(), runtimeDigest: 'r' });
    await declarations.load(MODULE, loadOf({ [MODULE]: '' }));
    await declarations.settle();
    expect(await servedFrom({ [MODULE]: 'edit 0' })).toBeDefined();
  });

  it('is neither served nor filed without a store', async () => {
    const declarations = await storedDeclarations([MODULE], filesOf(TEXTS), undefined);
    await declarations.load(MODULE, loadOf(TEXTS));
    await declarations.settle();
    expect(declarations.served(MODULE)).toBeUndefined();
  });
});
