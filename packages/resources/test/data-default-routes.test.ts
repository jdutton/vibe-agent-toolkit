import { describe, expect, it } from 'vitest';

import { dataExtensionOf } from '../src/projection/data-default-routes.js';

describe('dataExtensionOf', () => {
  it.each([
    ['a/B.JSON', { variant: 'json' }],
    ['c.jsonc', { variant: 'jsonc' }],
    ['x.yml', { variant: 'yaml' }],
    ['x.YAML', { variant: 'yaml' }],
    ['logs/a.NDJSON', { announced: '.ndjson' }],
    ['a.jsonl', { announced: '.jsonl' }],
  ])('classifies %s', (path, expected) => {
    expect(dataExtensionOf(path)).toEqual(expected);
  });

  it.each(['notes.toml', '.npmrc', 'dir.json/file', 'noext'])('leaves %s unclassified', (path) => {
    expect(dataExtensionOf(path)).toBeUndefined();
  });
});
