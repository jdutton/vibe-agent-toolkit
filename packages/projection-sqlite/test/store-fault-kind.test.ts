/** `storeFaultOf`: which failures of a store call are the store's, and which may have come from a damaged file. */

import { describe, expect, it } from 'vitest';

import { storeFaultOf } from '../src/index.js';
import { lockFaultOf, StoredRowUndecodableError } from '../src/store-faults.js';

/** A SQLite refusal as `node:sqlite` raises one. */
function sqliteError(errcode: number): Error {
  return Object.assign(new Error(`sqlite ${String(errcode)}`), { code: 'ERR_SQLITE_ERROR', errcode });
}

describe('storeFaultOf', () => {
  it.each([
    ['SQLITE_BUSY', 5, 'moment'],
    ['SQLITE_LOCKED', 6, 'moment'],
    ['SQLITE_BUSY_SNAPSHOT, an extended code', 5 | (2 << 8), 'moment'],
    ['SQLITE_NOMEM', 7, 'moment'],
    ['SQLITE_READONLY', 8, 'moment'],
    ['SQLITE_IOERR', 10, 'moment'],
    ['SQLITE_FULL', 13, 'moment'],
    ['SQLITE_CANTOPEN', 14, 'moment'],
    ['SQLITE_PROTOCOL', 15, 'moment'],
    ['SQLITE_SCHEMA', 17, 'moment'],
    ['SQLITE_CORRUPT', 11, 'damaged'],
    ['SQLITE_NOTADB', 26, 'damaged'],
    ['SQLITE_ERROR, as a lost table raises it', 1, 'suspect'],
    ['SQLITE_CONSTRAINT_PRIMARYKEY, as a damaged index raises it', 1555, 'suspect'],
  ])('reads %s as the store\'s', (_name, errcode, kind) => {
    expect(storeFaultOf(sqliteError(errcode))).toBe(kind);
    expect(storeFaultOf(new Error('wrapped', { cause: sqliteError(errcode) }))).toBe(kind);
  });

  it('reads the file system refusing the store as the moment', () => {
    expect(storeFaultOf(Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES', syscall: 'mkdir', path: '/cache' }))).toBe('moment');
  });

  it('reads a row that does not decode, and an integer no JavaScript number holds, as damage', () => {
    expect(storeFaultOf(new StoredRowUndecodableError(new SyntaxError('Unexpected token')))).toBe('damaged');
    expect(storeFaultOf(Object.assign(new RangeError('Value is too large'), { code: 'ERR_OUT_OF_RANGE' }))).toBe('damaged');
  });

  it.each([
    ['a lock another run holds', 5, 'moment'],
    ['a full disk', 13, 'moment'],
    ['no lock file', 26, 'lock'],
    ['a read-only one', 8, 'lock'],
    ['one that cannot be made', 14, 'lock'],
  ])('reads the lock file failing as %s apart from the store', (_name, errcode, kind) => {
    expect(storeFaultOf(lockFaultOf(sqliteError(errcode)))).toBe(kind);
  });

  it.each([
    ['a VAT defect', new TypeError('x is not a function')],
    ['a closed store', new Error('This projection store is closed')],
    ['an errcode SQLite did not raise', Object.assign(new Error('database is locked'), { errcode: 5 })],
    ['nothing thrown', undefined],
  ])('answers nothing for %s', (_name, error) => {
    expect(storeFaultOf(error)).toBeUndefined();
  });
});
