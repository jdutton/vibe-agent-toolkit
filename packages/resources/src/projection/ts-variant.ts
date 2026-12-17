/**
 * The `ts` instance's variant of a path, by its name alone. Pure and import-free but for a type, so
 * the resolve step and the router share it without either's closure: `router.ts` pulls in schema,
 * glob and mime modules the stored resolve subject must not.
 */

import type { TsVariant } from '../schemas/projection-ts.js';

/** The declaration suffixes TypeScript names (`supportedDeclarationExtensions`), matched case-sensitively. */
const DECLARATION_SUFFIXES: readonly string[] = ['.d.ts', '.d.mts', '.d.cts'];

/**
 * Whether TypeScript reads `path` as a declaration file: VAT's own spelling of the rule
 * `isDeclarationFileName` implements (`getDeclarationFileExtension`), so routing loads no
 * TypeScript. Case-sensitive: the name ends in `.d.ts`, `.d.mts` or `.d.cts`, or it ends in `.ts`
 * and its base name (after the last `/`, never a directory) contains `.d.`, so `a.d.json.ts` and
 * `foo.d.helper.ts` are declarations and `x.d.dir/y.ts` is not. Agreement with the vendored module
 * is pinned by `test/integration/vendored-typescript-pin.integration.test.ts`. Pure.
 *
 * @param path - The path, forward slashes
 * @returns Whether the path names a declaration file
 */
export function isDeclarationName(path: string): boolean {
  if (DECLARATION_SUFFIXES.some((suffix) => path.endsWith(suffix))) return true;
  return path.endsWith('.ts') && path.slice(path.lastIndexOf('/') + 1).includes('.d.');
}

/** Each routed extension's variant before the declaration rule: matched case-sensitively, as tsc's extension tests are. */
const TS_VARIANT_BY_EXTENSION: ReadonlyArray<readonly [extension: string, variant: Exclude<TsVariant, 'dts'>]> = [
  ['.ts', 'ts'], ['.mts', 'ts'], ['.cts', 'ts'],
  ['.tsx', 'tsx'],
  ['.js', 'js'], ['.jsx', 'js'], ['.mjs', 'js'], ['.cjs', 'js'],
];

/**
 * The variant the `ts` instance reads one path as by its name alone, or undefined for a name it
 * never reads: `.ts`, `.mts`, `.cts` are `ts` unless {@link isDeclarationName} makes them `dts`;
 * `.tsx` is `tsx` (`a.d.tsx` included: tsc reads it as an ordinary module); `.js`, `.jsx`, `.mjs`,
 * `.cjs` are `js`. Case-sensitive (`a.TS` is no variant). Pure.
 *
 * @param path - The path, forward slashes
 * @returns The variant, or undefined
 */
export function tsVariantOf(path: string): TsVariant | undefined {
  const byExtension = TS_VARIANT_BY_EXTENSION.find(([extension]) => path.endsWith(extension))?.[1];
  return byExtension === 'ts' && isDeclarationName(path) ? 'dts' : byExtension;
}

