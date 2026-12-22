/**
 * The paths `eslint.config.js` and `vitest.config.ts` name, held to the tree. A lint block whose
 * file was renamed lints nothing and fails nowhere, so the fixed leading path of every pattern must
 * exist.
 *
 * Only that leading path: a glob may rightly match nothing (an extension a package does not have
 * yet). ESLint `ignores` are not read, because most name build output that is absent until built.
 */

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';

/** One path or glob a config names, and where it names it. */
export interface ConfigPath {
  readonly from: string;
  readonly pattern: string;
}

/** What is read of an ESLint flat-config block. A nested `files` array is an AND of patterns. */
export interface EslintBlock {
  readonly files?: readonly unknown[];
  readonly rules?: Readonly<Record<string, unknown>>;
}

/** What is read of a vitest config. */
export interface VitestConfig {
  readonly test?: VitestPaths & { readonly setupFiles?: string | readonly string[]; readonly coverage?: VitestPaths };
}

interface VitestPaths {
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

const GLOB = /[*?[\]{}()]/;

/** Every string in `value`, however deep in arrays and objects. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap((each) => stringsIn(each)) : [];
}

/** The path before the first segment that is a glob, or undefined when the first one is. */
export function fixedPath(pattern: string): string | undefined {
  const segments = toForwardSlash(pattern.replace(/^!/, '')).split('/');
  const glob = segments.findIndex((segment) => GLOB.test(segment));
  const fixed = safePath.join(...(glob === -1 ? segments : segments.slice(0, glob))).replace(/\/$/, '');
  return fixed === '.' ? undefined : fixed;
}

/** Every `files` pattern, and every rule option that is a path under `packages/`. */
export function eslintConfigPaths(blocks: readonly EslintBlock[]): ConfigPath[] {
  return blocks.flatMap(({ files, rules }) => [
    ...stringsIn(files).map((pattern) => ({ from: 'eslint.config.js files', pattern })),
    ...Object.entries(rules ?? {}).flatMap(([rule, setting]) =>
      stringsIn(setting).filter((text) => text.startsWith('packages/')).map((pattern) => ({ from: `eslint.config.js options of ${rule}`, pattern }))),
  ]);
}

/** Every setup file, test pattern and coverage pattern. */
export function vitestConfigPaths({ test }: VitestConfig): ConfigPath[] {
  const named = { setupFiles: test?.setupFiles, include: test?.include, exclude: test?.exclude, 'coverage.include': test?.coverage?.include, 'coverage.exclude': test?.coverage?.exclude };
  return Object.entries(named).flatMap(([key, value]) => stringsIn(value).map((pattern) => ({ from: `vitest.config.ts ${key}`, pattern })));
}

/**
 * Each pattern whose fixed path is gone, once per place that names it.
 *
 * @param exists - Whether a repo-relative path exists
 */
export function configPathFindings(paths: readonly ConfigPath[], exists: (path: string) => boolean): string[] {
  const named = paths.flatMap(({ from, pattern }) => {
    const fixed = fixedPath(pattern);
    return fixed === undefined ? [] : [{ from, pattern, fixed }];
  });
  if (named.length === 0) return ['config-paths: no pattern names a fixed path, so nothing was checked; pass the loaded configs'];
  const gone = named.filter(({ fixed }) => !exists(fixed));
  return [...new Set(gone.map(({ from, pattern, fixed }) => `${from}: '${pattern}' names ${fixed}, which does not exist; name the file it became, or delete the entry`))];
}
