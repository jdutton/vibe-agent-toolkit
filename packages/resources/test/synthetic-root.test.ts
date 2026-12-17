/**
 * The synthetic root's helpers (`projection/synthetic-root.ts`) and the edge's root scan, over the
 * vendored TypeScript's own path functions. The whole shape list against two oracles is
 * `integration/synthetic-paths-sweep.integration.test.ts`; this file pins each helper's contract.
 *
 * Planted reds, each seen failing before the build passed it:
 * - `isBelow` answers a directory below itself. Observable: `isBelow('a', 'a')` is true where this file
 *   asserts false. A correct build is strict.
 * - `rootPlaceIn` matches `root` anywhere in a string. Observable: `src/app/page.tsx` under root `/app`
 *   is a hit where this file asserts none. A correct build matches a path prefix at a boundary.
 * - `rootPlaceIn` reads a verbatim specifier field for rooted values. Observable: `/abs/x` in
 *   `tsconfig_references.spec` is a hit where this file asserts none. A correct build reads only the
 *   root-relative path fields for a rooted value.
 * - `synthetic` accepts a climb. Observable: `synthetic('../x')` returns `/x` where this file asserts a
 *   throw. A correct build refuses a value that is not root-relative and inside.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import {
  foldedBy,
  recordedFoldsCase,
  ROOT_RELATIVE_PATH_FIELDS,
  rootEdgeOf,
  SYNTHETIC_ROOT,
  syntheticPathsOf,
  type RootEdge,
  type SyntheticPaths,
  type TsPathFunctions,
} from '../src/projection/synthetic-root.js';
import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

let functions: TsPathFunctions;

beforeAll(async () => {
  functions = (await loadVendoredTypeScript()) as unknown as TsPathFunctions;
});

/** @returns The helpers under a case rule */
function helpers(foldsCase = false): SyntheticPaths {
  return syntheticPathsOf(functions, foldsCase);
}

/** @returns A hit description for one value in `field`, or undefined */
function scan(edge: RootEdge, field: string, value: unknown): string | undefined {
  return edge.rootPlaceIn([{ field, value }]);
}

describe('SyntheticPaths', () => {
  it('names the root once, driveless and lower case', () => {
    expect(SYNTHETIC_ROOT).toBe('/vat/vat-root');
    expect(helpers().isRooted(SYNTHETIC_ROOT)).toBe(true);
  });

  it.each([
    ['/x', true], ['C:/x', true], [String.raw`C:\x`, true], ['c:/x', true], ['D:', true], ['//server/share/x', true], [String.raw`\\server\share\x`, true],
    ['file:///C:/x.ts', true], ['file:///home/x.ts', true],
    ['x', false], ['./x', false], ['../x', false], ['${configDir}/x', false], ['', false],
  ])('isRooted(%s) is %s, on every platform', (path, rooted) => {
    expect(helpers().isRooted(path)).toBe(rooted);
  });

  it('resolves an entry against a base under the root, a rooted entry kept and normalized', () => {
    const paths = helpers();
    expect(paths.resolve(`${SYNTHETIC_ROOT}/a`, 'x.ts')).toBe(`${SYNTHETIC_ROOT}/a/x.ts`);
    expect(paths.resolve(`${SYNTHETIC_ROOT}/a`, '../../../x.ts')).toBe('/x.ts');
    expect(paths.resolve(`${SYNTHETIC_ROOT}/a`, 'C:/Repo/src/a.ts')).toBe('C:/Repo/src/a.ts');
    expect(paths.resolve(`${SYNTHETIC_ROOT}/a`, String.raw`C:\Repo\src\a.ts`)).toBe('C:/Repo/src/a.ts');
    expect(paths.resolve(`${SYNTHETIC_ROOT}/a`, '/vat/vat-root/../shared/x.ts')).toBe('/vat/shared/x.ts');
  });

  it('refuses a base outside the root, so the working directory is never read', () => {
    expect(() => helpers().resolve('/elsewhere', 'x.ts')).toThrow(/not under \/vat\/vat-root/u);
    expect(() => helpers().resolve('src', 'x.ts')).toThrow(/not under \/vat\/vat-root/u);
  });

  it('answers inside as the root-relative spelling, the root as the empty string, and anything else undefined', () => {
    const paths = helpers();
    expect(paths.inside(SYNTHETIC_ROOT)).toBe('');
    expect(paths.inside(`${SYNTHETIC_ROOT}/a/../b/x.ts`)).toBe('b/x.ts');
    for (const outside of ['/', '/node_modules', '/vat/vat-rootx/a', '/vat/vat-root/../x', 'C:/x', 'D:', '//server/share/x']) expect(paths.inside(outside)).toBeUndefined();
    // Each ancestor of the root is outside it, so no recorded question is ever asked of the tree for one.
    expect(paths.inside('/')).toBeUndefined();
  });

  it('spells a path outside the root as today does: `..` climbs under /vat, another root unchanged', () => {
    const paths = helpers();
    expect(paths.relative('/')).toBe('../..');
    expect(paths.relative('/vat')).toBe('..');
    expect(paths.relative('/node_modules')).toBe('../../node_modules');
    expect(paths.relative('/package.json')).toBe('../../package.json');
    expect(paths.relative('/vat/vat-root/../shared/x')).toBe('../shared/x');
    expect(paths.relative(`${SYNTHETIC_ROOT}/a/b.ts`)).toBe('a/b.ts');
    expect(paths.relative(SYNTHETIC_ROOT)).toBe('');
    for (const other of ['C:/out', 'D:/x.ts', '//server/share/x', 'file:///C:/x.ts']) expect(paths.relative(other)).toBe(other);
    expect(paths.relative(String.raw`C:\out`)).toBe('C:/out');
  });

  it('asserts a rooted argument where TypeScript does', () => {
    expect(() => helpers().relative('x/y')).toThrow(/not a rooted path/u);
    expect(() => helpers().relativeToBase('x', '/y')).toThrow(/not a rooted path/u);
    expect(() => helpers().relativeToBase('/y', 'x')).toThrow(/not a rooted path/u);
  });

  it('relativizes a substituted paths target against its base path', () => {
    const paths = helpers();
    expect(paths.relativeToBase(`${SYNTHETIC_ROOT}/a`, `${SYNTHETIC_ROOT}/shared/*`)).toBe('../shared/*');
    // `${configDir}/../shared/*` at a root-level config substitutes to `/vat/shared/*`.
    expect(paths.relativeToBase(SYNTHETIC_ROOT, '/vat/shared/*')).toBe('../shared/*');
  });

  it('reads substitution from the raw text, never from the value', () => {
    const paths = helpers();
    expect(paths.isSubstituted('${configDir}/src/*')).toBe(true);
    expect(paths.isSubstituted('${configDir}/../shared/*')).toBe(true);
    expect(paths.isSubstituted('/shared/*')).toBe(false);
    expect(paths.isSubstituted('./src/*')).toBe(false);
  });

  it('replaces only a leading ${configDir}, as TypeScript does', () => {
    const paths = helpers();
    expect(paths.withConfigDirAsHere('${configDir}/src/*')).toBe('.//src/*');
    expect(paths.withConfigDirAsHere('${configDir}')).toBe('./');
    expect(paths.withConfigDirAsHere('foo/${configDir}/x')).toBe('foo/${configDir}/x');
    expect(paths.withConfigDirAsHere('./src/*')).toBe('./src/*');
  });

  it('builds a synthetic path only from a root-relative inside path', () => {
    const paths = helpers();
    expect(paths.synthetic('')).toBe(SYNTHETIC_ROOT);
    expect(paths.synthetic('a/b.ts')).toBe(`${SYNTHETIC_ROOT}/a/b.ts`);
    for (const bad of ['..', '../x', '/x', 'C:/x']) expect(() => paths.synthetic(bad)).toThrow(/not root-relative/u);
  });

  it('joins a root-relative directory to a relative path, the root being the empty string', () => {
    const paths = helpers();
    expect(paths.joinRelative('', 'x.ts')).toBe('x.ts');
    expect(paths.joinRelative('a', 'x.ts')).toBe('a/x.ts');
    expect(paths.joinRelative('a/b', '../x.ts')).toBe('a/x.ts');
    expect(paths.joinRelative('a', '..')).toBe('');
    expect(paths.joinRelative('', '../x.ts')).toBe('../x.ts');
  });

  it('answers strictly below, under the case rule', () => {
    const paths = helpers();
    expect(paths.isBelow('a/b', 'a')).toBe(true);
    expect(paths.isBelow('a', 'a')).toBe(false);
    expect(paths.isBelow('ab', 'a')).toBe(false);
    expect(paths.isBelow('A/b', 'a')).toBe(false);
    expect(helpers(true).isBelow('A/b', 'a')).toBe(true);
    expect(helpers(true).isBelow('A', 'a')).toBe(false);
    expect(paths.isBelow('x', '')).toBe(true);
  });

  it('classifies leaving the root and the resolution probes as today did', () => {
    const paths = helpers();
    expect(['..', '../x', '/x', 'C:/x', '//server/share'].map((each) => paths.leavesRoot(each))).toEqual([true, true, true, true, true]);
    expect(['', 'x', '..x', 'a/../b'].map((each) => paths.leavesRoot(each))).toEqual([false, false, false, false]);
    expect(['..', '../..', '../node_modules', '../../package.json', '../node_modules/@types', '../../node_modules/@types'].map((each) => paths.isResolutionProbe(each))).toEqual([true, true, true, true, true, true]);
    expect(['../x', '../node_modules/x', '../x/package.json', '../node_modules/@types/node', '../@types'].map((each) => paths.isResolutionProbe(each))).toEqual([false, false, false, false, false]);
  });
});

describe('foldedBy', () => {
  // Red seen: `toLowerCase` folds U+0130 into two characters, which TypeScript's `toFileNameLowerCase` leaves alone.
  it('is TypeScript\'s own toFileNameLowerCase under a folding root, and the identity otherwise', () => {
    const vendored = (functions as unknown as { toFileNameLowerCase(text: string): string }).toFileNameLowerCase;
    const samples = ['src/Index.TS', 'A/B_c-d.e f', `${String.fromCodePoint(0x130)}stanbul/${String.fromCodePoint(0x131)}`, `Stra${String.fromCodePoint(0xdf)}e/STRA${String.fromCodePoint(0xdf)}E`, `${String.fromCodePoint(0x3a3)}${String.fromCodePoint(0x391)}${String.fromCodePoint(0x3a3)}/x`, '', 'ALREADY/lower'.toLowerCase()];
    for (const sample of samples) {
      expect(foldedBy(true)(sample)).toBe(vendored(sample));
      expect(foldedBy(false)(sample)).toBe(sample);
    }
    expect(foldedBy(true)(String.fromCodePoint(0x130))).toBe(String.fromCodePoint(0x130));
  });
});

describe('recordedFoldsCase', () => {
  it('answers the recorded rule of a root, and refuses a root with none rather than guess one', () => {
    const rules = new Map([['a', true], ['b', false]]);
    expect([recordedFoldsCase(rules, 'a'), recordedFoldsCase(rules, 'b')]).toEqual([true, false]);
    expect(() => recordedFoldsCase(rules, 'c')).toThrow(/No case rule was recorded for root 'c'/u);
  });
});

describe('RootEdge', () => {
  const edge = (root = '/home/dev/app', foldsCase = false): RootEdge => rootEdgeOf(functions, root, foldsCase);

  describe('rootPlaceIn', () => {
    it('hits any rooted value in a root-relative path field, in every rooted spelling', () => {
      const field = 'document.fileNames';
      expect(ROOT_RELATIVE_PATH_FIELDS.has(field)).toBe(true);
      for (const rooted of ['/abs/x.ts', 'C:/x', String.raw`C:\x`, 'c:/x', 'D:', '//server/share/x', String.raw`\\server\share\x`, 'file:///C:/x.ts']) {
        expect(scan(edge(), field, [rooted])).toContain(rooted);
      }
    });

    it('misses a relative value in a path field: leaving the root is the output check\'s job', () => {
      for (const relative of ['./x', 'x', '@s/p', '#x', '../x', '']) expect(scan(edge(), 'document.fileNames', [relative])).toBeUndefined();
    });

    it('misses a rooted value in a verbatim specifier field', () => {
      expect(scan(edge(), 'tsconfig_references.spec', '/abs/x')).toBeUndefined();
      expect(scan(edge(), 'tsconfig_paths.target', '/abs/*')).toBeUndefined();
    });

    it('hits the real root as a prefix in any string field: at the start, after a quote, a space and `=`', () => {
      const field = 'tsconfig_conditions.message';
      expect(scan(edge(), field, '/home/dev/app/src/x.ts')).toBeDefined();
      expect(scan(edge(), field, 'reaches "/home/dev/app/src/x.ts"')).toBeDefined();
      expect(scan(edge(), field, "it reaches '/home/dev/app'")).toBeDefined();
      expect(scan(edge(), field, 'outDir=/home/dev/app/out')).toBeDefined();
      expect(scan(edge(), field, 'its extends chain reaches /home/dev/app/base.json')).toBeDefined();
    });

    it('hits the real root in its backslash and long-path spellings, and in other case when folding', () => {
      const windows = edge('C:/Repo/app');
      expect(scan(windows, 'message', String.raw`C:\Repo\app\src\x.ts`)).toBeDefined();
      expect(scan(windows, 'message', String.raw`\\?\C:\Repo\app\src`)).toBeDefined();
      expect(scan(windows, 'message', 'c:/repo/APP/x')).toBeUndefined();
      expect(scan(edge('C:/Repo/app', true), 'message', 'c:/repo/APP/x')).toBeDefined();
    });

    it('hits the synthetic root as a prefix, so no synthetic path is ever written', () => {
      expect(scan(edge(), 'message', '/vat/vat-root/x')).toBeDefined();
      expect(scan(edge(), 'message', 'reaches /vat/vat-root')).toBeDefined();
    });

    it('misses a root name that is only a path segment or a longer name', () => {
      const app = edge('/app');
      expect(scan(app, 'message', 'src/app/page.tsx')).toBeUndefined();
      expect(scan(app, 'message', '/application/x')).toBeUndefined();
      expect(scan(app, 'message', 'x/app')).toBeUndefined();
      expect(scan(app, 'message', '/app/x')).toBeDefined();
      expect(scan(app, 'message', '/app')).toBeDefined();
    });

    it('reads every string under an array or an object, and names the field and value it hit', () => {
      const place = edge().rootPlaceIn([
        { field: 'document.fileNames', value: ['a.ts', 'b.ts'] },
        { field: 'document.options', value: { paths: ['x'], outDir: '/abs/out' } },
      ]);
      expect(place).toBe('document.options: /abs/out');
    });

    it('matches every rooted value when the root is `/`: it costs a recompute, never a wrong row', () => {
      expect(scan(edge('/'), 'message', '/etc/passwd')).toBeDefined();
      expect(scan(edge('/'), 'message', 'src/x.ts')).toBeUndefined();
      expect(scan(edge('/'), 'message', '')).toBeUndefined();
    });
  });
});

describe('TypeScript functions the helpers need', () => {
  it('are on the vendored namespace', () => {
    const loaded = functions as unknown as Record<string, unknown>;
    for (const name of ['getRootLength', 'getNormalizedAbsolutePath', 'getRelativePathFromDirectory', 'containsPath', 'combinePaths', 'normalizePath']) {
      expect(typeof loaded[name]).toBe('function');
    }
    // Typed against the real namespace too, so a rename fails to compile rather than at run time.
    const typed: Pick<typeof ts, 'version'> = functions as unknown as typeof ts;
    expect(typeof typed.version).toBe('string');
  });
});
