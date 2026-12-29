import { describe, expect, it } from 'vitest';

import { defineMap } from '../src/authoring.js';

describe('defineMap', () => {
  it('returns the module it was given, for VAT to call', () => {
    const map = (): { a: [] } => ({ a: [] });
    const module = { input: { kinds: ['raw'] }, tables: { a: { n: { type: 'integer' } } }, map } as const;
    expect(defineMap(module)).toBe(module);
  });
});
