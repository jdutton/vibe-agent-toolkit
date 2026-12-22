/**
 * io/resolve's primitives: Node's module resolver and dynamic import, each counted and classified.
 * Resolution is always a packageResolution purpose call (never unintended); a dynamic import is an
 * ordinary call classified by the module's path. Both count whether they succeed or throw.
 */

import { writeFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal } from '../src/io/fs/path-io.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { ASSET_REFERENCE_UNRESOLVED_CODE, resolveAssetReference } from '../src/io/resolve/asset-reference.js';
import { dynamicImportPath } from '../src/io/resolve/module-path.js';
import { importModule, resolvePackage } from '../src/io/resolve/primitives.js';
import { safePath } from '../src/path-core.js';
import { createTempDir, removeTempDir } from '../src/testing.js';
import { observeWorkCounts, readIoIntent, readWorkCounters, resetWorkCounterState } from '../src/work-counters.js';

/** The repository root: this file is packages/utils/test/. */
const REPO_ROOT = safePath.resolve(fileURLToPath(import.meta.url), '../../../..');

/** A root that holds none of the repository's paths. */
const SIBLING_ROOT = safePath.resolve(REPO_ROOT, '..', 'vat-io-resolve-no-such-root');

/** The io counters these tests read. */
function io(): Readonly<Record<'resolve' | 'access' | 'dynamic' | 'root' | 'host' | 'package' | 'vatInstall' | 'unclassified' | 'unintended' | 'purposeMismatch', number>> {
  const counters = readWorkCounters();
  return {
    resolve: counters['io.resolve.calls'],
    access: counters['io.fs.access'],
    dynamic: counters['io.import.dynamic'],
    root: counters['io.place.root'],
    host: counters['io.place.host'],
    package: counters['io.place.package'],
    vatInstall: counters['io.place.vatInstall'],
    unclassified: counters['io.place.unclassified'],
    unintended: counters['io.place.unintended'],
    purposeMismatch: counters['io.place.purposeMismatch'],
  };
}

/**
 * The package the asset-reference cases resolve into, installed under the temp tree's node_modules.
 * Scoped, so a resolution that fails is reported rather than retried as a relative path.
 */
const ASSET_PACKAGE = '@vat-io-resolve/assets';

describe('io/resolve primitives', () => {
  let dir: string;

  beforeAll(() => {
    dir = createTempDir('vat-io-resolve-');
    writeFileSync(safePath.join(dir, 'answer.mjs'), 'export const answer = 42;\n');
    // A package whose exports map names one file it ships and one its build never wrote.
    const pkg = safePath.join(dir, 'node_modules', ASSET_PACKAGE);
    mkdirSyncReal(pkg, { recursive: true });
    writeFileSync(
      safePath.join(pkg, 'package.json'),
      JSON.stringify({ name: ASSET_PACKAGE, version: '0.0.0', exports: { './schema.json': './schema.json', './missing.json': './dist/missing.json' } }),
    );
    writeFileSync(safePath.join(pkg, 'schema.json'), '{}\n');
  });
  afterAll(() => {
    removeTempDir(dir);
  });
  beforeEach(() => {
    resetWorkCounterState();
    observeWorkCounts();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkCounterState();
  });

  describe('resolvePackage', () => {
    it('resolves zod from utils inside the root: io.resolve.calls 1, place package, never unintended', () => {
      const resolved = withGivenRoot(REPO_ROOT, () => resolvePackage(import.meta.url, 'zod'));
      expect(resolved).toMatch(/node_modules[/\\].*zod/);
      expect(io()).toMatchObject({ resolve: 1, package: 1, unintended: 0, purposeMismatch: 0 });
    });

    it('resolves zod outside the root as a packageResolution purpose call: package, no unintended, no mismatch', () => {
      withGivenRoot(SIBLING_ROOT, () => resolvePackage(import.meta.url, 'zod'));
      const counted = io();
      expect(counted.resolve).toBe(1);
      expect(counted.package + counted.vatInstall).toBe(1);
      expect(counted).toMatchObject({ unintended: 0, purposeMismatch: 0 });
      expect(readIoIntent()).toEqual({});
    });

    it('accepts a file path as well as a file URL to resolve from', () => {
      const fromPath = fileURLToPath(import.meta.url);
      expect(withGivenRoot(REPO_ROOT, () => resolvePackage(fromPath, 'zod'))).toBe(
        withGivenRoot(REPO_ROOT, () => resolvePackage(import.meta.url, 'zod')),
      );
      expect(io().resolve).toBe(2);
    });

    // A lookup that found nothing acted on no known path: host in a root, as whichSync's miss is.
    it('counts a resolution that throws once, at host inside a root', () => {
      expect(() => withGivenRoot(REPO_ROOT, () => resolvePackage(import.meta.url, 'vat-no-such-package-xyz'))).toThrow(
        /vat-no-such-package-xyz/,
      );
      // A miss classifies nothing, so not even the root's own realpath is made.
      expect(io()).toMatchObject({ resolve: 1, root: 0, host: 1, unintended: 0, purposeMismatch: 0 });
    });

    it('counts a resolution that throws with no root as unclassified', () => {
      expect(() => resolvePackage(import.meta.url, 'vat-no-such-package-xyz')).toThrow(/vat-no-such-package-xyz/);
      expect(io()).toMatchObject({ resolve: 1, unclassified: 1, host: 0 });
    });

    it('is unclassified with no root', () => {
      resolvePackage(import.meta.url, 'zod');
      expect(io()).toMatchObject({ resolve: 1, unclassified: 1, package: 0 });
    });

    it('looks createRequire up on the node:module default object at call time', () => {
      const spy = vi.spyOn(nodeModule, 'createRequire');
      resolvePackage(import.meta.url, 'zod');
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('importModule', () => {
    it('imports a temp .mjs inside the root: io.import.dynamic 1, place root', async () => {
      const mod = await withGivenRoot(dir, () => importModule<{ answer: number }>(safePath.join(dir, 'answer.mjs')));
      expect(mod.answer).toBe(42);
      // The import's own count, and only it: a given root is classified by its named spelling, so
      // no realpath of the root itself is made or counted.
      expect(io()).toMatchObject({ dynamic: 1, root: 1, unintended: 0 });
    });

    it('notes an import outside the root as unintended, under its entry point', async () => {
      const path = safePath.join(dir, 'answer.mjs');
      await withGivenRoot(SIBLING_ROOT, () => importModule(path));
      expect(io()).toMatchObject({ dynamic: 1, unintended: 1 });
      expect(readIoIntent()['importModule']?.unintended).toEqual({ count: 1, paths: [path] });
    });

    it('counts an import that throws', async () => {
      await expect(withGivenRoot(dir, () => importModule(safePath.join(dir, 'missing.mjs')))).rejects.toThrow();
      // Counted before the import runs, so a failed import still counts its place once.
      expect(io()).toMatchObject({ dynamic: 1, root: 1 });
    });
  });
  describe('the resolvers built on them', () => {
    it('resolveAssetReference of a package asset counts one io.resolve.calls, never unintended', () => {
      const resolved = withGivenRoot(dir, () => resolveAssetReference(`${ASSET_PACKAGE}/schema.json`, dir));
      expect(resolved).toMatch(/schema\.json$/);
      expect(io()).toMatchObject({ resolve: 1, package: 1, unintended: 0, purposeMismatch: 0 });
    });

    it("resolveAssetReference's check for the file an exports map names is a packageResolution purpose call", () => {
      // Outside the root: an ordinary check would count unintended. The temp tree classifies as VAT
      // state, which packageResolution does not reach, so the stated purpose counts a mismatch instead.
      expect(() => withGivenRoot(SIBLING_ROOT, () => resolveAssetReference(`${ASSET_PACKAGE}/missing.json`, dir))).toThrow(
        expect.objectContaining({ code: ASSET_REFERENCE_UNRESOLVED_CODE, message: expect.stringContaining('does not exist on disk') }),
      );
      expect(io()).toMatchObject({ resolve: 1, access: 1, unintended: 0 });
      // Only the check is noted, as a purpose call: the resolution threw, and a miss counts host, noting nothing.
      expect(Object.keys(readIoIntent())).toEqual(['outside.existsSync']);
      expect(readIoIntent()['outside.existsSync']?.purposeMismatch.count).toBe(1);
    });

    it('dynamicImportPath counts one io.import.dynamic', async () => {
      const mod = await withGivenRoot(dir, () => dynamicImportPath<{ answer: number }>(safePath.join(dir, 'answer.mjs')));
      expect(mod.answer).toBe(42);
      expect(io()).toMatchObject({ dynamic: 1, unintended: 0 });
    });
  });
});
