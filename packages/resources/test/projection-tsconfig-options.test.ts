/**
 * The tsconfig options helper (`projection/tsconfig-options.ts`): path options root-relative and
 * back, over the vendored TypeScript's own `optionDeclarations`, read here at test time so a
 * TypeScript that adds a path option moves the test with it.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { SYNTHETIC_ROOT, syntheticPathsOf, type SyntheticPaths } from '../src/projection/synthetic-root.js';
import { absoluteOptions, pathOptionNames, rootRelativeOptions } from '../src/projection/tsconfig-options.js';
import { tsFacadeOver, type TsFacade } from '../src/ts-facade.js';
import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

type Declaration = { readonly name: string; readonly isFilePath?: boolean; readonly element?: { readonly isFilePath?: boolean } };

let typescript: TsFacade;
let paths: SyntheticPaths;
let declarations: readonly Declaration[];

beforeAll(async () => {
  const loaded = await loadVendoredTypeScript();
  typescript = tsFacadeOver(loaded);
  paths = syntheticPathsOf(typescript.internals, false);
  declarations = (loaded as unknown as { optionDeclarations: readonly Declaration[] }).optionDeclarations;
});

/** @returns Root-relative form of a synthetic absolute path: the caller's own rule, TypeScript's */
const relativeTo = (path: string): string => paths.relative(path);

/** @returns A root-relative path's synthetic absolute spelling */
const absoluteOf = (relative: string): string => paths.resolve(SYNTHETIC_ROOT, relative);

/** @returns An absolute options bag holding every declared file-path option (a string, or a list) */
function everyPathOption(): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const declaration of declarations) {
    if (declaration.isFilePath === true) options[declaration.name] = `${SYNTHETIC_ROOT}/under/${declaration.name}`;
    else if (declaration.element?.isFilePath === true) options[declaration.name] = [`${SYNTHETIC_ROOT}/a/${declaration.name}`, `${SYNTHETIC_ROOT}/b/${declaration.name}`];
  }
  return { ...options, configFilePath: `${SYNTHETIC_ROOT}/tsconfig.json`, pathsBasePath: `${SYNTHETIC_ROOT}/packages/x`, strict: true };
}

describe('pathOptionNames', () => {
  it('lists every declared file-path option and the two undeclared ones', () => {
    const names = pathOptionNames(typescript);
    const declared = declarations.filter((declaration) => declaration.isFilePath === true || declaration.element?.isFilePath === true).map((declaration) => declaration.name);
    expect(declared.length).toBeGreaterThan(5);
    for (const name of [...declared, 'configFilePath', 'pathsBasePath']) expect(names).toContain(name);
    expect(names).not.toContain('strict');
  });
});

describe('rootRelativeOptions and absoluteOptions', () => {
  it('round-trips every file-path option, lists included, and leaves the rest alone', () => {
    const absolute = everyPathOption();
    const relative = rootRelativeOptions(typescript, absolute as unknown as ts.CompilerOptions, relativeTo);
    expect(relative['outDir']).toBe('under/outDir');
    expect(relative['pathsBasePath']).toBe('packages/x');
    expect(relative['strict']).toBe(true);
    expect(absoluteOptions(typescript, relative, absoluteOf)).toEqual(absolute);
  });

  it('round-trips configFile as { fileName }, and drops everything else of the source file', () => {
    const absolute = { configFile: { fileName: `${SYNTHETIC_ROOT}/a/tsconfig.json`, text: 'x' }, strict: true };
    const relative = rootRelativeOptions(typescript, absolute as unknown as ts.CompilerOptions, relativeTo);
    expect(relative.configFile).toEqual({ fileName: 'a/tsconfig.json' });
    expect(absoluteOptions(typescript, relative, absoluteOf).configFile).toEqual({ fileName: `${SYNTHETIC_ROOT}/a/tsconfig.json` });
  });

  it('keeps the .. of an option outside the root through the round trip', () => {
    const outside = paths.resolve(SYNTHETIC_ROOT, '../elsewhere/out');
    const relative = rootRelativeOptions(typescript, { outDir: outside }, relativeTo);
    expect(relative['outDir']).toBe('../elsewhere/out');
    expect(absoluteOptions(typescript, relative, absoluteOf)['outDir']).toBe(outside);
  });

  it('absolutizes through the mapper it is given and nowhere else: a rooted value stays, the root itself is the synthetic root', () => {
    expect(absoluteOptions(typescript, { outDir: 'packages/a/dist', rootDir: '../up' }, absoluteOf)).toEqual({ outDir: `${SYNTHETIC_ROOT}/packages/a/dist`, rootDir: '/vat/up' });
    expect(absoluteOptions(typescript, { outDir: 'D:/other/out', rootDir: '/elsewhere/out' }, absoluteOf)).toEqual({ outDir: 'D:/other/out', rootDir: '/elsewhere/out' });
    expect(absoluteOptions(typescript, { rootDir: '' }, absoluteOf)['rootDir']).toBe(SYNTHETIC_ROOT);
    expect(absoluteOptions(typescript, { outDir: 'x' }, (path) => `<${path}>`)['outDir']).toBe('<x>');
  });

  it('leaves a non-path value of a path option alone', () => {
    expect(absoluteOptions(typescript, { typeRoots: [1 as unknown as string] }, absoluteOf)['typeRoots']).toEqual([1]);
  });
});
