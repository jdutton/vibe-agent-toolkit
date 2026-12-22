/**
 * The three realpath-backed helpers in `path-utils` — `normalizePath`,
 * `normalizedTmpdir`, `mkdirSyncReal` — used to answer EVERY realpath failure
 * with the lexical path: native throws → try the JS walk → that throws → hand
 * back the input. Absence is the one case that answer is documented for (a
 * path that does not exist has no realpath). A refusal — `EACCES` on an
 * ancestor, `ELOOP` on a symlink cycle — is a path that IS there, and handing
 * back its lexical spelling put a lexical path where every caller compares
 * canonical ones: `marketplace/validate.ts`'s containment check judged such a
 * path by the spelling the OS had just refused to resolve.
 *
 * Injected through a `realpathSync.native` spy scoped to one path, for the
 * usual reason (`chmod` reaches one errno, only where POSIX modes bind, and not
 * as root). The symlink-cycle case is real where the host can make symlinks.
 */
import fs from 'node:fs';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir, normalizePath } from '../src/io/fs/path-io.js';
import { createSymlink, symlinkCapability } from '../src/io/fs/symlink.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import { setupSyncTempDirSuite } from '../src/testing/temp-dir.js';

import { errnoOf } from './test-helpers.js';

/** Make `realpathSync.native` throw `code` for ONE path; everything else passes through. */
function refuseNativeRealpathOf(target: string, code: string): () => void {
  const refused = toForwardSlash(target);
  // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
  const original = fs.realpathSync.native;
  // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
  const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((asked: fs.PathLike, options?: unknown) => {
    if (toForwardSlash(String(asked)) === refused) {
      throw Object.assign(new Error(`${code}: injected, realpath '${String(asked)}'`), { code });
    }
    return (original as (...args: unknown[]) => string)(asked, options);
  }) as typeof fs.realpathSync.native);
  return () => spy.mockRestore();
}

describe('path-utils realpath helpers: absence is the only failure answered lexically', () => {
  const suite = setupSyncTempDirSuite('path-utils-realpath');
  let root: string;
  let restore: (() => void) | undefined;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    root = suite.getTempDir();
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  describe('normalizePath', () => {
    it('resolves parent directory references and drops a trailing slash', () => {
      expect(toForwardSlash(normalizePath(`${root}/docs/../README.md`, { within: root }))).toBe(safePath.join(root, 'README.md'));
      expect(normalizePath(`${root}/docs/`, { within: root })).not.toMatch(/[/\\]$/);
    });

    it('answers the tree root itself (the operator\'s own path) with its native realpath', () => {
      // eslint-disable-next-line local/no-fs-realpathSync -- the oracle: Node's own realpath, which the helper under test must equal
      expect(normalizePath(root, { within: root })).toBe(fs.realpathSync.native(root));
    });

    it('resolves a relative target against cwd, never against `within` (the old baseDir form is gone)', () => {
      const relative = './no-such-normalize-target.md';
      expect(toForwardSlash(normalizePath(relative, { within: root }))).toBe(safePath.resolve(relative));
    });

    it('answers an absent path with its lexical resolution (positive control)', () => {
      const missing = safePath.join(root, 'no', 'such', 'file.md');
      expect(toForwardSlash(normalizePath(missing, { within: root }))).toBe(safePath.resolve(missing));
    });

    it('answers a present path with its realpath', () => {
      const present = safePath.join(root, 'present.md');
      fs.writeFileSync(present, '');
      // eslint-disable-next-line local/no-fs-realpathSync -- the oracle: Node's own realpath, which the helper under test must equal
      expect(normalizePath(present, { within: root })).toBe(fs.realpathSync.native(present));
    });

    it.each(['EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'])('throws when the OS refuses the path with %s', (code) => {
      const present = safePath.join(root, 'refused.md');
      fs.writeFileSync(present, '');
      restore = refuseNativeRealpathOf(present, code);
      expect(errnoOf(() => normalizePath(present, { within: root }))).toBe(code);
    });

    it('falls through to the JS realpath when the native call reports a present path absent', () => {
      // Node's own docs: the native `realpath(3)` cannot work on a musl libc
      // without procfs, and reports that as ENOENT for a path that exists.
      const present = safePath.join(root, 'musl.md');
      fs.writeFileSync(present, '');
      restore = refuseNativeRealpathOf(present, 'ENOENT');
      // eslint-disable-next-line local/no-fs-realpathSync -- the oracle: this asserts equivalence with Node's own realpath, so it must not route through normalizePath
      expect(normalizePath(present, { within: root })).toBe(fs.realpathSync(present));
    });

    it('throws ELOOP on a real symlink cycle rather than pretending the cycle is a path', ({ skip }) => {
      const cap = symlinkCapability() ?? skip();
      const loop = safePath.join(root, 'loop');
      createSymlink(cap, 'loop', loop, 'file');
      expect(errnoOf(() => normalizePath(loop, { within: root }))).toBe('ELOOP');
    });
  });

  describe('normalizedTmpdir', () => {
    it('returns the realpath of the OS tmpdir (positive control)', () => {
      // eslint-disable-next-line local/no-fs-realpathSync -- the oracle: Node's own realpath, which the helper under test must equal
      expect(normalizedTmpdir()).toBe(fs.realpathSync.native(normalizedTmpdir()));
    });

    it('throws (an environment fault) when the OS refuses the tmpdir rather than handing back a spelling it could not resolve', () => {
      // The temp directory is resolved once per `os.tmpdir()` value, so the refusal is asked of one no
      // earlier call resolved: this test's own directory, named as the temp directory on every host.
      for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, root);
      // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
      const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((asked: fs.PathLike) => {
        throw Object.assign(new Error(`EACCES: injected, realpath '${String(asked)}'`), { code: 'EACCES' });
      }) as typeof fs.realpathSync.native);
      restore = () => {
        spy.mockRestore();
        vi.unstubAllEnvs();
      };
      expect(() => normalizedTmpdir()).toThrow(expect.objectContaining({ code: 'FS_FAULT', side: 'environment', errno: 'EACCES' }));
    });
  });

  describe('mkdirSyncReal', () => {
    it('creates the directory and returns its realpath (positive control)', () => {
      const dir = safePath.join(root, 'made');
      // eslint-disable-next-line local/no-fs-realpathSync -- the oracle: Node's own realpath, which the helper under test must equal
      expect(mkdirSyncReal(dir)).toBe(fs.realpathSync.native(dir));
    });

    it('throws when the OS refuses the realpath of the directory it just created', () => {
      const dir = safePath.join(root, 'made-refused');
      restore = refuseNativeRealpathOf(dir, 'EPERM');
      expect(errnoOf(() => mkdirSyncReal(dir))).toBe('EPERM');
      // The directory was created before the refusal: the throw is about the
      // realpath, not a claim that nothing happened.
      expect(fs.existsSync(dir)).toBe(true);
    });
  });
});
