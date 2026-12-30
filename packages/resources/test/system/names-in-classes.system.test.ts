/** As `names-in-programs.system.test.ts`, for a class of that name: every place in it a use can stand, beside every member that makes TypeScript rewrite the class. */

import { expect, it } from 'vitest';

import { pairsLeftOut } from '../helpers/name-pairs.js';
import { classPrograms, WAY_NAMES, WAYS_AND_KIND } from '../helpers/name-programs.js';
import { judged, seenIn } from '../helpers/names-run.js';

it('a name called hidden never reaches the global from inside a class so called', () => {
  const programs = classPrograms();
  expect(pairsLeftOut(programs, { within: ({ form }) => form, beside: ({ place }) => place, ...WAYS_AND_KIND })).toStrictEqual([]);
  expect(new Set(programs.map(({ way }) => way)).size).toBe(WAY_NAMES.length);
  const { wrong, hidden, unrun, tooSoonToRun } = judged(programs, seenIn);
  expect(wrong).toStrictEqual([]);
  expect(unrun).toStrictEqual([]);
  expect(hidden).toBeGreaterThan(1520);
  expect(tooSoonToRun).toBeLessThan(100);
});
