/** The lookup of names calls functions of TypeScript's that no published type covers. Each is broken here in turn, for a case by hand to fail. */

import { describe, expect, it } from 'vitest';

import { closeTypeScript } from '../src/modules/closed-typescript.js';
import { NAME_INTERNALS, type NameInternals } from '../src/modules/inside-names.js';
import { attempt } from '../src/modules/thrown.js';
import type ts from '../src/vendor/typescript.cjs';

import { faultsOf, NAME_CASES } from './helpers/name-cases.js';
import { typescript, type TypeScriptOfNames } from './helpers/names-in.js';

/** What the binder leaves, on a node or on its symbol. */
type BoundField = 'symbol' | 'locals' | 'exportSymbol';
type Broken = Partial<{ [Name in keyof TypeScriptOfNames]: unknown }>;

/** A binder that leaves no `field`. */
function bindingWithout(field: BoundField): Broken {
  return {
    bindSourceFile: (...given: Parameters<TypeScriptOfNames['bindSourceFile']>) => {
      typescript.bindSourceFile(...given);
      const strip = (node: ts.Node): void => {
        const bound = node as { symbol?: { exportSymbol?: unknown } | undefined; locals?: ReadonlyMap<unknown, { exportSymbol?: unknown }> | undefined };
        if (field === 'exportSymbol') for (const symbol of bound.locals?.values() ?? []) delete symbol.exportSymbol;
        else bound[field] = undefined;
        typescript.forEachChild(node, strip);
      };
      strip(given[0]);
    },
  };
}

/** Each beside a case that must fail without it. One the lookup calls and this lacks does not compile. */
const BROKEN: Readonly<Record<keyof NameInternals | BoundField | 'NodeFlags.Ambient' | 'NodeFlags.JavaScriptFile', readonly [broken: Broken, caughtBy: string]>> = {
  bindSourceFile: [{ bindSourceFile: () => undefined }, 'an inner name hides an outer one'],
  createNameResolver: [{ createNameResolver: () => () => undefined }, 'an inner name hides an outer one'],
  getMeaningFromDeclaration: [{ getMeaningFromDeclaration: () => 7 }, 'one name as a type and as a value'],
  isGlobalScopeAugmentation: [{ isGlobalScopeAugmentation: () => false }, 'a global declared here, one that is not, and arguments'],
  isIntrinsicJsxName: [{ isIntrinsicJsxName: () => false }, 'JSX: a component, not an element or an attribute'],
  isValidTypeOnlyAliasUseSite: [{ isValidTypeOnlyAliasUseSite: () => true }, 'a type-only import does not answer a use that runs'],
  symbol: [bindingWithout('symbol'), 'overloads and merged declarations are all given'],
  locals: [bindingWithout('locals'), 'an inner name hides an outer one'],
  exportSymbol: [bindingWithout('exportSymbol'), 'namespaces that merge: every declaration, from either block'],
  'NodeFlags.Ambient': [{ NodeFlags: { ...typescript.NodeFlags, Ambient: 0 } }, 'export {}; declare const fetch: any; fetch; (possiblyGlobal)'],
  'NodeFlags.JavaScriptFile': [{ NodeFlags: { ...typescript.NodeFlags, JavaScriptFile: 0 } }, 'plain JavaScript, two blocks, each with a `require`'],
};

const failsBy = (title: string, by: TypeScriptOfNames): boolean => {
  const found = attempt(() => faultsOf(NAME_CASES.get(title) ?? { text: '' }, by));
  return !found.ok || found.value.length > 0;
};

describe('an internal of TypeScript that no longer does what the lookup needs', () => {
  it.each(Object.entries(BROKEN))('is caught: %s', (_name, [broken, caughtBy]) => {
    expect(failsBy(caughtBy, typescript)).toBe(false);
    expect(failsBy(caughtBy, { ...typescript, ...broken } as TypeScriptOfNames)).toBe(true);
  });

  it('is refused by its name as TypeScript loads if it is not there at all', () => {
    const withoutAmbient = { ...typescript, NodeFlags: { ...typescript.NodeFlags, Ambient: undefined } };
    const lacking = [...NAME_INTERNALS, 'objectAllocator', 'getSyntacticModifierFlags'].map((name) => [name, { ...typescript, [name]: undefined }] as const);
    for (const [name, given] of [...lacking, ['NodeFlags.Ambient', withoutAmbient] as const]) {
      const opened = attempt(() => closeTypeScript(() => given as unknown as TypeScriptOfNames));
      expect(opened).toMatchObject({ ok: false, thrown: { name: 'ParserUnavailableError', message: expect.stringContaining(`has no ${name}, which the closed TypeScript calls`) as unknown } });
    }
  });
});
