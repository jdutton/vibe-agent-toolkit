/**
 * A name is never called `hidden` where a running program reaches the global: every form of declaration in every place a
 * use can stand to it, as a module and as a script, each compiled in every way that matters and run beside a planted
 * global. The classes, whose parts TypeScript moves, are in `names-in-classes.system.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import { pairsLeftOut } from '../helpers/name-pairs.js';
import { aliasPrograms, decoratedPrograms, exportPrograms, FORMS, keyPrograms, type NameProgram, placedPrograms, WAY_NAMES, WAYS, WAYS_AND_KIND } from '../helpers/name-programs.js';
import { judged, seenAsModule, seenIn, statusesOf } from '../helpers/names-run.js';

describe('a name called hidden never reaches the global', () => {
  it('whatever declares it, wherever it is used', () => {
    const programs = placedPrograms();
    const sets = Map.groupBy(programs, ({ form }) => (Object.hasOwn(FORMS, form) ? 'forms' : form.replace(/^.* /, '')));
    const varied = { form: ({ form }: NameProgram) => form, place: ({ place }: NameProgram) => place, ...WAYS_AND_KIND };
    expect([...sets].map(([name, those]) => [name, pairsLeftOut(those, varied), new Set(those.map(varied.way)).size])).toStrictEqual(['forms', 'pattern', 'other'].map((name) => [name, [], WAY_NAMES.length]));
    const { wrong, hidden, unrun, tooSoonToRun } = judged(programs, seenIn);
    expect(wrong).toStrictEqual([]);
    // Strict mode, and so a module, refuses a function there.
    expect(unrun.filter((use) => !/(?:if \(0\)|x:) function/.test(use))).toStrictEqual([]);
    expect(hidden).toBeGreaterThan(1120);
    expect(tooSoonToRun).toBeLessThan(170);
  });

  it.each([
    ['in an export list', exportPrograms, 30], ['as a type in a decorated class', decoratedPrograms, 42],
  ] as const)('%s', (_where, programs, least) => {
    const { wrong, hidden, unrun } = judged(programs(), seenIn);
    expect(wrong).toStrictEqual([]);
    expect(unrun).toStrictEqual([]);
    expect(hidden).toBeGreaterThan(least);
  });

  it('in `import a = N`, where none is, since many a program does reach it', () => {
    const programs = aliasPrograms();
    expect(programs.filter((program) => statusesOf(program).includes('hidden'))).toStrictEqual([]);
    expect(programs.filter((program) => seenIn(program).reached.includes(true)).length).toBeGreaterThan(50);
  });

  it('in the key of a `declare` or `abstract` member, where no import is called imported, since many a program reaches the global', () => {
    const programs = keyPrograms().map((text) => ({ text, kind: 'ts' as const, target: 'ES2022' as const, isChecked: true }));
    expect(programs.filter((program) => statusesOf(program).some((status) => status !== 'possiblyGlobal')).map(({ text }) => text)).toStrictEqual([]);
    expect(programs.filter((program) => seenAsModule(program).reached.includes(true)).length).toBeGreaterThan(200);
  });

  it.each(Object.entries(WAYS))('and a program where nothing declares it does, written by `%s`', (_way, use) => {
    expect(seenIn({ text: `export {}; at(0); ${use};`, isModule: true }).reached).toStrictEqual([true]);
  });
});
