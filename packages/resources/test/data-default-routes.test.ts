import { describe, expect, it } from 'vitest';

import { dataExtensionOf } from '../src/projection/data-default-routes.js';

describe('dataExtensionOf', () => {
  it.each([
    ['a/B.JSON', 'json'],
    ['c.jsonc', 'jsonc'],
    ['x.yml', 'yaml'],
    ['x.YAML', 'yaml'],
    ['logs/a.NDJSON', 'jsonl'],
    ['a.jsonl', 'jsonl'],
  ])('classifies %s', (path, expected) => {
    expect(dataExtensionOf(path)).toBe(expected);
  });

  it.each(['notes.toml', '.npmrc', 'dir.json/file', 'noext'])('leaves %s unclassified', (path) => {
    expect(dataExtensionOf(path)).toBeUndefined();
  });
});
