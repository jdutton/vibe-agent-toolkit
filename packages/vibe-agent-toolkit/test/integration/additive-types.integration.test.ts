/**
 * Every addition a later version may bring leaves each module that compiles today compiling, unchanged.
 *
 * Integration tier: it runs the TypeScript compiler.
 */

import { describe, expect, it } from 'vitest';

import { exportedNames, importedNames, refusals, TODAY } from '../compile-modules.js';
import { ADDITIONS, ASYNC_MAP, changed, type Change, NEW_NODE } from '../later-types.js';
import { README_EXAMPLE, README_MAPS } from '../readme-maps.js';

const LATER = changed(TODAY, ADDITIONS.flatMap(({ changes }) => changes));

/** Files of `test/modules` that compile whatever is added. */
const MODULES = { 'bare-fetch.map.ts': null, 'guarded-calls.map.ts': null, 'paired-marks.map.ts': null, 'types.ts': null, 'written-values.map.ts': null };

/** The README's own: its maps, and the map and the reduce of its worked example. */
const README = Object.fromEntries([
  ...README_MAPS.map((code, at) => [`readme-${String(at)}.ts`, code] as const),
  ...Object.entries(README_EXAMPLE).filter(([path]) => path.endsWith('.ts')).map(([path, code]) => [path.replace('tools/', 'readme-'), code] as const),
]);

/** One module for each addition, that needs it. */
const USES = Object.fromEntries(ADDITIONS.map(({ use }, at) => [`use-${String(at)}.ts`, use]));

/** What the opaque return type of `defineMap` prevents: a module that calls another. */
const CALLER = {
  'caller.ts': `import type { MapInput } from 'vibe-agent-toolkit/authoring';
    import marks from './paired-marks.map.js';
    export const lines = (file: MapInput<{ readonly kinds: readonly ['raw'] }>): readonly number[] => marks.map(file).unpaired.map(({ line }) => line);`,
};
const CALLABLE: Change = ['authoring', 'module: MapModule<I, S, P>): Defined', 'module: MapModule<I, S, P>): Defined & MapModule<I, S, P>'];

describe('the types of vibe-agent-toolkit/authoring', () => {
  it('compile every module, and refuse what this version does not build', () => {
    expect(refusals(TODAY, { ...MODULES, ...README, 'now-only.ts': null })).toStrictEqual([]);
  });

  it('are each used by a module that must keep compiling', () => {
    const used = importedNames(Object.keys(MODULES));
    const exported = exportedNames();
    expect(exported).toContain('defineMap');
    expect(exported.filter((name) => !used.has(name))).toStrictEqual([]);
  });

  it('with every addition compile the same modules, and one that uses each', () => {
    expect(refusals(LATER, { ...MODULES, ...README, ...USES })).toStrictEqual([]);
  });

  it('have none of the additions yet', () => {
    const refused = new Set(refusals(TODAY, USES).map((refusal) => refusal.split(':')[0]));
    expect(ADDITIONS.filter((_, at) => !refused.has(`use-${String(at)}.ts`)).map(({ name }) => name)).toStrictEqual([]);
  });

  it('cannot gain a type of data node: a module that names every one stops compiling', () => {
    expect(refusals(changed(TODAY, [NEW_NODE]), MODULES)).toStrictEqual(['written-values.map.ts: Function lacks ending return statement and return type does not include \'undefined\'.']);
  });

  it('let no module call another, which an asynchronous map would break', () => {
    expect(refusals(TODAY, CALLER)[0]).toBe("caller.ts: Property 'map' does not exist on type 'Defined'.");

    const callable = changed(TODAY, [CALLABLE]);
    expect(refusals(callable, CALLER)).toStrictEqual([]);
    expect(refusals(changed(callable, [ASYNC_MAP]), CALLER)[0]).toMatch(/^caller\.ts: Property 'unpaired' does not exist on type .*Promise/);
  });
});
