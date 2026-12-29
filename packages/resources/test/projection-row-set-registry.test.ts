/**
 * The row-set registry and the three accessors: what each spec declares, and that the accessors
 * return exactly the three registries, in order, each spec carrying its `kind`.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { computeContentKey, orderContentKeys, type ContentKey } from '../src/content-key.js';
import {
  allDerivedSpecs,
  compareRowSetIds,
  compareRows,
  DERIVED_TABLES,
  isProjectionTable,
  isRowSetTable,
  projectionColumnTypes,
  queryableRelationSpecs,
  ROW_SET_ID_FIELDS,
  ROW_SET_TABLES,
  rowSetIdOf,
  rowSetIdText,
  storedRelationSpecs,
  type RowSetId,
  type RowSetIdOf,
} from '../src/index.js';
import { ROOT_RELATIVE_PATH } from '../src/projection/column-kinds.js';
import { STORE_BOOKKEEPING_TABLES } from '../src/projection/store-bookkeeping.js';
import type { DataVariant } from '../src/schemas/projection-data.js';
import type { TsVariant } from '../src/schemas/projection-ts.js';

const DATA_ROW_SET_NAMES = ['data__files', 'data__documents', 'data__nodes', 'data__conditions'];
const TS_ROW_SET_NAMES = ['ts__files', 'ts__imports', 'ts__import_names', 'ts__exports'];
const ROW_SET_NAMES = [...DATA_ROW_SET_NAMES, ...TS_ROW_SET_NAMES];
/** The projection tables in registry order, stated rather than read off the registry: the oracle. */
const PROJECTION_NAMES = [
  'roots', 'resources', 'resource_realizations', 'resource_extents', 'resource_tags', 'realization_conditions',
  'claude_rule_patterns', 'resolution_contexts', 'zone_provenance', 'blobs', 'blob_references', 'blob_sections',
  'blob_conditions', 'harness_blob_facts', 'harness_blob_imports', 'skill_text_facts', 'skill_text_matches',
];

describe('ROW_SET_TABLES', () => {
  const specs = storedRelationSpecs().filter((spec) => isRowSetTable(spec));

  it('holds the data instance\'s four tables, then the ts instance\'s four, by their relation names', () => {
    expect(specs.map((spec) => spec.name)).toStrictEqual(ROW_SET_NAMES);
    expect(ROW_SET_TABLES.dataNodes.name).toBe('data__nodes');
  });

  it('names exactly one head per instance', () => {
    const heads = new Map<string, string[]>();
    for (const spec of specs) {
      if (spec.head) heads.set(spec.instance, [...(heads.get(spec.instance) ?? []), spec.name]);
    }
    expect(Object.fromEntries(heads)).toStrictEqual({ data: ['data__files'], ts: ['ts__files'] });
    expect(new Set(specs.map((spec) => spec.instance))).toStrictEqual(new Set(heads.keys()));
  });

  it('keys every table on blob and variant first, and every key column is a real column', () => {
    for (const spec of specs) {
      expect(spec.primaryKey.slice(0, 2), spec.name).toStrictEqual(['blob', 'variant']);
      for (const column of spec.primaryKey) expect(spec.columns, spec.name).toContain(column);
    }
  });

  it('holds every variant of its instance on every table: the data six, the ts four', () => {
    const variantsOf = { data: ['json', 'jsonc', 'jsonl', 'yaml', 'ini', 'yarnrc'], ts: ['ts', 'dts', 'tsx', 'js'] };
    for (const spec of specs) expect(spec.variants, spec.name).toStrictEqual(variantsOf[spec.instance]);
  });

  it('keys the ts tables on (blob, variant) and then their own columns', () => {
    expect(ROW_SET_TABLES.tsFiles.primaryKey).toStrictEqual(['blob', 'variant']);
    expect(ROW_SET_TABLES.tsImports.primaryKey).toStrictEqual(['blob', 'variant', 'ordinal']);
    expect(ROW_SET_TABLES.tsImportNames.primaryKey).toStrictEqual(['blob', 'variant', 'import', 'seq']);
    expect(ROW_SET_TABLES.tsExports.primaryKey).toStrictEqual(['blob', 'variant', 'seq']);
    expect(ROW_SET_TABLES.tsFiles.head).toBe(true);
  });

  it('holds no path in any ts column: every stored ts fact is a function of the bytes and the variant', () => {
    for (const spec of specs.filter((candidate) => candidate.instance === 'ts')) {
      expect(Object.values<string | undefined>(spec.columnRoles), spec.name).not.toContain(ROOT_RELATIVE_PATH);
      expect(spec.columns, spec.name).not.toContain('path');
      expect(spec.columns, spec.name).not.toContain('root');
    }
  });

  it('classifies data__nodes.value and data__values.value as scalar, with their companions', () => {
    for (const spec of [ROW_SET_TABLES.dataNodes, DERIVED_TABLES.dataValues]) {
      const value = new Map(projectionColumnTypes(spec)).get('value');
      expect(value, spec.name).toStrictEqual({ kind: 'scalar', nullable: true, companions: { type: 'type', lexeme: 'lexeme' } });
    }
  });
});

describe('the relation accessors', () => {
  it('queryableRelationSpecs is projection, then row-set, then derived, each by its kind', () => {
    const kinds = queryableRelationSpecs().map((spec) => spec.kind);
    const runs = kinds.filter((kind, index) => index === 0 || kinds[index - 1] !== kind);
    expect(runs).toStrictEqual(['projection', 'rowSet', 'derived']);
    expect(queryableRelationSpecs().map((spec) => spec.name)).toStrictEqual([
      ...PROJECTION_NAMES,
      ...ROW_SET_NAMES,
      ...allDerivedSpecs().map((spec) => spec.name),
    ]);
  });

  it('storedRelationSpecs is projection then row-set, and nothing derived', () => {
    expect(storedRelationSpecs().map((spec) => spec.name)).toStrictEqual([...PROJECTION_NAMES, ...ROW_SET_NAMES]);
  });

  it('isProjectionTable and isRowSetTable split the queryable relations by kind', () => {
    const queryable = queryableRelationSpecs();
    expect(queryable.filter((spec) => isProjectionTable(spec)).map((spec) => spec.name)).toStrictEqual(PROJECTION_NAMES);
    expect(queryable.filter((spec) => isRowSetTable(spec)).map((spec) => spec.name)).toStrictEqual(ROW_SET_NAMES);
  });

  it('marks data__routes and data__values as produced by the data instance, the workspace relations by the workspace step, git_content by git, the tsconfig relations by the tsconfig step, every other derived relation by a lens', () => {
    const byProducer = (producer: string): string[] =>
      allDerivedSpecs().filter((spec) => spec.producer === producer).map((spec) => spec.name);
    expect(byProducer('data')).toStrictEqual(['data__routes', 'data__values']);
    expect(byProducer('ts')).toStrictEqual(['ts__routes', 'ts_imports']);
    expect(byProducer('workspace')).toStrictEqual(['workspace_packages', 'workspace_dependencies', 'workspace_conditions']);
    expect(byProducer('git')).toStrictEqual(['git_content']);
    expect(byProducer('tsResolve')).toStrictEqual(['ts_import_targets', 'ts_program_files', 'ts_import_conditions']);
    expect(byProducer('tsconfig')).toStrictEqual([
      'tsconfig_invocations', 'tsconfig_references', 'tsconfig_closure', 'tsconfig_configs',
      'tsconfig_extends', 'tsconfig_files', 'tsconfig_paths', 'tsconfig_conditions',
    ]);
    expect([...byProducer('lens'), ...byProducer('data'), ...byProducer('workspace'), ...byProducer('git'), ...byProducer('tsconfig'), ...byProducer('ts'), ...byProducer('tsResolve')].toSorted(compareCodeUnits))
      .toStrictEqual(allDerivedSpecs().map((spec) => spec.name).toSorted(compareCodeUnits));
  });

  it('keys the derived data relations on root and path first, so neither is rootless', () => {
    expect(DERIVED_TABLES.dataRoutes.primaryKey).toStrictEqual(['root', 'path']);
    expect(DERIVED_TABLES.dataValues.primaryKey).toStrictEqual(['root', 'path', 'variant', 'doc', 'pointer']);
    expect(DERIVED_TABLES.workspacePackages.primaryKey).toStrictEqual(['root', 'path']);
    expect(DERIVED_TABLES.workspaceDependencies.primaryKey).toStrictEqual(['root', 'path', 'field', 'name']);
    expect(DERIVED_TABLES.workspaceConditions.primaryKey).toStrictEqual(['root', 'path', 'code', 'seq']);
    expect(DERIVED_TABLES.gitContent.primaryKey).toStrictEqual(['root', 'repository', 'path']);
    expect(DERIVED_TABLES.tsconfigInvocations.primaryKey).toStrictEqual(['root', 'path', 'script', 'segment', 'ordinal']);
    expect(DERIVED_TABLES.tsconfigReferences.primaryKey).toStrictEqual(['root', 'config', 'ordinal']);
    expect(DERIVED_TABLES.tsconfigClosure.primaryKey).toStrictEqual(['root', 'config', 'member']);
    expect(DERIVED_TABLES.tsconfigConfigs.primaryKey).toStrictEqual(['root', 'path']);
    expect(DERIVED_TABLES.tsconfigExtends.primaryKey).toStrictEqual(['root', 'config', 'ordinal']);
    expect(DERIVED_TABLES.tsconfigFiles.primaryKey).toStrictEqual(['root', 'config', 'path']);
    expect(DERIVED_TABLES.tsconfigPaths.primaryKey).toStrictEqual(['root', 'config', 'pattern', 'ordinal']);
    expect(DERIVED_TABLES.tsconfigConditions.primaryKey).toStrictEqual(['root', 'path', 'code', 'seq']);
    expect(DERIVED_TABLES.tsRoutes.primaryKey).toStrictEqual(['root', 'path']);
    expect(DERIVED_TABLES.tsImports.primaryKey).toStrictEqual(['root', 'path', 'ordinal']);
    expect(DERIVED_TABLES.tsImportTargets.primaryKey).toStrictEqual(['root', 'config', 'path', 'ordinal']);
    expect(DERIVED_TABLES.tsProgramFiles.primaryKey).toStrictEqual(['root', 'config', 'path']);
    expect(DERIVED_TABLES.tsImportConditions.primaryKey).toStrictEqual(['root', 'config', 'path', 'ordinal', 'code']);
  });

  it('classifies the resolved graph\'s path columns as root-relative paths, so each is a root-relative column', () => {
    for (const spec of [DERIVED_TABLES.tsImportTargets, DERIVED_TABLES.tsProgramFiles, DERIVED_TABLES.tsImportConditions]) {
      expect(spec.columnRoles).toMatchObject({ config: ROOT_RELATIVE_PATH, path: ROOT_RELATIVE_PATH });
    }
    expect(DERIVED_TABLES.tsImportTargets.columnRoles).toMatchObject({ target: ROOT_RELATIVE_PATH });
  });

  it('orders a root-level condition row, whose config, path and ordinal are NULL, before the rows at a reference, and deterministically', () => {
    // `compareRows` puts a NULL key column first, so the TS_VERSION_SKEW row of a root leads that root's rows.
    const row = (config: string | null, path: string | null, ordinal: number | null, code: string) => ({
      root: 'r0', config, path, ordinal, code, message: 'm', pinnedMajor: null, declaredMajors: null, manifests: null,
    });
    const rows = [
      row('tsconfig.json', 'src/b.ts', 0, 'TS_OUTPUT_REDIRECT_AMBIGUOUS'),
      row(null, null, null, 'TS_VERSION_SKEW'),
      row('tsconfig.json', 'src/a.ts', 3, 'TS_OUTPUT_REDIRECT_AMBIGUOUS'),
    ];
    const compare = compareRows(DERIVED_TABLES.tsImportConditions);
    const sorted = rows.toSorted(compare);
    expect(sorted.map((entry) => entry.path)).toStrictEqual([null, 'src/a.ts', 'src/b.ts']);
    expect(rows.toReversed().toSorted(compare)).toStrictEqual(sorted);
  });

  it('gives ts_imports every ts__imports column but blob, then the three per-run facts', () => {
    expect(DERIVED_TABLES.tsImports.columns).toStrictEqual([
      'root', 'path', ...ROW_SET_TABLES.tsImports.columns.filter((column) => column !== 'blob'), 'package', 'builtin', 'lexicalTarget',
    ]);
    expect(DERIVED_TABLES.tsRoutes.columns).toStrictEqual(DERIVED_TABLES.dataRoutes.columns);
  });
});

describe('row-set ids', () => {
  const keyOf = (text: string): ContentKey => computeContentKey(new TextEncoder().encode(text), 'none');
  // Named in key order, so the expected order below is stated rather than computed by the subject.
  const [keyA, keyB] = [keyOf('a'), keyOf('b')].toSorted(orderContentKeys) as [ContentKey, ContentKey];
  const id = (contentKey: ContentKey, variant: 'json' | 'jsonc'): RowSetId => rowSetIdOf(contentKey, 'data', variant);

  it('gives equal text to equal ids, and other text and a strict order to ids that differ in any one field', () => {
    const base = id(keyA, 'json');
    expect(rowSetIdText({ ...base })).toBe(rowSetIdText(base));
    expect(compareRowSetIds({ ...base }, base)).toBe(0);
    for (const field of Object.keys(base) as (keyof RowSetId)[]) {
      const twin = { ...base, [field]: field === 'contentKey' ? keyB : 'other' };
      expect(rowSetIdText(twin), field).not.toBe(rowSetIdText(base));
      expect(compareRowSetIds(base, twin), field).not.toBe(0);
    }
  });

  it('keys the ledger and its instances on every field of an id between them', () => {
    const { rowSetInstances, rowSetKeys } = STORE_BOOKKEEPING_TABLES;
    const every = Object.keys(id(keyA, 'json')).toSorted(compareCodeUnits);
    expect([...ROW_SET_ID_FIELDS].toSorted(compareCodeUnits)).toStrictEqual(every);
    expect([...rowSetInstances.unique, ...rowSetKeys.unique.filter((column) => column !== 'instanceId')].toSorted(compareCodeUnits)).toStrictEqual(every);
  });

  it('gives a built-in instance empty digests', () => {
    expect(id(keyA, 'json')).toMatchObject({ parametersDigest: '', codeDigest: '', tablesDigest: '', runtimeDigest: '', mapsBelowDigest: '' });
  });

  it('pairs each instance with its own variants only', () => {
    expectTypeOf<RowSetIdOf<'ts'>['variant']>().toEqualTypeOf<TsVariant>();
    expectTypeOf<RowSetIdOf<'data'>['variant']>().toEqualTypeOf<DataVariant>();
    expect(() => rowSetIdOf(keyA, 'ts', 'json')).toThrow(TypeError);
    expect(() => rowSetIdOf(keyA, 'data', 'tsx')).toThrow(TypeError);
  });

  it('orders by content key, then variant', () => {
    const sorted = [id(keyB, 'json'), id(keyA, 'jsonc'), id(keyA, 'json')].toSorted(compareRowSetIds);
    expect(sorted).toStrictEqual([id(keyA, 'json'), id(keyA, 'jsonc'), id(keyB, 'json')]);
  });
});
