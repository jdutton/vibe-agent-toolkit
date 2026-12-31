/**
 * Every queryable relation classifies every `text` and `json` column — the kinds that can carry a
 * path — and nothing else: held both ways against the columns the row schema declares, so a new
 * column left unclassified reds, and so does an entry naming a column that is gone or of another
 * kind. The schema is that test's oracle. What the classification then withholds is named outright,
 * so a change to it is a reviewed edit here rather than a re-run of the implementation's filter.
 */

import { describe, expect, it } from 'vitest';

import {
  fileTextColumns,
  projectionColumnTypes,
  queryableRelationSpecs,
  rootlessPathRelations,
} from '../src/index.js';
import { isProjectionTable, storedRelationSpecs } from '../src/projection/derived-table-registry.js';
import { storedRowSetSpecs } from '../src/projection/map-row-sets.js';

/** One fixed order for column names, so the two sides compare as sets. */
function byName(left: string, right: string): number {
  return left.localeCompare(right, 'en');
}

/** Every relation a statement can name, from the one list. */
const QUERYABLE = queryableRelationSpecs();

describe('columnRoles', () => {
  it.each(QUERYABLE.map((spec) => [spec.name, spec] as const))('%s classifies exactly its text and json columns', (_name, spec) => {
    const text = projectionColumnTypes(spec)
      .filter(([, type]) => type.kind === 'text' || type.kind === 'json')
      .map(([column]) => column)
      .sort(byName);
    expect(Object.keys(spec.columnRoles).sort(byName)).toStrictEqual(text);
  });
});

/**
 * The text columns of the blob-keyed tables that hold no text of a file, named outright: a `fileText`
 * column is one the store's write point refuses for a file on the credentials list, so a column added
 * here says in review that it holds none.
 */
describe('the blob-keyed columns that hold no text of a file', () => {
  it('are exactly these', () => {
    const keyed = [...storedRelationSpecs().filter(isProjectionTable).filter(({ scope }) => scope === 'blob'), ...storedRowSetSpecs()];
    const other = Object.fromEntries(keyed
      .map(({ name, columnRoles }) => [name, Object.entries(columnRoles).filter(([, role]) => role !== 'fileText').map(([column]) => column).sort(byName)]));
    expect(other).toStrictEqual({
      blobs: ['contentKey', 'encoding', 'encodingSource'],
      blob_references: ['blob', 'syntacticForm', 'variableExpansion'],
      blob_sections: ['blob'],
      blob_conditions: ['blob', 'code', 'severity'],
      harness_blob_facts: ['blob', 'harness'],
      harness_blob_imports: ['blob', 'harness'],
      skill_text_facts: ['blob', 'frontmatterFence'],
      skill_text_matches: ['blob', 'family', 'patternId'],
      data__files: ['blob', 'variant'],
      data__documents: ['blob', 'rootType', 'variant'],
      data__nodes: ['blob', 'type', 'variant'],
      data__conditions: ['blob', 'code', 'severity', 'variant'],
      ts__files: ['blob', 'variant'],
      ts__imports: ['blob', 'kind', 'resolutionMode', 'scope', 'specifierForm', 'variant'],
      ts__import_names: ['blob', 'variant'],
      ts__exports: ['blob', 'kind', 'space', 'variant'],
      map_rows: ['blob', 'variant'],
      map_failures: ['blob', 'code', 'message', 'variant'],
    });
  });
});

/**
 * The columns of the tables of a tree that do hold a file's text. The store refuses none of them: what fills them reads the
 * facts of a parse, and there are none of a file on the credentials list. So a column added here says in review where its
 * text comes from.
 */
describe('the columns of the tables of a tree that hold text of a file', () => {
  it('are exactly these', () => {
    const held = storedRelationSpecs().filter(isProjectionTable).filter(({ scope }) => scope === 'extent')
      .flatMap((spec) => fileTextColumns(spec).map((column) => `${spec.name}.${column}`));
    expect(held.toSorted(byName)).toStrictEqual([
      'claude_rule_patterns.pattern',
      'realization_conditions.matchedPattern',
      'realization_conditions.matchedPayload',
      'realization_conditions.message',
      'realization_conditions.sourceRef',
      'resource_tags.tag',
      'resource_tags.value',
      'resources.vatId',
    ]);
  });
});

describe('rootlessPathRelations', () => {
  it('is exactly the relations whose rows carry a root-relative path and no root column', () => {
    expect(rootlessPathRelations()).toStrictEqual([
      'resource_realizations',
      'realization_conditions',
      'claude_rule_patterns',
      'zone_provenance',
      'edge_resolutions',
      'claude_context_chains',
      'claude_context_loads',
      'changed_files',
    ]);
  });

  it('withholds the realizations and keeps the blob tier, whose rows are a function of bytes', () => {
    expect(rootlessPathRelations()).toContain('resource_realizations');
    expect(rootlessPathRelations()).not.toContain('blobs');
    // `roots.path` is absolute: it names its root by itself.
    expect(rootlessPathRelations()).not.toContain('roots');
  });

  it('withholds zone provenance, whose parameter set holds root-relative closure roots and globs', () => {
    expect(rootlessPathRelations()).toContain('zone_provenance');
  });
});
