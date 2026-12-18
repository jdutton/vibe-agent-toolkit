/**
 * The loader computes the keys Ajv stores schemas under with its own small
 * functions over Ajv's public `uriResolver`, never by importing Ajv's internal
 * modules. Each is checked against what Ajv itself computes through its public
 * API (a `MissingRefError` carries the resolved ref and the key it looks up; a
 * schema added under an id is stored under the normalized id), and against the
 * literal keys the loader's fixtures produce.
 */
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';

import { ajvKey, normalizeId, resolveRef } from '../src/ajv-keys.js';

const resolver = new Ajv({ meta: false }).opts.uriResolver;
const ROOT = 'file:///proj/root.schema.json';

const IDS = ['#', '#/', 'file:///proj/a.json#', 'file:///proj/a.json#/', 'https://x.invalid/s.json#/$defs/a', 'frontmatter.schema.json'];
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  [ROOT, './defs/title.json'],
  [ROOT, 'title.json#/$defs/x'],
  [ROOT, '#node'],
  ['file:///proj/sub/', 'leaf.json'],
  ['https://schemas.invalid/pk/a.json', 'b.json'],
  ['frontmatter.schema.json', 'defs.json'],
  [ROOT, 'https://schemas.invalid/title.json#'],
  [ROOT, './my%20title.json'],
];

describe('the loader computes Ajv keys as Ajv does', () => {
  it.each(IDS)('normalizeId(%j)', (id) => {
    const ajv = new Ajv({ meta: false, validateSchema: false });
    ajv.addSchema({}, id);

    expect(Object.keys(ajv.schemas)).toEqual([normalizeId(id)]);
  });

  it.each(PAIRS)('resolveRef(%j, %j) and its key', (base, ref) => {
    const missing = new Ajv.MissingRefError(resolver, base, ref);

    expect(resolveRef(resolver, base, ref)).toBe(missing.missingRef);
    expect(ajvKey(resolver, missing.missingRef)).toBe(missing.missingSchema);
  });

  it('produces the keys the loader fixtures register under', () => {
    expect(ajvKey(resolver, resolveRef(resolver, ROOT, './defs/title.json#/x'))).toBe('file:///proj/defs/title.json');
    expect(ajvKey(resolver, resolveRef(resolver, 'file:///proj/sub/', 'leaf.json'))).toBe('file:///proj/sub/leaf.json');
    expect(resolveRef(resolver, 'frontmatter.schema.json', 'defs.json')).toBe('defs.json');
    expect(normalizeId('http://json-schema.org/draft-07/schema#')).toBe('http://json-schema.org/draft-07/schema');
  });
});
