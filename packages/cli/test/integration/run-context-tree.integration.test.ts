/**
 * `withRunContext`'s `tree`: a `'read-only'` run walks its tree under the place-kind snapshot (each
 * component `lstat`ed once), a `'writes'` run walks afresh and sees its own writes — also when it is
 * opened inside a reading bracket. Counted by `fs.lstat`, which counts syscalls (a memo hit counts zero).
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';

import { FS_FAULT_CODE, isVatError, readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE, withPlaceKindSnapshot, mkdirSyncReal, writeFileUnder, withTempDir, HOST_PATH_FLAVOR, VAT_CACHE_DIR_ENV, assertLocalChain } from '@vibe-agent-toolkit/utils/io';
import { errnoError, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it, vi } from 'vitest';

import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { NO_HOME_SETTLED_LISTENER, withRunContext } from '../../src/utils/resource-loader.js';

/** The `fs.lstat` count one walk of `path` beneath `root` costs. */
function lstatsOfWalk(path: string, root: string): number {
  const before = readWorkCounters()['fs.lstat'];
  assertLocalChain(path, root, HOST_PATH_FLAVOR);
  return readWorkCounters()['fs.lstat'] - before;
}

/** A tree holding `docs/guide.md`, and that file's path. */
function seeded(root: string): string {
  mkdirSyncReal(safePath.join(root, 'docs'));
  const guide = safePath.join(root, 'docs', 'guide.md');
  writeFileSync(guide, '# guide\n', 'utf-8');
  return guide;
}

const RUN = { verb: 'resources validate', projectionStore: 'none', homeSettledListener: NO_HOME_SETTLED_LISTENER } as const;

describe('withRunContext tree', () => {
  it('a read-only run reads each component once', async () => {
    await withTempDir('vat-run-tree-', async (root) => {
      const guide = seeded(root);
      const [first, second] = await withRunContext({ ...RUN, root, tree: 'read-only', outputs: [] }, () =>
        Promise.resolve([lstatsOfWalk(guide, root), lstatsOfWalk(guide, root)]),
      );
      expect(first).toBeGreaterThan(0);
      expect(second).toBe(0);
    });
  });

  it('a writing run, inside a reading bracket, walks afresh and sees its own writes', async () => {
    await withTempDir('vat-run-tree-', async (root) => {
      const guide = seeded(root);
      await withPlaceKindSnapshot(root, async () => {
        const read = lstatsOfWalk(guide, root);
        await withRunContext({ ...RUN, root, tree: 'writes', outputs: [] }, () => {
          // The enclosing snapshot is not consulted: the whole walk is paid again.
          expect(lstatsOfWalk(guide, root)).toBe(read);
          // The run replaces the file it read by a directory: a walk beneath it now finds a file.
          rmSync(guide);
          mkdirSyncReal(guide);
          writeFileSync(safePath.join(guide, 'inner.md'), 'inner', 'utf-8');
          expect(assertLocalChain(safePath.join(guide, 'inner.md'), root, HOST_PATH_FLAVOR)).toBe('local');
          return Promise.resolve();
        });
      });
    });
  });

  it('a read-only run that writes under its tree is refused at the write, nothing written', async () => {
    await withTempDir('vat-run-tree-', async (root) => {
      seeded(root);
      const out = safePath.join(root, 'reports');
      const refused = await withRunContext({ ...RUN, root, tree: 'read-only', outputs: [] }, () =>
        writeFileUnder(out, 'report.json', '{}', { existing: 'refuse', writing: 'a report' }).then(() => undefined, (error: unknown) => error),
      );
      expect(isVatError(refused, WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE)).toBe(true);
      expect(existsSync(out)).toBe(false);
    });
  });

  it('a read-only run whose VAT cache root is inside its tree writes its cache there, and walks afresh', async () => {
    await withTempDir('vat-run-tree-', async (root) => {
      const guide = seeded(root);
      const cacheRoot = safePath.join(root, '.vat-cache');
      vi.stubEnv(VAT_CACHE_DIR_ENV, cacheRoot);
      try {
        const [first, second] = await withRunContext({ ...RUN, root, tree: 'read-only', outputs: [] }, () => {
          // What the store and the parse cache do when they open: VAT's own state, inside the tree.
          mkdirSyncReal(safePath.join(cacheRoot, 'namespace'), { recursive: true });
          return Promise.resolve([lstatsOfWalk(guide, root), lstatsOfWalk(guide, root)]);
        });
        expect(existsSync(safePath.join(cacheRoot, 'namespace'))).toBe(true);
        // VAT writes under the tree, so nothing read there is kept: the second walk is paid again.
        expect(second).toBe(first);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it.each(['EACCES', 'EIO'] as const)('a read-only run whose root the OS refuses to resolve (%s) is refused as its input, and no work runs', async (errno) => {
    await withTempDir('vat-run-tree-', async (root) => {
      const work = vi.fn(() => Promise.resolve());
      const session = installFaultFs({ within: root, faults: [{ op: 'realpath', path: (path) => path === root, errno }] });
      let refused: unknown;
      try {
        refused = await withRunContext({ ...RUN, root, tree: 'read-only', outputs: [] }, work).then(() => undefined, (error: unknown) => error);
      } finally {
        session.restore();
      }
      expect(refused).toMatchObject({ code: FS_FAULT_CODE, side: 'source', errno, path: root });
      expect(refusalCodeOf(refused)).toBe('INPUT_UNREADABLE');
      expect(work).not.toHaveBeenCalled();
    });
  });

  it("leaves an errno the run's work threw unclassified: only the root's own refusal is the input's", async () => {
    await withTempDir('vat-run-tree-', async (root) => {
      const thrown = errnoError('EACCES', 'open', safePath.join(root, 'out'));
      const work = (): Promise<void> => {
        throw thrown;
      };
      await expect(withRunContext({ ...RUN, root, tree: 'read-only', outputs: [] }, work)).rejects.toBe(thrown);
    });
  });

  it('refuses, at compile time, a read-only run that declares outputs', () => {
    // Type-level only: never opened.
    const declare = (): Promise<void> =>
      // @ts-expect-error -- a run that declares what it writes cannot be read-only
      withRunContext({ ...RUN, root: '/tree', tree: 'read-only', outputs: ['/tree/dist'] }, () => Promise.resolve());
    expect(typeof declare).toBe('function');
  });
});
