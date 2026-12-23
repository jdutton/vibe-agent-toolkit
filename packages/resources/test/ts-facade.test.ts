/**
 * The TypeScript facade's own contract: what it admits, what it refuses by name, that it cannot be
 * written to, and that it refuses a resolution call with no host before TypeScript can.
 * `ts-facade-conformance.integration.test.ts` holds the conformance of the admitted set itself.
 *
 * Reds (each seeded once, seen failing, reverted):
 * - the facade not refusing an unadmitted member: `facade.sys` returns TypeScript's `sys` instead of
 *   throwing a `TsFacadeError` whose `member` is `sys`. A correct facade never returns it.
 * - the host check removed from the resolution wrappers: `resolveModuleName(..., undefined)` throws
 *   TypeScript's own `TypeError` instead of a `TsFacadeError` naming the member and "host". A correct
 *   facade throws its error before TypeScript is called.
 * - the enum namespace handed through rather than copied: a write to `facade.ModuleKind` reaches the
 *   loaded module (`typescript.ModuleKind.ESNext` changes). A correct facade's copy is frozen.
 * - the lacking check removed: a module without `resolveModuleName` yields a facade, where a correct
 *   build throws `ParserUnavailableError` naming `resolveModuleName`.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { ParserUnavailableError } from '../src/parse-cache.js';
import type { TsPathFunctions } from '../src/projection/synthetic-root.js';
import { TsFacadeError, tsFacadeOver, type TsFacade } from '../src/ts-facade.js';
import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../src/vendored-typescript.js';

/** A resolution host over nothing: every file is absent. */
const EMPTY_HOST: ts.ModuleResolutionHost = { fileExists: () => false, readFile: () => undefined };

let typescript: VendoredTypeScript;
let facade: TsFacade;

beforeAll(async () => {
  typescript = await loadVendoredTypeScript();
  facade = tsFacadeOver(typescript);
});

/** The error a thrown call raised. */
function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('tsFacadeOver', () => {
  it('is frozen, and so are its internals', () => {
    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.isFrozen(facade.internals)).toBe(true);
  });

  it('carries the six path functions, so its internals satisfy the synthetic root', () => {
    const paths: TsPathFunctions = facade.internals;
    expect(paths.getRootLength('/vat-root/a')).toBe(1);
    expect(paths.combinePaths('/vat-root', 'a', '../b')).toBe('/vat-root/a/../b');
    expect(paths.normalizePath('/vat-root/a/../b')).toBe('/vat-root/b');
  });

  it.each(['sys', 'createProgram', 'createCompilerHost', 'createSolutionBuilderHost', 'getLineAndCharacterOfPosition'])(
    'refuses the unadmitted member %s by naming it',
    (name) => {
      const error = thrownBy(() => (facade as unknown as Record<string, unknown>)[name]);
      expect(error).toBeInstanceOf(TsFacadeError);
      expect((error as TsFacadeError).member).toBe(name);
      expect((error as TsFacadeError).message).toContain(name);
    },
  );

  it('refuses an unadmitted internal by naming it', () => {
    const error = thrownBy(() => (facade.internals as unknown as Record<string, unknown>)['getNewLineCharacter']);
    expect(error).toBeInstanceOf(TsFacadeError);
    expect((error as TsFacadeError).member).toBe('internals.getNewLineCharacter');
  });

  it('refuses a write, a definition and a delete on the facade and on its internals', () => {
    for (const target of [facade, facade.internals] as unknown as Record<string, unknown>[]) {
      const name = Object.keys(target)[0] as string;
      expect(thrownBy(() => { target[name] = 1; })).toBeInstanceOf(TsFacadeError);
      expect(thrownBy(() => Object.defineProperty(target, 'extra', { value: 1 }))).toBeInstanceOf(TsFacadeError);
      expect(thrownBy(() => Reflect.deleteProperty(target, name))).toBeInstanceOf(TsFacadeError);
      expect(Object.keys(target)).toContain(name);
    }
  });

  it('hands out a frozen copy of an enum namespace, so a write reaches neither the copy nor the module', () => {
    const kinds = facade.ModuleKind as unknown as Record<string, number>;
    const before = typescript.ModuleKind.ESNext;
    expect(kinds).not.toBe(typescript.ModuleKind);
    expect(Object.isFrozen(kinds)).toBe(true);
    expect(thrownBy(() => { kinds['ESNext'] = 999; })).toBeInstanceOf(TypeError);
    expect(typescript.ModuleKind.ESNext).toBe(before);
    expect(kinds['ESNext']).toBe(before);
  });

  it('is not a thenable, so a facade returned from an async function is not awaited into an error', async () => {
    expect(await Promise.resolve(facade)).toBe(facade);
  });

  it('refuses a resolution call with no host as the facade, before TypeScript is called', () => {
    const calls: [string, () => unknown][] = [
      ['resolveModuleName', () => facade.resolveModuleName('x', '/vat-root/a.ts', {}, undefined as never)],
      ['resolveTypeReferenceDirective', () => facade.resolveTypeReferenceDirective('x', '/vat-root/a.ts', {}, undefined as never)],
    ];
    for (const [member, call] of calls) {
      const error = thrownBy(call);
      expect(error).toBeInstanceOf(TsFacadeError);
      expect((error as TsFacadeError).member).toBe(member);
      expect((error as TsFacadeError).message).toContain('host');
    }
  });

  it('resolves through a host it is given', () => {
    const answer = facade.resolveModuleName('./missing', '/vat-root/a.ts', {}, EMPTY_HOST);
    expect(answer.resolvedModule).toBeUndefined();
  });

  it('throws the loader\'s lacking refusal, naming the member, for an admitted member the module lacks', () => {
    const lacking = { ...typescript } as Partial<VendoredTypeScript>;
    delete lacking.resolveModuleName;
    const error = thrownBy(() => tsFacadeOver(lacking as VendoredTypeScript));
    expect(error).toBeInstanceOf(ParserUnavailableError);
    expect(String((error as ParserUnavailableError).loaderError)).toContain('resolveModuleName');
  });

  it('throws the same refusal for a missing internal', () => {
    const lacking = { ...typescript } as unknown as Record<string, unknown>;
    delete lacking['getCommonSourceDirectoryOfConfig'];
    const error = thrownBy(() => tsFacadeOver(lacking as unknown as VendoredTypeScript));
    expect(error).toBeInstanceOf(ParserUnavailableError);
    expect(String((error as ParserUnavailableError).loaderError)).toContain('getCommonSourceDirectoryOfConfig');
  });
});
