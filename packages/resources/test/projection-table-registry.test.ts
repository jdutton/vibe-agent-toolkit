import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { type ContentKey, contentKeyParts, formatContentKey } from '../src/content-key.js';
import { NO_GIT_MEMBERS, RunContentCache } from '../src/projection/content-cache.js';
import { isProjectionTable, type ProjectionTableEntry, storedRelationSpecs } from '../src/projection/derived-table-registry.js';
import { exportProjection } from '../src/projection/export.js';
import { ProjectionBuilder } from '../src/projection/projection.js';
import { PROJECTION_TABLES, type ProjectionTableName } from '../src/projection/table-registry.js';

import { EXPECTED_TABLES } from './helpers/expected-projection-tables.js';

/**
 * A markdown key whose hex is one repeated digit, so two keys sort by that digit.
 *
 * @param digit - The hex digit to repeat
 * @returns The key
 */
function hexKey(digit: string): ContentKey {
  return formatContentKey({ parserKind: 'markdown', keyKind: 'sha256', hex: digit.repeat(64) });
}

const ROOT = safePath.join(normalizedTmpdir(), 'vat-table-registry');

/**
 * Every table's primary key, transcribed from `exportProjection`'s sort-key
 * lambdas as they stood *before* the registry existed.
 *
 * This is the characterization pin for the refactor: the export's byte-identity
 * across hosts is a claim about exactly these tuples, so a registry that
 * silently reordered or dropped a key component would change bytes no other
 * test in this package is positioned to notice.
 *
 * `realizationConditions` grew two columns after the registry existed
 * (`sourceLine`, `sourceRef`): the 4-column key silently collapsed two
 * DIFFERENT unresolved `@` references in one file to a single stored row, so a
 * `warning` could hide behind an `info` the walk visited first. Widening the
 * key — and therefore `exportProjection`'s sort tuple, which this pin also
 * governs — is the fix, not a drift the pin failed to catch.
 *
 * `blobConditions` grew `ordinal` (per code, in emission order) for the same
 * reason: two identical findings on one line collapsed to one stored row, and
 * the parser's order was lost to the key's.
 */
const EXPECTED_PRIMARY_KEYS: Record<ProjectionTableName, readonly string[]> = {
  roots: ['id'],
  resources: ['resourceId'],
  resourceRealizations: ['extentId', 'path'],
  resourceExtents: ['resourceId', 'extentId'],
  resourceTags: ['resourceId', 'tag', 'value', 'source'],
  realizationConditions: ['extentId', 'path', 'code', 'resourceId', 'sourcePath', 'sourceLine', 'sourceRef'],
  claudeRulePatterns: ['resourceId', 'ordinal'],
  resolutionContexts: ['contextId'],
  zoneProvenance: ['contextId', 'contributorId'],
  blobs: ['contentKey'],
  blobReferences: ['blob', 'ordinal'],
  blobSections: ['blob', 'ordinal'],
  blobConditions: ['blob', 'code', 'ordinal', 'line', 'message'],
  harnessBlobFacts: ['blob', 'harness'],
  harnessBlobImports: ['blob', 'harness', 'ordinal'],
  skillTextFacts: ['blob'],
  skillTextMatches: ['blob', 'ordinal'],
};

/**
 * The snake_case name each table carries. Derived in production from the field
 * name; pinned here because a JSON Schema filename and a future
 * `COPY … FROM <table>` both spell it, and a derivation nobody checks is a
 * guess.
 */
const EXPECTED_SQL_NAMES: Record<ProjectionTableName, string> = {
  roots: 'roots',
  resources: 'resources',
  resourceRealizations: 'resource_realizations',
  resourceExtents: 'resource_extents',
  resourceTags: 'resource_tags',
  realizationConditions: 'realization_conditions',
  claudeRulePatterns: 'claude_rule_patterns',
  resolutionContexts: 'resolution_contexts',
  zoneProvenance: 'zone_provenance',
  blobs: 'blobs',
  blobReferences: 'blob_references',
  blobSections: 'blob_sections',
  blobConditions: 'blob_conditions',
  harnessBlobFacts: 'harness_blob_facts',
  harnessBlobImports: 'harness_blob_imports',
  skillTextFacts: 'skill_text_facts',
  skillTextMatches: 'skill_text_matches',
};

/**
 * Full column lists for three tables, in the order their Zod schemas declare
 * them — the order a storage backend's `INSERT (<columns>)` will use.
 *
 * Three rather than fifteen, chosen for what each one can break:
 * `resourceRealizations` and `resolutionContexts` are the two row schemas
 * wrapped in `.superRefine()`, so their shape sits one `ZodEffects` deep and a
 * registry that only looked for `.shape` would report nothing for them.
 * `blobReferences` is the one whose columns come partly from a spread
 * (`...LEXICAL_FEATURE_COLUMNS`), where "declaration order" is a claim about
 * spread order rather than about a single literal.
 */
const EXPECTED_COLUMNS = {
  resourceRealizations: [
    'resourceId',
    'extentId',
    'path',
    'pathLower',
    'basenameLower',
    'dir',
    'depth',
    'ext',
    'mime',
    'contentKey',
    'contentState',
    'contentFaultClass',
    'mtime',
    'exists',
    'isDirectory',
    'gitignored',
    'isSymlink',
    'symlinkResolves',
  ],
  resolutionContexts: ['contextId', 'species', 'kind', 'rootId', 'extentContextId', 'role'],
  blobReferences: [
    'blob',
    'ordinal',
    'rawRef',
    'text',
    'line',
    'column',
    'startOffset',
    'endOffset',
    'astIndex',
    'syntacticForm',
    'hasExtension',
    'leadingAt',
    'slashCount',
    'variableExpansion',
    'inCodeSpan',
    'inFence',
  ],
} as const satisfies Partial<Record<ProjectionTableName, readonly string[]>>;

/** Every projection table's spec from the one list, paired with the key it names. */
function specEntries(): readonly [ProjectionTableName, ProjectionTableEntry][] {
  return storedRelationSpecs().filter(isProjectionTable).map((spec) => [spec.key, spec]);
}

/**
 * The declared column order, reached through `_def` rather than through the
 * accessors production uses.
 *
 * A second route to the same fact, so the assertion is not the implementation
 * agreeing with itself: `_def.schema` is how a `ZodEffects` holds its inner
 * type and `_def.shape()` is how a `ZodObject` holds its literal, neither of
 * which is `innerType()` or `.shape`.
 */
function declaredColumns(schema: any): readonly string[] {
  const def = schema._def as { schema?: unknown; shape?: () => Record<string, unknown> };
  if (def.schema !== undefined) {
    return declaredColumns(def.schema);
  }
  if (def.shape === undefined) {
    throw new TypeError('not an object schema');
  }
  return Object.keys(def.shape());
}

describe('PROJECTION_TABLES', () => {
  it('covers exactly the tables of Projection, in declaration order', () => {
    expect(specEntries().map(([name]) => name)).toStrictEqual([...EXPECTED_TABLES]);
  });

  it('is filed under the key each spec names', () => {
    for (const [name, spec] of specEntries()) {
      expect(PROJECTION_TABLES[name]).toBe(spec);
    }
  });

  it('lists the tables in the order the exported document emits them', () => {
    // Table order is part of the export's byte identity: a document whose keys
    // moved is a different document even with every row unchanged. Deriving the
    // export from the registry makes that order the registry's to state.
    const tables = exportProjection(new ProjectionBuilder({ root: ROOT, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).build()).tables;

    expect(Object.keys(tables)).toStrictEqual(specEntries().map(([name]) => name));
  });

  it('gives every table the snake_case name SQL and the schema files spell', () => {
    expect(Object.fromEntries(specEntries().map(([name, spec]) => [name, spec.name])))
      .toStrictEqual(EXPECTED_SQL_NAMES);
  });
});

describe('PROJECTION_TABLES partition columns', () => {
  it('partition exactly the blob-scoped tables that carry a `harness` column, by that column', () => {
    // `partitionColumn` is optional on the spec, so a lazily derived table that
    // forgot it would compile and have its rows cleared by any write of the key
    // — the facts one root's run derived, deleted by a run over another root.
    // Asserted both ways: a table that declares it without the column is as
    // wrong as a harness table that does not.
    const declared = Object.fromEntries(specEntries().flatMap(([name, spec]) => {
      const column: string | undefined = 'partitionColumn' in spec ? spec.partitionColumn : undefined;
      return column === undefined ? [] : [[name, column]];
    }));
    const expected = Object.fromEntries(specEntries()
      .filter(([, spec]) => spec.scope === 'blob' && (spec.columns as readonly string[]).includes('harness'))
      .map(([name]) => [name, 'harness']));

    expect(Object.keys(expected).length).toBeGreaterThan(0);
    expect(declared).toStrictEqual(expected);
  });
});

describe('PROJECTION_TABLES primary keys', () => {
  it('are the keys exportProjection sorted by before the registry existed', () => {
    expect(Object.fromEntries(specEntries().map(([name, spec]) => [name, [...spec.primaryKey]])))
      .toStrictEqual(EXPECTED_PRIMARY_KEYS);
  });

  it('name only real columns of their own row schema', () => {
    for (const [name, spec] of specEntries()) {
      expect(spec.primaryKey.length, name).toBeGreaterThan(0);
      for (const column of spec.primaryKey) {
        expect(spec.columns, name).toContain(column);
      }
    }
  });

  it('are the order exportProjection actually returns rows in', () => {
    // The behavioural half of the pin above: `realization_conditions`'s key puts
    // `code` third, and these two rows differ only in `code`. Inserted
    // high-then-low, they must come back low-then-high — which they only do if
    // `code` really is the third component of the key the export reads.
    const builder = new ProjectionBuilder({ root: ROOT, contentCache: new RunContentCache(NO_GIT_MEMBERS) });
    for (const code of ['ZZZ_LATER', 'AAA_EARLIER']) {
      builder.addCondition({
        extentId: 'ctx',
        path: 'docs/a.md',
        code,
        severity: 'info',
        message: 'fixture',
        resourceId: 'res',
        sourcePath: null,
        sourceLine: null,
        sourceRef: null,
        targetExists: null,
        matchedPattern: null,
        matchedPayload: null,
        targetFaultClass: null,
      });
    }

    const rows = exportProjection(builder.build()).tables.realizationConditions;

    expect(rows.map((row) => row.code)).toStrictEqual(['AAA_EARLIER', 'ZZZ_LATER']);
  });

  it('order their components — a mixed string/number key is not commutative', () => {
    // `blob_sections` is keyed (blob, ordinal), one string then one number. Four
    // rows across TWO blobs with the ordinals crossed: keyed blob-first they come
    // back a2, a10, b2, b10; keyed ordinal-first they would come back a2, b2,
    // a10, b10. A fixture on a single blob cannot tell those apart, which is
    // exactly the shape of fixture that proves nothing.
    const builder = new ProjectionBuilder({ root: ROOT, contentCache: new RunContentCache(NO_GIT_MEMBERS) });
    for (const blob of [hexKey('b'), hexKey('a')]) {
      for (const ordinal of [10, 2]) {
        builder.addBlobSection({
          blob,
          ordinal,
          depth: 1,
          title: 'H',
          slug: 'h',
          slugOccurrence: 0,
          parentOrdinal: null,
          lineStart: 1,
          lineEnd: 2,
          bytes: 10,
          tokens: 3,
        });
      }
    }

    const rows = exportProjection(builder.build()).tables.blobSections;

    expect(rows.map((row) => [contentKeyParts(row.blob).hex[0], row.ordinal])).toStrictEqual([
      ['a', 2],
      ['a', 10],
      ['b', 2],
      ['b', 10],
    ]);
  });
});

describe('PROJECTION_TABLES columns', () => {
  it('follow the order each row schema declares, refinements and all', () => {
    for (const [name, spec] of specEntries()) {
      expect([...spec.columns], name).toStrictEqual([...declaredColumns(spec.schema)]);
    }
  });

  it('match the columns pinned for the two refined tables and the spread one', () => {
    for (const [name, columns] of Object.entries(EXPECTED_COLUMNS)) {
      expect([...PROJECTION_TABLES[name as keyof typeof EXPECTED_COLUMNS].columns], name)
        .toStrictEqual([...columns]);
    }
  });

  it('never come back empty — the failure mode of an unwrapped ZodEffects', () => {
    for (const [name, spec] of specEntries()) {
      expect(spec.columns.length, name).toBeGreaterThan(1);
    }
  });
});
