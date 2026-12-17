/**
 * The conformance of the TypeScript facade, by observation (harness: `../helpers/ts-facade-conformance.ts`).
 * The real facade, built over a second, trapped instance of the vendored module, must pass; each
 * planted facade must be rejected for its own reason.
 *
 * Reds (each a planted facade; none is a name list, the harness rejects what it observes). Each names
 * the assertion that goes red and why a correct facade stays green on it:
 * - admits `sys`: `failures` holds `{ kind: 'trap', member: 'sys' }`, from reading through the object's
 *   first property. The real facade admits no `sys`, so its `failures` is `[]`.
 * - admits `getDefaultLibFilePath`, whose closure reads `sys.getExecutingFilePath()`: `{ kind: 'trap', member: 'getDefaultLibFilePath' }`.
 * - admits `createProgram`: `{ kind: 'trap', member: 'createProgram' }`, since it builds a compiler host over `sys`.
 * - admits `createSolutionBuilderHost`: `{ kind: 'trap', member: 'createSolutionBuilderHost' }`.
 * - admits `createCompilerHost`, which no corpus entry runs: `{ kind: 'not-exercised', member: 'createCompilerHost' }`.
 *   The real facade's every member has an entry, so none of its failures is of this kind.
 * - `resolveModuleName` taken raw, with no host check: `{ kind: 'no-host', member: 'resolveModuleName' }`, because
 *   TypeScript throws its own `TypeError` from the missing host where the facade's own error is required.
 *   The real facade throws `TsFacadeError` naming the member and "host" before calling TypeScript.
 * - admits `setTextRange`, which writes `pos` and `end` on the node it is given: `{ kind: 'mutated', member: 'setTextRange' }`,
 *   from the graph differing from the pristine snapshot. No real member writes a node.
 * Green:
 * - admits `getLineAndCharacterOfPosition`, which fills `lineMap` (`typescript.cjs:11710`): `failures` stays `[]`, because
 *   its output is equal on a fresh and a shared tree and `lineMap` is a named cache the snapshot leaves out.
 *   It is a plant and not admitted: neither step calls it.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { tsFacadeOver, type TsFacade } from '../../src/ts-facade.js';
import type ts from '../../src/vendor/typescript.cjs';
import {
  conformanceFailures, loadTrappedTypeScript, plantedFacade, SystemTrap, type Failure,
} from '../helpers/ts-facade-conformance.js';

let instance: typeof ts;
let facade: TsFacade;

beforeAll(() => {
  instance = loadTrappedTypeScript();
  facade = tsFacadeOver(instance);
});

/** The members and kinds of a plant's failures, in a stable order. */
function kinds(failures: readonly Failure[]): string[] {
  return failures.map(({ kind, member }) => `${kind} ${member}`).toSorted((left, right) => left.localeCompare(right));
}

/** @returns A member of the trapped instance, for a plant to admit */
function memberOfInstance(name: string): unknown {
  return (instance as unknown as Record<string, unknown>)[name];
}

describe('the trapped instance', () => {
  it('throws on sys and on fs once loaded', () => {
    expect(() => instance.sys.readFile('/x')).toThrow(SystemTrap);
    expect(() => instance.sys.useCaseSensitiveFileNames).toThrow(SystemTrap);
  });
});

describe('conformanceFailures', () => {
  it('passes the real facade: every admitted member runs, traps live, and mutates nothing', () => {
    expect(conformanceFailures(facade, instance)).toEqual([]);
  });

  it.each([
    ['sys', 'trap'],
    ['getDefaultLibFilePath', 'trap'],
    ['createProgram', 'trap'],
    ['createSolutionBuilderHost', 'trap'],
    ['createCompilerHost', 'not-exercised'],
    ['setTextRange', 'mutated'],
  ] as const)('rejects a facade admitting %s as %s', (member, kind) => {
    const planted = plantedFacade(facade, { [member]: memberOfInstance(member) });
    expect(kinds(conformanceFailures(planted, instance))).toEqual([`${kind} ${member}`]);
  });

  it('rejects an unguarded resolveModuleName: TypeScript\'s own TypeError is not the facade\'s error', () => {
    const planted = plantedFacade(facade, { resolveModuleName: memberOfInstance('resolveModuleName') });
    expect(kinds(conformanceFailures(planted, instance))).toEqual(['no-host resolveModuleName']);
  });

  it('rejects an unguarded resolveTypeReferenceDirective the same way', () => {
    const planted = plantedFacade(facade, { resolveTypeReferenceDirective: memberOfInstance('resolveTypeReferenceDirective') });
    expect(kinds(conformanceFailures(planted, instance))).toEqual(['no-host resolveTypeReferenceDirective']);
  });

  it('passes a facade admitting getLineAndCharacterOfPosition: it fills a named cache and answers alike on fresh and shared trees', () => {
    const planted = plantedFacade(facade, { getLineAndCharacterOfPosition: memberOfInstance('getLineAndCharacterOfPosition') });
    expect(conformanceFailures(planted, instance)).toEqual([]);
  });

  it('rejects an admitted member the corpus never runs, naming it', () => {
    const planted = plantedFacade(facade, { 'internals.getNewLineCharacter': memberOfInstance('getNewLineCharacter') });
    expect(conformanceFailures(planted, instance)).toEqual([
      { kind: 'not-exercised', member: 'internals.getNewLineCharacter', detail: expect.stringContaining('no entry') as string },
    ]);
  });
});
