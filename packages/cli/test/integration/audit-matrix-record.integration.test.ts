/** The audit matrix runs every shape it has, and its record names nothing that is gone. */
import { readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FILES, recorded } from '../helpers/audit-matrix-suite.js';
import { pairsOf, type ShapeName, SHAPES } from '../helpers/audit-matrix.js';

describe('the audit matrix', () => {
  it('runs every shape in one of its files, and has every file', () => {
    expect(FILES.flat().toSorted((a, b) => a.localeCompare(b))).toEqual(Object.keys(SHAPES).toSorted((a, b) => a.localeCompare(b)));
    const files = readdirSync(import.meta.dirname).filter((name) => /^audit-matrix-\d+of\d+\./.test(name));
    expect(files.toSorted((a, b) => a.localeCompare(b))).toEqual(FILES.map((_shapes, at) => `audit-matrix-${String(at + 1)}of${String(FILES.length)}.integration.test.ts`).toSorted((a, b) => a.localeCompare(b)));
  });

  it('has as many pairs as it says for each thing a host may not be able to make, so that none is left out unseen', () => {
    const needs = (Object.keys(SHAPES) as ShapeName[]).flatMap((shape) => pairsOf(shape).map((pair) => pair.needs.toSorted((a, b) => a.localeCompare(b)).join(' and ')));
    expect(Object.fromEntries(['', 'links', 'denial', 'denial and links'].map((need) => [need, needs.filter((of) => of === need).length]))).toEqual({
      '': 61, links: 30, denial: 31, 'denial and links': 6,
    });
  });

  it('records no wrong twice, and none of a pair or a place it does not have', () => {
    const audits = new Set((Object.keys(SHAPES) as ShapeName[]).flatMap((shape) => pairsOf(shape).flatMap(({ fault, from }) => from.map((place) => `${shape} | ${fault} | ${place}`))));
    const lines = recorded();
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.filter((line) => !audits.has(line.slice(0, line.indexOf(': '))))).toEqual([]);
  });
});
