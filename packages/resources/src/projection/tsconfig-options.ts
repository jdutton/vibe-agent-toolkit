/**
 * The compiler options of a parsed config, path options root-relative and back.
 *
 * The tsconfig parse (worker) relativizes every path option so its answer is plain data a structured
 * clone carries and no spelling depends on where the root lives; the resolve step (main thread)
 * absolutizes the same options, by the same list, to hand them to TypeScript's resolver. One module
 * owns the list and both directions, so the two cannot drift.
 *
 * It imports no TypeScript value: every function takes the facade as a parameter, and the
 * imports below are type-only. It is therefore not a loader of the vendored TypeScript (the boundary
 * test holds that) and may be imported from either thread. It decides nothing about a path itself: the
 * caller's functions (TypeScript's own, through `synthetic-root.ts`) do.
 */

import type { TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';

import type { TsconfigOptions } from './tsconfig-parse.js';

/** Path options TypeScript resolves but declares in no `optionDeclarations` entry. */
const UNDECLARED_PATH_OPTIONS = ['configFilePath', 'pathsBasePath'] as const;

/** Options with every path option absolute and `configFile` reduced to its absolute `fileName`. */
type AbsoluteTsconfigOptions = Omit<ts.CompilerOptions, 'configFile'> & { readonly configFile?: { readonly fileName: string } };

/**
 * @param typescript - The facade (for its option declarations)
 * @returns The names of the options TypeScript resolves as paths: every declared `isFilePath`
 *   option (a string, or a list's element), and the two it resolves undeclared
 */
export function pathOptionNames(typescript: TsFacade): readonly string[] {
  const names = typescript.internals.optionDeclarations
    .filter((declaration) => declaration.isFilePath === true || declaration.element?.isFilePath === true)
    .map((declaration) => declaration.name);
  return [...names, ...UNDECLARED_PATH_OPTIONS];
}

/** Whether a value is a parsed config's source file, or its reduced form: an object with a string `fileName`. */
function isConfigFile(value: unknown): value is { readonly fileName: string } {
  return typeof value === 'object' && value !== null && typeof (value as { fileName?: unknown }).fileName === 'string';
}

/** @returns The options with each path option (a string, or a list's strings) mapped, and `configFile` reduced to its mapped `fileName` */
function mapPaths(typescript: TsFacade, options: object, map: (path: string) => string): Record<string, unknown> {
  const { configFile, ...rest } = options as { configFile?: unknown };
  const out: Record<string, unknown> = { ...rest };
  for (const name of pathOptionNames(typescript)) {
    const value = out[name];
    if (typeof value === 'string') out[name] = map(value);
    else if (Array.isArray(value)) out[name] = value.map((item: unknown) => (typeof item === 'string' ? map(item) : item));
  }
  if (isConfigFile(configFile)) out['configFile'] = { fileName: map(configFile.fileName) };
  return out;
}

/**
 * The options with every path option root-relative and `configFile` reduced to its root-relative
 * `fileName`.
 *
 * @param typescript - The facade (for its option declarations)
 * @param options - The parsed config's options, paths synthetic
 * @param toRelative - Maps a synthetic path to its root-relative form (the handle's recorded `realpath`, then `SyntheticPaths.relative`, so a link maps to its member)
 * @returns Plain data a structured clone carries
 */
export function rootRelativeOptions(typescript: TsFacade, options: ts.CompilerOptions, toRelative: (synthetic: string) => string): TsconfigOptions {
  return mapPaths(typescript, options, toRelative) as TsconfigOptions;
}

/**
 * The inverse of {@link rootRelativeOptions}: every path option, `configFilePath` and `pathsBasePath`
 * included, and `configFile.fileName`, back to a synthetic absolute path.
 *
 * @param typescript - The facade (for its option declarations)
 * @param options - Root-relative options
 * @param toAbsolute - Maps a root-relative path to its synthetic spelling (`SyntheticPaths.resolve` under the synthetic root: a rooted value stays, a `..` climb is normalized)
 * @returns The options with absolute paths
 */
export function absoluteOptions(typescript: TsFacade, options: TsconfigOptions, toAbsolute: (relative: string) => string): AbsoluteTsconfigOptions {
  return mapPaths(typescript, options, toAbsolute) as AbsoluteTsconfigOptions;
}
