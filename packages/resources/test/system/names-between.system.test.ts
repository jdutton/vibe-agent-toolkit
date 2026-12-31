/** As `names-in-programs.system.test.ts`, for a second declaration of the name between a use and the one that answers for it: TypeScript may rewrite the use by the wrong one, or not at all. */

import { describe, expect, it } from 'vitest';

import { gridPrograms, type GridProgram } from '../helpers/name-grid.js';
import { pairsLeftOut } from '../helpers/name-pairs.js';
import { WAY_NAMES } from '../helpers/name-programs.js';
import { judged, seenAsModule } from '../helpers/names-run.js';

const VARIED = {
  outer: ({ outer }: GridProgram) => outer, place: ({ place }: GridProgram) => place, second: ({ second }: GridProgram) => second, way: ({ way }: GridProgram) => way,
  compiled: ({ target, isChecked }: GridProgram) => `${target} ${isChecked ? 'checked' : 'alone'}`,
};

describe('a name called hidden or imported never reaches the global past a second declaration', () => {
  it.each([['ts', 1900, 40], ['js', 2030, 40]] as const)('in a module written in %s', (kind, least, most) => {
    const programs = gridPrograms(kind);
    expect(pairsLeftOut(programs, VARIED)).toStrictEqual([]);
    expect([VARIED.way, VARIED.compiled].map((valueOf) => new Set(programs.map(valueOf)).size)).toStrictEqual([WAY_NAMES.length, 6]);
    const { wrong, hidden, unrun, tooSoonToRun } = judged(programs, seenAsModule);
    expect(wrong).toStrictEqual([]);
    expect(unrun).toStrictEqual([]);
    expect(hidden).toBeGreaterThan(least);
    expect(tooSoonToRun).toBeLessThan(most);
  });
});
