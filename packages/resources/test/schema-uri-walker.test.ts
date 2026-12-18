import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compileSchema, loadSchema, type SchemaClosure } from '../src/schema-loader.js';
import {
  walkFrontmatterUriReferences,
  type FrontmatterUriCapture,
} from '../src/schema-uri-walker.js';

import { setupTempDirTestSuite, writeSchemaFiles } from './test-helpers.js';

const STRICT = { mode: 'strict', strictSchema: false } as const;
const URI_REF = { type: 'string', format: 'uri-reference' };
const ROOT = 'root.schema.json';

/** Walk `data` against a schema held in memory. */
function walkInMemory(data: unknown, schema: object): FrontmatterUriCapture[] {
  return walkFrontmatterUriReferences(data, compileSchema(schema, STRICT).closure);
}

function shape(c: FrontmatterUriCapture[]): Array<[string, string, string]> {
  return c.map((x) => [x.dottedPath, x.value, x.format]);
}

// Shared expected output for tests that capture `a` and `b` top-level uri-reference
// values — used by both the composite-keyword and `$ref` tests to assert the same
// outcome from different schema shapes.
const A_B_URI_REF_CAPTURES: Array<[string, string, string]> = [
  ['a', 'docs/a.md', 'uri-reference'],
  ['b', 'docs/b.md', 'uri-reference'],
];
const A_B_DATA = { a: 'docs/a.md', b: 'docs/b.md' };

/** A schema whose `k` is a `K`, and a `K` holds a URI `u` and another `K`: recursive to any data depth. */
const RECURSIVE_K = {
  type: 'object',
  properties: { k: { $ref: '#/$defs/K' } },
  $defs: { K: { type: 'object', properties: { u: URI_REF, k: { $ref: '#/$defs/K' } } } },
};

/** Write `files` into `dir`, load `ROOT` and walk `data` against it. */
function walkLoadedIn(dir: string, files: Record<string, object>, data: unknown): Array<[string, string, string]> {
  writeSchemaFiles(dir, files);
  return shape(walkFrontmatterUriReferences(data, loadSchema(ROOT, dir, STRICT).closure));
}

describe('walkFrontmatterUriReferences', () => {
  it('captures a single top-level uri-reference property', () => {
    const schema = {
      type: 'object',
      properties: { parent: { type: 'string', format: 'uri-reference' } },
    };
    expect(shape(walkInMemory({ parent: 'docs/parent.md' }, schema))).toEqual([
      ['parent', 'docs/parent.md', 'uri-reference'],
    ]);
  });

  it('returns nothing when value is not a string', () => {
    const schema = {
      type: 'object',
      properties: { parent: { type: 'string', format: 'uri-reference' } },
    };
    // Non-string values are AJV's responsibility; walker stays out of the way.
    expect(walkInMemory({ parent: 42 }, schema)).toEqual([]);
    expect(walkInMemory({ parent: true }, schema)).toEqual([]);
    expect(walkInMemory({ parent: null }, schema)).toEqual([]);
    expect(walkInMemory({ parent: ['x'] }, schema)).toEqual([]);
    expect(walkInMemory({ parent: { x: 1 } }, schema)).toEqual([]);
    expect(walkInMemory({}, schema)).toEqual([]);
  });

  it('walks union type ([string, null]) and skips null values', () => {
    const schema = {
      type: 'object',
      properties: { x: { type: ['string', 'null'], format: 'uri-reference' } },
    };
    expect(walkInMemory({ x: null }, schema)).toEqual([]);
    expect(shape(walkInMemory({ x: 'docs/a.md' }, schema))).toEqual([
      ['x', 'docs/a.md', 'uri-reference'],
    ]);
  });

  it('captures all four URI-family formats', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'string', format: 'uri-reference' },
        b: { type: 'string', format: 'uri' },
        c: { type: 'string', format: 'iri-reference' },
        d: { type: 'string', format: 'iri' },
      },
    };
    expect(shape(walkInMemory(
      { a: 'x', b: 'https://x', c: 'y', d: 'https://y' },
      schema,
    ))).toEqual([
      ['a', 'x', 'uri-reference'],
      ['b', 'https://x', 'uri'],
      ['c', 'y', 'iri-reference'],
      ['d', 'https://y', 'iri'],
    ]);
  });

  it('does NOT capture uri-template or unrelated formats', () => {
    const schema = {
      type: 'object',
      properties: {
        t: { type: 'string', format: 'uri-template' },
        e: { type: 'string', format: 'email' },
        d: { type: 'string', format: 'date' },
        n: { type: 'string' },
      },
    };
    expect(walkInMemory(
      { t: '/users/{id}', e: 'a@b.c', d: '2026-01-01', n: 'hi' },
      schema,
    )).toEqual([]);
  });

  it('recurses into nested properties', () => {
    const schema = {
      type: 'object',
      properties: {
        meta: {
          type: 'object',
          properties: { source: { type: 'string', format: 'uri-reference' } },
        },
      },
    };
    expect(shape(walkInMemory(
      { meta: { source: 'docs/x.md' } },
      schema,
    ))).toEqual([['meta.source', 'docs/x.md', 'uri-reference']]);
  });

  it('walks homogeneous arrays', () => {
    const schema = {
      type: 'object',
      properties: {
        artifacts: { type: 'array', items: { type: 'string', format: 'uri-reference' } },
      },
    };
    expect(shape(walkInMemory(
      { artifacts: ['docs/a.md', 'docs/b.md'] },
      schema,
    ))).toEqual([
      ['artifacts[0]', 'docs/a.md', 'uri-reference'],
      ['artifacts[1]', 'docs/b.md', 'uri-reference'],
    ]);
  });

  it('walks array of objects with uri-reference inside', () => {
    const schema = {
      type: 'object',
      properties: {
        citations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              adr: { type: 'string', format: 'uri-reference' },
              note: { type: 'string' },
            },
          },
        },
      },
    };
    expect(shape(walkInMemory({
      citations: [
        { adr: 'docs/adr/0001.md', note: 'init' },
        { adr: 'docs/adr/0007.md#decision' },
      ],
    }, schema))).toEqual([
      ['citations[0].adr', 'docs/adr/0001.md', 'uri-reference'],
      ['citations[1].adr', 'docs/adr/0007.md#decision', 'uri-reference'],
    ]);
  });

  it('walks tuple-form items', () => {
    const schema = {
      type: 'object',
      properties: {
        pair: {
          type: 'array',
          items: [
            { type: 'string', format: 'uri-reference' },
            { type: 'string' },
          ],
        },
      },
    };
    expect(shape(walkInMemory(
      { pair: ['docs/a.md', 'literal'] },
      schema,
    ))).toEqual([['pair[0]', 'docs/a.md', 'uri-reference']]);
  });

  it('walks oneOf branches AND sibling properties (AND semantics)', () => {
    // C1: composite keywords must not short-circuit sibling keywords.
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'string', format: 'uri-reference' },
        b: {
          oneOf: [{ type: 'string', format: 'uri-reference' }],
        },
      },
    };
    expect(shape(walkInMemory(A_B_DATA, schema))).toEqual(A_B_URI_REF_CAPTURES);
  });

  it('walks all branches of oneOf / anyOf / allOf', () => {
    const schema = {
      type: 'object',
      properties: {
        ref: {
          oneOf: [
            { type: 'string', format: 'uri-reference' },
            { type: 'object', properties: { href: { type: 'string', format: 'uri-reference' } } },
          ],
        },
      },
    };
    // Branch 1
    expect(shape(walkInMemory({ ref: 'docs/x.md' }, schema))).toEqual([
      ['ref', 'docs/x.md', 'uri-reference'],
    ]);
    // Branch 2
    expect(shape(walkInMemory({ ref: { href: 'docs/y.md' } }, schema))).toEqual([
      ['ref.href', 'docs/y.md', 'uri-reference'],
    ]);
  });

  it('deduplicates captures when multiple branches match the same (pointer, value)', () => {
    // C2: two branches both classify the same string as uri-reference.
    const schema = {
      type: 'object',
      properties: {
        ref: {
          anyOf: [
            { type: 'string', format: 'uri-reference' },
            { type: 'string', format: 'uri-reference', minLength: 1 },
          ],
        },
      },
    };
    expect(shape(walkInMemory({ ref: 'docs/x.md' }, schema))).toEqual([
      ['ref', 'docs/x.md', 'uri-reference'],
    ]);
  });

  it('resolves $ref against schema root ($defs)', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { $ref: '#/$defs/MdRef' },
        b: { $ref: '#/$defs/MdRef' },
      },
      $defs: { MdRef: { type: 'string', format: 'uri-reference' } },
    };
    expect(shape(walkInMemory(A_B_DATA, schema))).toEqual(A_B_URI_REF_CAPTURES);
  });

  it('resolves $ref against schema root (definitions, draft-04/06)', () => {
    // H6: legacy definitions key, common in draft-04/06 schemas.
    const schema = {
      type: 'object',
      properties: { a: { $ref: '#/definitions/MdRef' } },
      definitions: { MdRef: { type: 'string', format: 'uri-reference' } },
    };
    expect(shape(walkInMemory({ a: 'docs/a.md' }, schema))).toEqual([
      ['a', 'docs/a.md', 'uri-reference'],
    ]);
  });

  it('resolves chained $ref ($ref -> $ref)', () => {
    const schema = {
      type: 'object',
      properties: { a: { $ref: '#/$defs/Alias' } },
      $defs: {
        Alias: { $ref: '#/$defs/MdRef' },
        MdRef: { type: 'string', format: 'uri-reference' },
      },
    };
    expect(shape(walkInMemory({ a: 'docs/a.md' }, schema))).toEqual([
      ['a', 'docs/a.md', 'uri-reference'],
    ]);
  });

  it('does not crash on cyclic $ref', () => {
    // H3: cycle protection via visited-set on recursion stack.
    const schema = {
      type: 'object',
      properties: { x: { $ref: '#/$defs/Node' } },
      $defs: {
        Node: {
          oneOf: [
            { $ref: '#/$defs/Node' },
            { type: 'string', format: 'uri-reference' },
          ],
        },
      },
    };
    expect(shape(walkInMemory({ x: 'docs/a.md' }, schema))).toEqual([
      ['x', 'docs/a.md', 'uri-reference'],
    ]);
  });

  it('follows a recursive $ref as deep as the data goes', () => {

    expect(shape(walkInMemory({ k: { u: 'a.md', k: { u: 'b.md', k: { u: 'c.md' } } } }, RECURSIVE_K))).toEqual([
      ['k.u', 'a.md', 'uri-reference'],
      ['k.k.u', 'b.md', 'uri-reference'],
      ['k.k.k.u', 'c.md', 'uri-reference'],
    ]);
  });

  it('stops at data that contains itself', () => {
    const looped: Record<string, unknown> = { u: 'a.md' };
    looped['k'] = looped;

    expect(shape(walkInMemory({ k: looped }, RECURSIVE_K))).toEqual([['k.u', 'a.md', 'uri-reference']]);
  });

  it('escapes special characters in property names per RFC 6901', () => {
    const schema = {
      type: 'object',
      properties: { 'a/b': { type: 'string', format: 'uri-reference' } },
    };
    const result = walkInMemory({ 'a/b': 'docs/x.md' }, schema);
    expect(result).toHaveLength(1);
    expect(result[0]?.pointer).toBe('/a~1b');
    expect(result[0]?.dottedPath).toBe('a/b');
  });

  it('handles a $ref the closure does not resolve gracefully (no capture, no throw)', () => {
    const { closure } = compileSchema({ type: 'object', properties: { x: { $ref: '#/$defs/Missing' } }, $defs: { Missing: URI_REF } }, STRICT);
    const blind: SchemaClosure = { ...closure, refs: { ...closure.refs, resolve: () => undefined } };
    expect(walkFrontmatterUriReferences({ x: 'docs/a.md' }, blind)).toEqual([]);
  });

  it('walks a $ref AND its sibling properties (extending a shared base)', () => {
    const schema = {
      type: 'object',
      properties: { doc: { $ref: '#/$defs/Base', properties: { extra: URI_REF } } },
      $defs: { Base: { type: 'object', properties: { link: URI_REF } } },
    };
    expect(shape(walkInMemory({ doc: { link: 'docs/l.md', extra: 'docs/e.md' } }, schema))).toEqual([
      ['doc.link', 'docs/l.md', 'uri-reference'],
      ['doc.extra', 'docs/e.md', 'uri-reference'],
    ]);
  });

  it('skips when frontmatter is undefined', () => {
    const schema = {
      type: 'object',
      properties: { x: { type: 'string', format: 'uri-reference' } },
    };
    expect(walkInMemory(undefined, schema)).toEqual([]);
  });

  describe('across the files of a loaded closure', () => {
    const suite = setupTempDirTestSuite('schema-uri-walker-');
    beforeEach(suite.beforeEach);
    afterEach(suite.afterEach);

    const walkLoaded = (files: Record<string, object>, data: unknown): Array<[string, string, string]> => walkLoadedIn(suite.tempDir, files, data);

    const DEFS = { $defs: { Parent: URI_REF }, properties: { sibling: URI_REF } };

    it('follows a $ref with a JSON Pointer into another file', () => {
      expect(walkLoaded(
        { [ROOT]: { type: 'object', properties: { parent: { $ref: './defs.json#/$defs/Parent' } } }, 'defs.json': DEFS },
        { parent: 'docs/p.md' },
      )).toEqual([['parent', 'docs/p.md', 'uri-reference']]);
    });

    it('follows a $ref to a whole file, then its own properties', () => {
      expect(walkLoaded(
        { [ROOT]: { type: 'object', properties: { nested: { $ref: 'defs.json' } } }, 'defs.json': DEFS },
        { nested: { sibling: 'docs/s.md' } },
      )).toEqual([['nested.sibling', 'docs/s.md', 'uri-reference']]);
    });

    it('resolves a ref inside a referenced file against that file, not against the referrer', () => {
      // `./leaf.json` names `defs/leaf.json` from `defs/defs.json`; from the root it would name `leaf.json`.
      expect(walkLoaded(
        {
          [ROOT]: { type: 'object', properties: { nested: { $ref: './defs/defs.json' } } },
          'defs/defs.json': { type: 'object', properties: { sibling: { $ref: './leaf.json' } } },
          'defs/leaf.json': URI_REF,
          'leaf.json': { type: 'string' },
        },
        { nested: { sibling: 'docs/s.md' } },
      )).toEqual([['nested.sibling', 'docs/s.md', 'uri-reference']]);
    });

    it('resolves a ref through the $id alias Ajv registered for a file', () => {
      const id = 'https://schemas.invalid/defs.json';
      expect(walkLoaded(
        {
          [ROOT]: { type: 'object', properties: { first: { $ref: './defs.json' }, parent: { $ref: `${id}#/properties/sibling` } } },
          'defs.json': { $id: id, ...DEFS },
        },
        { parent: 'docs/p.md' },
      )).toEqual([['parent', 'docs/p.md', 'uri-reference']]);
    });

    it('resolves a ref under a nested https $id to the file beside the file that wrote it', () => {
      expect(walkLoaded(
        {
          [ROOT]: {
            type: 'object',
            properties: { s: { $ref: '#/$defs/s' } },
            $defs: { s: { $id: 'https://schemas.invalid/s.json', type: 'object', properties: { v: { $ref: 'x.json' } } } },
          },
          'x.json': URI_REF,
        },
        { s: { v: 'docs/v.md' } },
      )).toEqual([['s.v', 'docs/v.md', 'uri-reference']]);
    });

    it('resolves a ref to an $anchor in another file', () => {
      expect(walkLoaded(
        {
          [ROOT]: { type: 'object', properties: { parent: { $ref: './defs.json#parent' } } },
          'defs.json': { $defs: { P: { $anchor: 'parent', ...URI_REF } } },
        },
        { parent: 'docs/p.md' },
      )).toEqual([['parent', 'docs/p.md', 'uri-reference']]);
    });

    const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema';
    const TREE = {
      $schema: DRAFT_2020,
      $dynamicAnchor: 'node',
      type: 'object',
      properties: { u: URI_REF, kids: { type: 'array', items: { $dynamicRef: '#node' } } },
    };

    it('follows a $dynamicRef to its $dynamicAnchor in a referenced file', () => {
      expect(walkLoaded(
        { [ROOT]: { $schema: DRAFT_2020, type: 'object', properties: { tree: { $ref: './tree.json' } } }, 'tree.json': TREE },
        { tree: { u: 'a.md', kids: [{ u: 'b.md', kids: [{ u: 'c.md' }] }] } },
      )).toEqual([
        ['tree.u', 'a.md', 'uri-reference'],
        ['tree.kids[0].u', 'b.md', 'uri-reference'],
        ['tree.kids[0].kids[0].u', 'c.md', 'uri-reference'],
      ]);
    });

    it('follows a $dynamicRef to the outermost $dynamicAnchor on the dynamic scope, as Ajv does', () => {
      const files = {
        [ROOT]: { $schema: DRAFT_2020, $dynamicAnchor: 'node', $ref: './tree.json', properties: { extra: URI_REF } },
        'tree.json': TREE,
      };
      const data = { u: 'a.md', kids: [{ extra: 'e.md' }] };

      expect(walkLoaded(files, data)).toEqual([
        ['u', 'a.md', 'uri-reference'],
        ['kids[0].extra', 'e.md', 'uri-reference'],
      ]);
      // Ajv applies the root's `extra` to a kid: the outer anchor is the one in effect.
      expect(loadSchema(ROOT, suite.tempDir, STRICT).validate({ kids: [{ extra: 5 }] })).toBe(false);
    });

    it('follows a JSON Pointer through an unknown keyword to the file it refs', () => {
      expect(walkLoaded(
        {
          [ROOT]: { type: 'object', properties: { a: { $ref: '#/x-shared/t' } }, 'x-shared': { t: { $ref: 'x.json' } } },
          'x.json': URI_REF,
        },
        { a: 'docs/a.md' },
      )).toEqual([['a', 'docs/a.md', 'uri-reference']]);
    });
  });
});
