/**
 * `isPathAbsentError` is the narrowing every `try { stat } catch { return null }`
 * site is rewritten to under `no-blind-catch`: it says YES only for the two
 * errnos that mean "there is nothing at this path" — `ENOENT`, and `ENOTDIR`
 * for a path component that turned out to be a file — and NO for everything
 * else, so a refusal (`EACCES`) or a bug (`TypeError`) is rethrown instead of
 * becoming a null.
 *
 * The property that matters is the asymmetry with `fsFaultOf`:
 * that predicate deliberately groups `ENOENT` with `EACCES` ("the environment,
 * not our code"), and reusing it to mean "absent" is exactly the conflation
 * that turned an unreadable directory into an empty one.
 */

import { describe, expect, it } from 'vitest';

import { FS_FAULT_ERRNOS_BY_CLASS, fsFaultOf, isNoSuchEntryError, isPathAbsentError, nativeRealpathNeedsJsWalk } from '../src/errors/errno-table.js';

/** Shape of a real `node:fs` rejection: an Error carrying an errno `code`. */
function errno(code: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

describe('isPathAbsentError', () => {
  it('recognises the two absence errnos', () => {
    expect(isPathAbsentError(errno('ENOENT'))).toBe(true);
    expect(isPathAbsentError(errno('ENOTDIR'))).toBe(true);
  });

  it('is NOT the environmental predicate: a refusal is not an absence', () => {
    // `fsFaultOf` classifies every one of these, and every one
    // is a path that EXISTS. Reporting it as absent is the defect.
    for (const code of ['EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EISDIR', 'EMFILE', 'EIO']) {
      expect(fsFaultOf(errno(code))).toBeDefined();
      expect(isPathAbsentError(errno(code))).toBe(false);
    }
  });

  it('does not call a file that opened absent, whatever a call on the open file answers', () => {
    // A share that lost the file answers `ENOENT` to these: a failed read, not an optional file left out.
    for (const syscall of ['fstat', 'read', 'close']) {
      const lost = Object.assign(errno('ENOENT'), { syscall });
      expect(isPathAbsentError(lost), syscall).toBe(false);
      expect(isPathAbsentError(new Error('Failed to read', { cause: lost })), syscall).toBe(false);
      expect(isNoSuchEntryError(lost), syscall).toBe(false);
    }
    for (const syscall of ['open', 'stat', 'lstat', 'scandir']) {
      expect(isPathAbsentError(Object.assign(errno('ENOENT'), { syscall })), syscall).toBe(true);
    }
  });

  // The class and both predicates: one that said "absent" where another did not would tell a reader a file that is there does not exist.
  it.each(['open', 'stat', 'lstat', 'scandir', 'readlink', 'realpath', 'access', 'fstat', 'read', 'close', undefined])('says absent, as the class does, only of ENOENT and ENOTDIR from a call that is not on an open file: %s', (syscall) => {
    for (const errnos of Object.values(FS_FAULT_ERRNOS_BY_CLASS)) {
      for (const code of errnos) {
        const error = Object.assign(errno(code), { path: '/p', ...(syscall !== undefined && { syscall }) });
        const absent = ['ENOENT', 'ENOTDIR'].includes(code) && !['fstat', 'read', 'close'].includes(syscall ?? '');
        expect(fsFaultOf(error)?.faultClass === 'absent', code).toBe(absent);
        expect(isPathAbsentError(error), code).toBe(absent);
        expect(isNoSuchEntryError(error), code).toBe(absent && code === 'ENOENT');
      }
    }
  });

  it('classes a file lost after it opened as a failed device, under its own errno', () => {
    for (const syscall of ['fstat', 'read', 'close']) {
      expect(fsFaultOf(Object.assign(errno('ENOENT'), { syscall })), syscall).toMatchObject({ errno: 'ENOENT', faultClass: 'device' });
    }
  });

  it('does not launder a bug into an absence', () => {
    expect(isPathAbsentError(new TypeError('x is not a function'))).toBe(false);
    expect(isPathAbsentError(new Error('boom'))).toBe(false);
    expect(isPathAbsentError(errno('ERR_INVALID_ARG_TYPE'))).toBe(false);
    expect(isPathAbsentError(undefined)).toBe(false);
    expect(isPathAbsentError(null)).toBe(false);
    expect(isPathAbsentError('ENOENT')).toBe(false);
  });

  it('sees through `cause` wrapping, like its sibling', () => {
    const wrapped = new Error('Failed to read', { cause: errno('ENOENT') });
    expect(isPathAbsentError(wrapped)).toBe(true);
    const wrappedRefusal = new Error('Failed to read', { cause: errno('EACCES') });
    expect(isPathAbsentError(wrappedRefusal)).toBe(false);
  });

  it('terminates on a self-referential cause chain', () => {
    const cyclic: { code: string; cause?: unknown } = { code: 'NOPE' };
    cyclic.cause = cyclic;
    expect(isPathAbsentError(cyclic)).toBe(false);
  });
});

describe('nativeRealpathNeedsJsWalk', () => {
  it('asks the JS walk again for a volume that cannot answer and for an absent answer', () => {
    for (const code of ['EISDIR', 'ENOTSUP', 'EOPNOTSUPP', 'ENOENT', 'ENOTDIR']) {
      expect(nativeRealpathNeedsJsWalk(errno(code)), code).toBe(true);
    }
  });

  it('believes a refusal, any other errno and a defect', () => {
    for (const code of ['EACCES', 'EPERM', 'ELOOP', 'EIO']) {
      expect(nativeRealpathNeedsJsWalk(errno(code)), code).toBe(false);
    }
    expect(nativeRealpathNeedsJsWalk(new TypeError('x is undefined'))).toBe(false);
  });
});
