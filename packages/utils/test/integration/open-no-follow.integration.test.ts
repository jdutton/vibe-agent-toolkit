/**
 * `readRegularFile`, `copyTree` and `openForReadingNoFollowSync` never open what a link points at. Each race is made to happen
 * at one moment, by swapping inside the very call after which it is meant to strike, never by timing.
 *
 * Every case runs twice: as this host opens a file, and as Windows must, where there is no
 * `O_NOFOLLOW`. The second hides the flag, so the comparison Windows depends on is exercised here too.
 */

import type * as FsModule from 'node:fs';
import nodeFs from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FS_FAULT_CODE } from '../../src/errors/fs-fault.js';
import { mkdirSyncReal } from '../../src/io/fs/path-io.js';
import { openForReadingNoFollowSync } from '../../src/io/fs/primitives.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { copyTree } from '../../src/io/fs/tree-change/copy-tree.js';
import { proveTreeReadable, readRegularFile } from '../../src/io/fs/tree-change/readable-tree.js';
import { safePath } from '../../src/path-core.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';

const host = vi.hoisted(() => ({ hidesNoFollow: false }));

vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof FsModule & { default: typeof FsModule }>();
  const withoutNoFollow = Object.fromEntries(Object.entries(actual.constants).filter(([name]) => name !== 'O_NOFOLLOW'));
  const replaced = Object.defineProperty({ ...actual.default }, 'constants', {
    get: () => (host.hidesNoFollow ? withoutNoFollow : actual.constants),
  });
  return { ...actual, default: replaced };
});

const SKIP_NO_LINKS = 'host cannot create symlinks';
const REFUSED_LINK = { code: 'EFTYPE', message: expect.stringContaining('symbolic link') } as const;
const scratch = tempDirTracker('open-no-follow-');

afterEach(() => {
  host.hidesNoFollow = false;
  vi.restoreAllMocks();
  scratch.cleanupAll();
});

interface Planted {
  readonly src: string;
  readonly dest: string;
  /** The file asked for, inside the tree. */
  readonly file: string;
  /** What a swapped-in link points at, outside the tree. */
  readonly secret: string;
}

function plant(): Planted {
  const root = scratch.create();
  const src = safePath.join(root, 'src');
  mkdirSyncReal(src);
  const file = safePath.join(src, 'notes.md');
  const secret = safePath.join(root, 'secret.md');
  nodeFs.writeFileSync(file, 'notes');
  nodeFs.writeFileSync(secret, 'secret');
  return { src, dest: safePath.join(root, 'dest'), file, secret };
}

/** Put a link to the secret where the file was. */
function swapForLink({ file, secret }: Planted): void {
  const cap = symlinkCapability();
  if (cap === null) throw new Error(SKIP_NO_LINKS);
  nodeFs.rmSync(file);
  createSymlink(cap, secret, file, 'file');
}

/** {@link afterFirst} for a synchronous call; the answers are those for `path` alone. */
function afterFirstSync(method: 'lstatSync' | 'openSync', path: string, then: () => void): readonly unknown[] {
  const real = nodeFs[method] as (...args: unknown[]) => unknown;
  const answers: unknown[] = [];
  vi.spyOn(nodeFs, method).mockImplementation(((...args: unknown[]) => {
    const answer = real(...args);
    if (args[0] === path) {
      answers.push(answer);
      if (answers.length === 1) then();
    }
    return answer;
  }) as never);
  return answers;
}

/** The whole file, read through the synchronous open. */
function readNoFollowSync(path: string): string {
  const reader = openForReadingNoFollowSync(path);
  try {
    return reader.readAll().toString();
  } finally {
    reader.close();
  }
}

/** The descriptors `closeSync` was handed from here on. */
function closings(): unknown[] {
  const closed: unknown[] = [];
  const real = nodeFs.closeSync;
  vi.spyOn(nodeFs, 'closeSync').mockImplementation((fd) => {
    closed.push(fd);
    real(fd);
  });
  return closed;
}

/** Run `then` once, right after the first `method` call on `path` has answered; returns every answer, as they come. */
function afterFirst(method: 'lstat' | 'open' | 'readdir', path: string, then: () => void): readonly unknown[] {
  const real = (nodeFs.promises[method] as (...args: unknown[]) => Promise<unknown>).bind(nodeFs.promises);
  const answers: unknown[] = [];
  let struck = false;
  vi.spyOn(nodeFs.promises, method).mockImplementation((async (...args: unknown[]) => {
    const answer = await real(...args);
    answers.push(answer);
    if (!struck && args[0] === path) {
      struck = true;
      then();
    }
    return answer;
  }) as never);
  return answers;
}

const HOSTS = [
  { how: 'as this host opens a file', hides: false },
  { how: 'where there is no O_NOFOLLOW', hides: true },
];

/** Nothing happens: the calls are only watched. */
const onlyWatched = (): void => undefined;

/** That one file was opened, and is closed again (`fd` is -1 on a closed handle). */
const ONE_CLOSED = [expect.objectContaining({ fd: -1 })];

/** The error `work` rejects with; a run that succeeds is the failure. */
async function refusalOf(work: Promise<unknown>): Promise<unknown> {
  return await work.then(
    (value) => {
      throw new Error(`expected a refusal, got ${String(value)}`);
    },
    (error: unknown) => error,
  );
}

describe.each(HOSTS)('an open that never follows a link, $how', ({ hides }) => {
  const planted = (): Planted => {
    host.hidesNoFollow = hides;
    return plant();
  };

  it('reads a regular file', async () => {
    const at = planted();
    expect((await readRegularFile(at.file)).toString()).toBe('notes');
  });

  it('leaves a directory to the read, as the OS refuses it', async () => {
    const at = planted();
    expect(await refusalOf(readRegularFile(at.src))).toMatchObject({ code: 'EISDIR' });
  });

  it('says a missing file is missing', async () => {
    const at = planted();
    expect(await refusalOf(readRegularFile(safePath.join(at.src, 'absent.md')))).toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a link, naming it, and leaves nothing open', async ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    swapForLink(at);
    const handles = afterFirst('open', at.file, onlyWatched);
    expect(await refusalOf(readRegularFile(at.file))).toMatchObject({ ...REFUSED_LINK, path: at.file });
    // Not opened and then closed: a link that is already there is never followed at all.
    expect(handles).toEqual([]);
  });

  it('refuses a dangling link as a link, not as a missing file', async ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    swapForLink(at);
    nodeFs.rmSync(at.secret);
    expect(await refusalOf(readRegularFile(at.file))).toMatchObject(REFUSED_LINK);
  });

  it.for(['refuse', 'preserve'] as const)('links: %s refuses a link swapped in after the listing, and copies nothing through it', async (links, { skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    afterFirst('readdir', at.src, () => swapForLink(at));
    expect(await refusalOf(copyTree(at.src, at.dest, '', { links, side: 'source', onto: 'fresh' }))).toMatchObject({
      code: FS_FAULT_CODE, side: 'source', faultClass: 'wrong-type', errno: 'EFTYPE', path: at.file,
    });
    expect(nodeFs.readdirSync(at.dest)).toEqual([]);
  });

  it('the proof refuses what the copy would', async ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    afterFirst('readdir', at.src, () => swapForLink(at));
    expect(await refusalOf(proveTreeReadable(at.src, { links: 'refuse', side: 'source' }))).toMatchObject({ code: FS_FAULT_CODE, errno: 'EFTYPE', path: at.file });
  });

  it('a copy that follows links still copies one as what it points at', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip(SKIP_NO_LINKS);
    const at = planted();
    createSymlink(cap, at.file, safePath.join(at.src, 'link.md'), 'file');
    await copyTree(at.src, at.dest, '', { links: 'follow-contained', side: 'source', onto: 'fresh' });
    expect(nodeFs.readFileSync(safePath.join(at.dest, 'link.md'), 'utf8')).toBe('notes');
  });
});

describe.each(HOSTS)('the synchronous open that never follows a link, $how', ({ hides }) => {
  const planted = (): Planted => {
    host.hidesNoFollow = hides;
    return plant();
  };

  it('reads a regular file, with its size', () => {
    const { file } = planted();
    const reader = openForReadingNoFollowSync(file);
    try {
      expect([reader.size, reader.readAll().toString()]).toEqual([5, 'notes']);
    } finally {
      reader.close();
    }
  });

  it('leaves a directory to the read, and says a missing file is missing', () => {
    const { src } = planted();
    expect(() => readNoFollowSync(src)).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(() => readNoFollowSync(safePath.join(src, 'absent.md'))).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it.for(['standing', 'dangling'] as const)('refuses a %s link, naming it, and never opens it', (kind, { skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    swapForLink(at);
    if (kind === 'dangling') nodeFs.rmSync(at.secret);
    const opened = afterFirstSync('openSync', at.file, onlyWatched);
    expect(() => readNoFollowSync(at.file)).toThrow(expect.objectContaining({ ...REFUSED_LINK, path: at.file }));
    expect(opened).toEqual([]);
  });
});

describe('where there is no O_NOFOLLOW, each moment of a swap', () => {
  const planted = (): Planted => {
    host.hidesNoFollow = true;
    return plant();
  };

  it('a link put there after the first look and still there is refused, and the file it led to is closed', async ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    const handles = afterFirst('open', at.file, onlyWatched);
    afterFirst('lstat', at.file, () => swapForLink(at));
    expect(await refusalOf(readRegularFile(at.file))).toMatchObject(REFUSED_LINK);
    expect(handles).toEqual(ONE_CLOSED);
  });

  it('a link put there after the first look and gone again by the second is refused', async ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    afterFirst('lstat', at.file, () => swapForLink(at));
    const handles = afterFirst('open', at.file, () => {
      nodeFs.unlinkSync(at.file);
      nodeFs.writeFileSync(at.file, 'notes');
    });
    expect(await refusalOf(readRegularFile(at.file))).toMatchObject({ code: 'EBUSY', path: at.file });
    expect(handles).toEqual(ONE_CLOSED);
  });

  it('the synchronous open refuses a link put there after the first look, and closes the file it led to', ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    const closed = closings();
    const opened = afterFirstSync('openSync', at.file, onlyWatched);
    afterFirstSync('lstatSync', at.file, () => swapForLink(at));
    expect(() => readNoFollowSync(at.file)).toThrow(expect.objectContaining(REFUSED_LINK));
    expect(opened).toHaveLength(1);
    expect(closed).toEqual(opened);
  });

  it('the synchronous open refuses a link gone again by the second look', ({ skip }) => {
    if (symlinkCapability() === null) skip(SKIP_NO_LINKS);
    const at = planted();
    const closed = closings();
    afterFirstSync('lstatSync', at.file, () => swapForLink(at));
    const opened = afterFirstSync('openSync', at.file, () => {
      nodeFs.unlinkSync(at.file);
      nodeFs.writeFileSync(at.file, 'notes');
    });
    expect(() => readNoFollowSync(at.file)).toThrow(expect.objectContaining({ code: 'EBUSY', path: at.file }));
    expect(closed).toContain(opened[0]);
  });

  it('another file at the name by the second look is refused', async () => {
    const at = planted();
    const real = nodeFs.promises.lstat.bind(nodeFs.promises) as (path: string, options: unknown) => Promise<unknown>;
    let looks = 0;
    // The second look sees another file: replacing an open file for real is not something Windows allows.
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation((async (path: string, options: unknown) => {
      looks += 1;
      return await real(looks === 2 ? at.secret : path, options);
    }) as never);
    expect(await refusalOf(readRegularFile(at.file))).toMatchObject({ code: 'EBUSY', path: at.file });
    expect(looks).toBe(2);
  });

  // What Node answers on Windows with libuv before 1.51: a file's own id must not refuse it.
  it('a path whose device comes as the whole 64-bit volume serial is still the open file', async () => {
    const at = planted();
    const real = nodeFs.promises.lstat.bind(nodeFs.promises) as (path: string, options: unknown) => Promise<{ dev: bigint }>;
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation((async (path: string, options: unknown) => {
      const stats = await real(path, options);
      stats.dev |= 0x1234_5678n << 32n;
      return stats;
    }) as never);
    expect((await readRegularFile(at.file)).toString()).toBe('notes');
  });
});
