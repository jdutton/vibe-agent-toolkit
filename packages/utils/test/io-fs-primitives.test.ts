/**
 * The fs primitives (io/fs/primitives.ts) and their purpose variants (`outside`): each one counts
 * its operation and exactly one place, whether the node call succeeds or throws; byte counters count
 * the bytes moved; every node member is looked up at call time on the default `node:fs` object, so a
 * spy (and fault-fs, and the lab's io counter) sees the call. mkdtemp is not called here (the unit
 * tier mints no temp directory); the io-primitives count test reaches it.
 */

/* eslint-disable local/no-fs-mkdirSync, local/no-fs-realpathSync -- the subject: these rules read an import of io/fs/primitives as node:fs, and every flagged call here is the primitive under test */
import nodeFs from 'node:fs';
import nodeOs from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  accessSync,
  currentDirectory,
  homeDirectory,
  lstat,
  lstatSync,
  mkdirSync,
  openFile,
  openForReading,
  openForReadingSync,
  openOnceSync,
  operatorUserName,
  outside,
  readdir,
  readdirSync,
  readFile,
  readFileSync,
  realpath,
  realpathSync,
  rename,
  rmSync,
  statSync,
  tempDirectoryName,
  unlinkSync,
  writeFile,
  writeFileSync,
} from '../src/io/fs/primitives.js';
import { createSymlink, symlinkCapability } from '../src/io/fs/symlink.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { safePath } from '../src/path-core.js';
import { CANNOT_DENY_READS } from '../src/testing/platform-gates.js';
import { setupAsyncTempDirSuite } from '../src/testing/temp-dir.js';
import type { IoCounter } from '../src/work-counters.js';

import { goneCurrentDirectory, thrownBy } from './helpers/gone-cwd.js';
import { type IoDelta, ioDeltaOf, useCountedTempSuite } from './helpers/io-delta.js';

const suite = setupAsyncTempDirSuite('io-fs-primitives');

/** The planted file's bytes. */
const FILE_TEXT = 'twelve bytes';

/** Run `run` with `root` as the given root and return the io counters it moved. */
async function ioDeltaIn(root: string, run: () => unknown): Promise<IoDelta> {
  return withGivenRoot(root, () => ioDeltaOf(run));
}

/** Run `run`, asserting it throws: a throwing operation still counts, and its delta is the assertion. */
async function failing(run: () => unknown): Promise<void> {
  await expect(Promise.resolve().then(run)).rejects.toBeInstanceOf(Error);
}

/** Whether this host can make symbolic links (Windows without the privilege cannot). */
const LINKS = symlinkCapability();

/** Stub both `fstat`s a reader's open makes to report `size` (0, as procfs and some directories do; past 2 GiB); `vi.restoreAllMocks` undoes it. */
function sizedFstat(size: number): void {
  const sized = (stats: nodeFs.Stats): nodeFs.Stats => Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as nodeFs.Stats, stats, { size });
  const realFstatSync = nodeFs.fstatSync;
  vi.spyOn(nodeFs, 'fstatSync').mockImplementation(((fd: number) => sized(realFstatSync(fd))) as typeof nodeFs.fstatSync);
  const realOpen = nodeFs.promises.open;
  vi.spyOn(nodeFs.promises, 'open').mockImplementation(async (...args: Parameters<typeof nodeFs.promises.open>) => {
    const handle = await realOpen(...args);
    const realStat = handle.stat.bind(handle);
    return Object.assign(handle, { stat: async () => sized(await realStat()) }) as typeof handle;
  });
}

/** One operation and one place: what an ordinary primitive inside the root moves. */
const once = (op: IoCounter): IoDelta => ({ [op]: 1, 'io.place.root': 1 });

describe('io/fs/primitives', () => {
  let root = '';
  const at = (relative: string): string => safePath.join(root, relative);

  useCountedTempSuite(suite);
  beforeEach(async () => {
    root = suite.getTempDir();
    nodeFs.writeFileSync(at('file.txt'), FILE_TEXT);
    await nodeFs.promises.mkdir(at('dir'));
    await nodeFs.promises.mkdir(at('empty'));
    nodeFs.writeFileSync(at('dir/inner.txt'), 'x');
    if (LINKS !== null) createSymlink(LINKS, 'file.txt', at('link'), 'file');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Each primitive's own call is held by the primitive table (`io-primitives-count.integration`);
  // these are the options and link shapes it does not drive.
  describe('each primitive counts its operation and one place', () => {
    it.each<[string, () => unknown, IoDelta]>([
      ['lstatSync (bigint)', () => lstatSync(at('file.txt'), { bigint: true }), once('io.fs.lstat')],
      ['readdirSync (withFileTypes)', () => readdirSync(at('dir'), { withFileTypes: true }), once('io.fs.readdir')],
      ['readdir', () => readdir(at('dir'), { withFileTypes: true }), once('io.fs.readdir')],
      ['mkdirSync', () => mkdirSync(at('made/deep'), { recursive: true }), once('io.fs.mkdir')],
      ['rmSync', () => rmSync(at('dir'), { recursive: true, force: true }), once('io.fs.remove')],
    ])('%s', async (_name, run, expected) => {
      expect(await ioDeltaIn(root, run)).toEqual(expected);
    });

    it.skipIf(LINKS === null).each<[string, () => unknown, IoDelta]>([
      ['lstatSync of a link', () => lstatSync(at('link')), once('io.fs.lstat')],
      ['statSync through a link', () => statSync(at('link')), once('io.fs.stat')],
      ['realpathSync.native through a link', () => realpathSync.native(at('link')), once('io.fs.realpath')],
    ])('%s (links)', async (_name, run, expected) => {
      expect(await ioDeltaIn(root, run)).toEqual(expected);
    });

    it('a write counts one write and the bytes it moved, sync and async', async () => {
      const text = 'héllo';
      const bytes = Buffer.byteLength(text, 'utf-8');
      const expected = { 'io.fs.writes': 1, 'io.fs.writtenBytes': bytes, 'io.place.root': 1 };
      expect(await ioDeltaIn(root, () => writeFileSync(at('w1.txt'), text, { encoding: 'utf-8', flag: 'wx' }))).toEqual(expected);
      expect(await ioDeltaIn(root, () => writeFile(at('w2.txt'), Buffer.from(text, 'utf-8'), { flag: 'wx' }))).toEqual(expected);
      expect(nodeFs.readFileSync(at('w2.txt'), 'utf-8')).toBe(text);
    });

    it('a refused write counts the write and no bytes', async () => {
      expect(await ioDeltaIn(root, () => failing(() => writeFileSync(at('file.txt'), 'x', { flag: 'wx' })))).toEqual(once('io.fs.writes'));
    });
  });

  // Windows judges no directory by these needs, and root is refused nothing.
  it.skipIf(CANNOT_DENY_READS)('a directory that lists but cannot be entered is refused only to a caller that must enter it', () => {
    nodeFs.chmodSync(at('dir'), 0o444);
    try {
      expect(readdirSync(at('dir'))).toEqual(['inner.txt']);
      expect(accessSync(at('dir'), ['read'])).toBeUndefined();
      expect(() => accessSync(at('dir'), ['read', 'enter'])).toThrow(expect.objectContaining({ code: 'EACCES', path: at('dir') }));
      expect(() => accessSync(at('dir'), ['write'])).toThrow(expect.objectContaining({ code: 'EACCES' }));
    } finally {
      nodeFs.chmodSync(at('dir'), 0o755);
    }
  });

  describe('an operation counts when it throws', () => {
    it.each<[string, () => unknown, IoCounter]>([
      ['lstatSync', () => lstatSync(at('absent')), 'io.fs.lstat'],
      ['lstat', () => lstat(at('absent')), 'io.fs.lstat'],
      ['accessSync', () => accessSync(at('absent'), ['read']), 'io.fs.access'],
      ['readdirSync', () => readdirSync(at('absent')), 'io.fs.readdir'],
      ['readFileSync', () => readFileSync(at('absent')), 'io.fs.reads'],
      ['readFile', () => readFile(at('absent')), 'io.fs.reads'],
      ['unlinkSync', () => unlinkSync(at('absent')), 'io.fs.remove'],
      ['realpath.native', () => realpath.native(at('absent')), 'io.fs.realpath'],
      ['rename', () => rename(at('absent'), at('elsewhere')), 'io.fs.rename'],
    ])('%s', async (_name, run, op) => {
      expect(await ioDeltaIn(root, () => failing(run))).toEqual(once(op));
    });

    it('the throw is the node error itself', () => {
      expect(() => lstatSync(at('absent'))).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });

    // `rmSync` refuses a directory with its own ERR_FS_EISDIR, which the errno table does not hold.
    it('unlinkSync of a directory is refused with the OS errno, and the directory stays', () => {
      expect(() => unlinkSync(at('dir'))).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(?:EISDIR|EPERM)$/u) as string, syscall: 'unlink' }));
      expect(nodeFs.existsSync(at('dir/inner.txt'))).toBe(true);
    });
  });

  describe('a counted file never hands out its handle', () => {
    it('openFile counts the open and each method', async () => {
      let file: Awaited<ReturnType<typeof openFile>> | undefined;
      expect(await ioDeltaIn(root, async () => {
        file = await openFile(at('made.bin'), 'wx+');
      })).toEqual(once('io.fs.open'));
      const opened = file;
      if (opened === undefined) throw new Error('openFile did not open');
      expect(await ioDeltaIn(root, () => opened.write(Uint8Array.of(1, 2, 3)))).toEqual({
        'io.fs.writes': 1,
        'io.fs.writtenBytes': 3,
        'io.place.root': 1,
      });
      const buffer = new Uint8Array(8);
      expect(await ioDeltaIn(root, () => opened.read(buffer, 0))).toEqual({
        'io.fs.reads': 1,
        'io.fs.readBytes': 3,
        'io.place.root': 1,
      });
      expect([...buffer.subarray(0, 3)]).toEqual([1, 2, 3]);
      expect(await ioDeltaIn(root, () => opened.chmod(0o600))).toEqual(once('io.fs.chmod'));
      expect(await ioDeltaIn(root, () => opened.stat())).toEqual(once('io.fs.stat'));
      expect(await ioDeltaIn(root, () => opened.close())).toEqual({});
      expect(Object.keys(opened).toSorted((a, b) => a.localeCompare(b))).toEqual(['chmod', 'close', 'read', 'stat', 'write']);
    });

    it('openForReading counts the open and its one fstat, and knows the size', async () => {
      let reader: Awaited<ReturnType<typeof openForReading>> | undefined;
      expect(await ioDeltaIn(root, async () => {
        reader = await openForReading(at('file.txt'));
      })).toEqual({ 'io.fs.open': 1, 'io.fs.stat': 1, 'io.place.root': 2 });
      const opened = reader;
      if (opened === undefined) throw new Error('openForReading did not open');
      expect(opened.size).toBe(FILE_TEXT.length);
      const buffer = new Uint8Array(5);
      expect(await ioDeltaIn(root, () => opened.read(buffer, 7))).toEqual({
        'io.fs.reads': 1,
        'io.fs.readBytes': 5,
        'io.place.root': 1,
      });
      expect(Buffer.from(buffer).toString('utf-8')).toBe('bytes');
      expect(opened.mode).toBe(nodeFs.statSync(at('file.txt')).mode);
      await opened.close();
      expect(Object.keys(opened).toSorted((a, b) => a.localeCompare(b))).toEqual(['chunks', 'close', 'mode', 'read', 'readAll', 'size']);
    });

    it('an open file\'s later operations are classified against the root it was opened under', async () => {
      const outsideRoot = safePath.join(root, 'elsewhere');
      const reader = await withGivenRoot(root, () => openForReading(at('file.txt')));
      const file = await withGivenRoot(root, () => openFile(at('dir/inner.txt'), 'r+'));
      const buffer = new Uint8Array(1);
      const delta = await ioDeltaIn(outsideRoot, async () => {
        await reader.read(buffer, 0);
        await file.stat();
      });
      expect(delta).toEqual({ 'io.fs.reads': 1, 'io.fs.readBytes': 1, 'io.fs.stat': 1, 'io.place.root': 2 });
      await reader.close();
      await file.close();
    });

    it('a reader reads the whole file, counting each read and the bytes', async () => {
      const reader = await withGivenRoot(root, () => openForReading(at('file.txt')));
      let bytes: Buffer = Buffer.alloc(0);
      // One read fills the size the open's fstat reported, and one more finds the end.
      expect(await ioDeltaIn(root, async () => {
        bytes = await reader.readAll();
      })).toEqual({ 'io.fs.reads': 2, 'io.fs.readBytes': FILE_TEXT.length, 'io.place.root': 2 });
      expect(bytes.toString('utf-8')).toBe(FILE_TEXT);
      const chunks: Buffer[] = [];
      for await (const chunk of reader.chunks()) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString('utf-8')).toBe(FILE_TEXT);
      await reader.close();
    });

    it('openForReadingSync is the same reader, synchronously', async () => {
      let reader: ReturnType<typeof openForReadingSync> | undefined;
      expect(await ioDeltaIn(root, () => {
        reader = openForReadingSync(at('file.txt'));
      })).toEqual({ 'io.fs.open': 1, 'io.fs.stat': 1, 'io.place.root': 2 });
      const opened = reader;
      if (opened === undefined) throw new Error('openForReadingSync did not open');
      const buffer = new Uint8Array(opened.size);
      expect(opened.read(buffer, 0)).toBe(FILE_TEXT.length);
      opened.close();
      expect(Buffer.from(buffer).toString('utf-8')).toBe(FILE_TEXT);
      expect(opened.mode).toBe(nodeFs.statSync(at('file.txt')).mode);
    });

    it('openOnceSync counts one open, closes the file, and throws what the open throws', async () => {
      const opened = vi.spyOn(nodeFs, 'openSync');
      const closed = vi.spyOn(nodeFs, 'closeSync');
      expect(await ioDeltaIn(root, () => openOnceSync(at('file.txt')))).toEqual(once('io.fs.open'));
      expect(closed.mock.calls).toEqual([[opened.mock.results[0]?.value]]);
      expect(await ioDeltaIn(root, () => failing(() => openOnceSync(at('absent'))))).toEqual(once('io.fs.open'));
      expect(() => openOnceSync(at('absent'))).toThrow(expect.objectContaining({ code: 'ENOENT', syscall: 'open' }));
    });

    // readAll reads to the end, as readFile does: the size a caller checked (a parse cap, an archive
    // cap) is a refusal before the read, never a stop inside it.
    it('readAll reads to the end of the file, bytes it gained after the open included', async () => {
      const grows = at('grows.txt');
      nodeFs.writeFileSync(grows, FILE_TEXT);
      const reader = await withGivenRoot(root, () => openForReading(grows));
      const readerSync = withGivenRoot(root, () => openForReadingSync(grows));
      try {
        nodeFs.appendFileSync(grows, ' and then some');
        expect((await reader.readAll()).toString('utf-8')).toBe(`${FILE_TEXT} and then some`);
        expect(readerSync.readAll().toString('utf-8')).toBe(`${FILE_TEXT} and then some`);
      } finally {
        await reader.close();
        readerSync.close();
      }
    });

    // A file whose fstat reports 0 bytes may still have content (procfs), and a directory may report
    // 0: only a read says which. Both readers are opened under an fstat stubbed to report size 0.
    it('readAll of a file that reports size 0 reads its content', async () => {
      sizedFstat(0);
      const reader = await withGivenRoot(root, () => openForReading(at('file.txt')));
      const readerSync = withGivenRoot(root, () => openForReadingSync(at('file.txt')));
      try {
        expect(reader.size).toBe(0);
        expect(readerSync.size).toBe(0);
        expect((await reader.readAll()).toString('utf-8')).toBe(FILE_TEXT);
        expect(readerSync.readAll().toString('utf-8')).toBe(FILE_TEXT);
      } finally {
        await reader.close();
        readerSync.close();
      }
    });

    // Node's readFile refuses a file past 2 GiB before reading it; readAll is its replacement, so it
    // refuses the same file with the same code, never allocating its size first.
    it('readAll of a file that reports more than 2 GiB refuses with ERR_FS_FILE_TOO_LARGE, as readFile does', async () => {
      sizedFstat(2 ** 31);
      const reader = await withGivenRoot(root, () => openForReading(at('file.txt')));
      const readerSync = withGivenRoot(root, () => openForReadingSync(at('file.txt')));
      try {
        await expect(reader.readAll()).rejects.toMatchObject({ code: 'ERR_FS_FILE_TOO_LARGE' });
        expect(() => readerSync.readAll()).toThrow(expect.objectContaining({ code: 'ERR_FS_FILE_TOO_LARGE' }));
      } finally {
        await reader.close();
        readerSync.close();
      }
    });

    it.skipIf(process.platform === 'win32')('readAll of a directory that reports size 0 refuses with EISDIR', async () => {
      sizedFstat(0);
      const reader = await withGivenRoot(root, () => openForReading(at('dir')));
      const readerSync = withGivenRoot(root, () => openForReadingSync(at('dir')));
      try {
        expect(reader.size).toBe(0);
        await expect(reader.readAll()).rejects.toMatchObject({ code: 'EISDIR' });
        expect(() => readerSync.readAll()).toThrow(expect.objectContaining({ code: 'EISDIR' }));
      } finally {
        await reader.close();
        readerSync.close();
      }
    });

    it('readAll reads fewer bytes when the file shrank after the open', async () => {
      const shrinks = at('shrinks.txt');
      nodeFs.writeFileSync(shrinks, FILE_TEXT);
      const reader = await withGivenRoot(root, () => openForReading(shrinks));
      const readerSync = withGivenRoot(root, () => openForReadingSync(shrinks));
      try {
        nodeFs.truncateSync(shrinks, 6);
        expect((await reader.readAll()).toString('utf-8')).toBe(FILE_TEXT.slice(0, 6));
        expect(readerSync.readAll().toString('utf-8')).toBe(FILE_TEXT.slice(0, 6));
      } finally {
        await reader.close();
        readerSync.close();
      }
    });

    it('openForReading opens a missing file as a counted, thrown open', async () => {
      expect(await ioDeltaIn(root, () => failing(() => openForReading(at('absent'))))).toEqual(once('io.fs.open'));
      await expect(openForReading(at('absent'))).rejects.toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });
  });

  describe('every node member is looked up at call time on the default node:fs object', () => {
    it('a spy on a sync member sees the call', () => {
      const spy = vi.spyOn(nodeFs, 'lstatSync');
      lstatSync(at('file.txt'));
      expect(spy).toHaveBeenCalledWith(at('file.txt'), undefined);
    });

    it('a spy on a promise member sees the call', async () => {
      const spy = vi.spyOn(nodeFs.promises, 'readdir');
      await readdir(at('dir'));
      expect(spy).toHaveBeenCalledOnce();
    });

    it('readFile is one call of the promise member, and answers its bytes', async () => {
      const read = vi.spyOn(nodeFs.promises, 'readFile');
      const open = vi.spyOn(nodeFs.promises, 'open');
      expect(await readFile(at('file.txt'))).toEqual(Buffer.from(FILE_TEXT));
      expect(read.mock.calls).toEqual([[at('file.txt')]]);
      expect(open).not.toHaveBeenCalled();
    });

    it('a spy on a .native member sees the call', () => {
      const spy = vi.spyOn(nodeFs.realpathSync, 'native');
      realpathSync.native(at('file.txt'));
      expect(spy).toHaveBeenCalledOnce();
    });
  });

  describe('intent', () => {
    it('an ordinary call outside the root counts its place and unintended', async () => {
      const inner = at('dir');
      expect(await ioDeltaIn(inner, () => lstatSync(at('file.txt')))).toEqual({
        'io.fs.lstat': 1,
        'io.place.vatState': 1,
        'io.place.unintended': 1,
      });
    });

    it('a purpose call whose place is its purpose\'s counts no intent', async () => {
      const inner = at('dir');
      expect(await ioDeltaIn(inner, () => outside.lstatSync('vatState', at('file.txt')))).toEqual({
        'io.fs.lstat': 1,
        'io.place.vatState': 1,
      });
    });

    it('a purpose call outside its purpose\'s places counts purposeMismatch, never unintended', async () => {
      const inner = at('dir');
      expect(await ioDeltaIn(inner, () => outside.readFileSync('claudeSettings', at('file.txt')))).toEqual({
        'io.fs.reads': 1,
        'io.fs.readBytes': FILE_TEXT.length,
        'io.place.vatState': 1,
        'io.place.purposeMismatch': 1,
      });
    });

    it('a purpose call inside the root counts by its inside place', async () => {
      expect(await ioDeltaIn(root, () => outside.realpathSync.native('claudeSettings', at('file.txt')))).toEqual(once('io.fs.realpath'));
    });
  });

  it('the purpose variants cannot be replaced: the object is frozen', () => {
    expect(Object.getOwnPropertyDescriptor(outside, 'lstatSync')).toMatchObject({ writable: false, configurable: false });
  });

  it('the home and temp directory names count nothing', async () => {
    expect(await ioDeltaIn(root, () => [homeDirectory(), tempDirectoryName()])).toEqual({});
    expect(homeDirectory()).not.toBe('');
    expect(tempDirectoryName()).not.toBe('');
  });

  describe('the operator\'s user name', () => {
    const accountIs = (name: string): void => {
      vi.spyOn(nodeOs, 'userInfo').mockReturnValue({ ...nodeOs.userInfo(), username: name });
    };
    const accountThrows = (error: Error): void => {
      vi.spyOn(nodeOs, 'userInfo').mockImplementation(() => {
        throw error;
      });
    };
    const NO_ENTRY = Object.assign(new Error('uv_os_get_passwd returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' });

    it('is the account\'s, and counts nothing', async () => {
      accountIs('ann');
      vi.stubEnv('USER', 'other');
      expect(await ioDeltaIn(root, () => operatorUserName())).toEqual({});
      expect(operatorUserName()).toBe('ann');
    });

    it.each([
      [{ USER: 'u', USERNAME: 'w' }, 'u'],
      [{ USER: '', USERNAME: 'w' }, 'w'],
      [{ USER: '', USERNAME: '' }, undefined],
    ])('of a user with no account entry, or an empty one, is read from %j', (env, name) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      accountThrows(NO_ENTRY);
      expect(operatorUserName()).toBe(name);
      vi.restoreAllMocks();
      accountIs('');
      expect(operatorUserName()).toBe(name);
    });

    it('throws any other failure to read the account', () => {
      const failure = new Error('out of memory');
      accountThrows(failure);
      expect(() => operatorUserName()).toThrow(failure);
    });
  });

  it('the current directory counts nothing and is read at call time', async () => {
    expect(currentDirectory()).toBe(process.cwd());
    vi.spyOn(process, 'cwd').mockReturnValue('/moved/here');
    expect(await ioDeltaIn(root, () => currentDirectory())).toEqual({});
    expect(currentDirectory()).toBe('/moved/here');
  });

  it('a current directory that is gone throws what process.cwd() throws', () => {
    const gone = goneCurrentDirectory();
    expect(thrownBy(() => currentDirectory())).toBe(gone);
  });
});
