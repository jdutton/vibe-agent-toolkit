/**
 * Which blobs are Git LFS pointers and whether each is pulled, over scripted git answers and files:
 * git-lfs's pointer grammar case by case, and each way git or the OS can leave the question open.
 * The same pass over a real repository is `integration/git-tree-key-lfs.integration.test.ts`.
 */

import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { GIT_FAILED_CODE, GIT_SNAPSHOT_INDEX_HIDES_CODE, GIT_SNAPSHOT_UNREADABLE_CODE, gitSnapshotFailureOf } from '../src/git-no-answer.js';
import { lstatSync, readFileSync } from '../src/io/fs/primitives.js';
import { lfsFilterConfigured, lfsMembersOf, readLfsState } from '../src/io/git/git-lfs.js';
import { type GitBytesRunResult, runGitBytes } from '../src/io/git/git-run.js';
import type { GitSnapshotEntry, GitTreeKeyFailure } from '../src/io/git/git-snapshot.js';

vi.mock('../src/io/git/git-run.js', async (original) => ({ ...(await original<Record<string, unknown>>()), runGitBytes: vi.fn() }));
vi.mock('../src/io/fs/primitives.js', async (original) => ({ ...(await original<Record<string, unknown>>()), lstatSync: vi.fn(), readFileSync: vi.fn() }));

const ROOT = '/repo';
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_C = 'c'.repeat(64);
const V1 = 'version https://git-lfs.github.com/spec/v1';
/** The pointer git-lfs writes for HEX_C at 3,000 bytes: its canonical encoding. */
const CANONICAL = `${V1}\noid sha256:${HEX_C}\nsize 3000\n`;
const EXTENDED = `${V1}\next-0-foo sha256:${HEX_A}\noid sha256:${HEX_C}\nsize 3000\n`;

/** What `disk` says of a directory. */
const DIRECTORY = 'a directory';

/** One tracked file: its blob, what the disk holds (the blob, unless said), and whether git gives it `filter=lfs`. */
interface Tracked {
  readonly blob: string;
  readonly disk?: string | Error;
  readonly filter?: string;
}

let tree: Map<string, Tracked>;
/** What git is made to answer instead, by its subcommand and first flag. */
let instead: Map<string, Buffer | 'fails'>;
let commands: string[];

const oidOf = (blob: string): string => createHash('sha256').update(blob).digest('hex').slice(0, 40);
const answered = (stdout: Buffer): GitBytesRunResult => ({ ok: true, status: 0, stdout, stderr: '' });
const failed = (status: number, stderr: string): GitBytesRunResult => ({ ok: false, status, stdout: Buffer.alloc(0), stderr });
const errno = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code });

/** What git answers about `asked` for one command of the pass. */
function gitAnswer(command: string, asked: readonly string[]): Buffer {
  const blobs = new Map([...tree.values()].map(({ blob }) => [oidOf(blob), blob]));
  const sized = (oid: string): string => `${oid} blob ${Buffer.byteLength(blobs.get(oid) ?? '')}\n`;
  if (command === 'check-attr --stdin') return Buffer.from(asked.map((path) => `${path}\0filter\0${tree.get(path)?.filter ?? 'lfs'}\0`).join(''));
  if (command === 'cat-file --batch-check') return Buffer.from(asked.map(sized).join(''));
  return Buffer.from(asked.map((oid) => `${sized(oid)}${blobs.get(oid) ?? ''}\n`).join(''));
}

beforeEach(() => {
  tree = new Map();
  instead = new Map();
  commands = [];
  vi.mocked(runGitBytes).mockImplementation((args, options) => {
    const command = args.slice(0, 2).join(' ');
    commands.push(command);
    const given = instead.get(command);
    if (given === 'fails') return failed(128, `fatal: ${command} refused`);
    return answered(given ?? gitAnswer(command, String(options?.input).split(/[\0\n]/u).filter((line) => line !== '')));
  });
  const onDisk = (path: unknown): string => {
    const file = tree.get(String(path).slice(ROOT.length + 1));
    const disk = file?.disk ?? file?.blob ?? errno('ENOENT');
    if (disk instanceof Error) throw disk;
    return disk;
  };
  // `lstatSync` answers by its options, which no one signature of a mock can say.
  (vi.mocked(lstatSync) as unknown as Mock).mockImplementation((path: unknown) => {
    const disk = onDisk(path);
    return { isFile: () => disk !== DIRECTORY, size: Buffer.byteLength(disk) };
  });
  vi.mocked(readFileSync).mockImplementation(((path: unknown) => Buffer.from(onDisk(path))) as unknown as typeof readFileSync);
});

/** The pass over `files`. */
function read(files: Readonly<Record<string, Tracked>>): ReturnType<typeof readLfsState> {
  tree = new Map(Object.entries(files));
  return readLfsState(ROOT, [...tree].map(([gitPath, { blob }]) => entry(gitPath, { oid: oidOf(blob) })));
}

const entry = (gitPath: string, given: Partial<GitSnapshotEntry> = {}): GitSnapshotEntry =>
  ({ gitPath, absolutePath: `${ROOT}/${gitPath}`, mode: '100644', oid: '', ...given }) as GitSnapshotEntry;

/** The one pointer of a tree of one file, or `undefined` when its blob is no pointer. */
function pointerOf(file: Tracked): { lfsOid: string; pulled: boolean; extended: boolean } | undefined {
  const state = read({ 'a.bin': file });
  if (!state.ok) throw new Error(`no answer: ${state.kind}`);
  expect([state.undecidable, state.unread]).toEqual([[], []]);
  expect(state.pointers.length).toBeLessThanOrEqual(1);
  return state.pointers[0];
}

describe('a blob git-lfs reads as a pointer', () => {
  /** Each pointer as committed, and the canonical encoding smudge writes for it. */
  const READ_AS_POINTERS = [
    ['the canonical three lines', CANONICAL, CANONICAL, false],
    ['CRLF line ends', CANONICAL.replaceAll('\n', '\r\n'), CANONICAL, false],
    ['a blank line', CANONICAL.replace('\noid', '\n\noid'), CANONICAL, false],
    ['an ext- extension line', EXTENDED, EXTENDED, true],
    [
      'two ext- lines out of priority order',
      `${V1}\next-1-bar sha256:${HEX_B}\next-0-foo sha256:${HEX_A}\noid sha256:${HEX_C}\nsize 3000\n`,
      `${V1}\next-0-foo sha256:${HEX_A}\next-1-bar sha256:${HEX_B}\noid sha256:${HEX_C}\nsize 3000\n`,
      true,
    ],
    ['the pre-release hawser version', `version https://hawser.github.com/spec/v1\noid sha256:${HEX_C}\nsize 3000\n`, CANONICAL, false],
    ['the alpha git-media version', `version http://git-media.io/v/2\noid sha256:${HEX_C}\nsize 3000\n`, CANONICAL, false],
    ['an ext- key that only starts as one', EXTENDED.replace('ext-0-foo', 'ext-0-foo.bar'), EXTENDED.replace('ext-0-foo', 'ext-0-foo.bar'), true],
    ['a trailing NEL, which Go\'s TrimSpace drops', `${CANONICAL}\u0085`, CANONICAL, false],
  ] as const;

  it.each(READ_AS_POINTERS)('%s: not pulled while the disk holds it or its canonical encoding, pulled once it holds anything else', (_what, blob, canonical, extended) => {
    expect(pointerOf({ blob })).toMatchObject({ lfsOid: HEX_C, pulled: false, extended });
    expect(pointerOf({ blob, disk: canonical })).toMatchObject({ pulled: false });
    // As long as the pointer itself, so only the bytes can tell.
    expect(pointerOf({ blob, disk: 'y'.repeat(Buffer.byteLength(blob)) })).toMatchObject({ pulled: true });
    expect(pointerOf({ blob, disk: blob.replace(HEX_C, HEX_A) }), 'a pointer naming other content').toMatchObject({ pulled: true });
  });

  it.each([
    ['a signed size', 'size +3000'],
    ['a negative zero', 'size -0'],
  ])('%s, as ParseInt takes it', (_what, size) => {
    expect(pointerOf({ blob: CANONICAL.replace('size 3000', size) })).toMatchObject({ lfsOid: HEX_C, pulled: false });
  });

  it('is up to 1,023 bytes; at 1,024 it is an ordinary file whose bytes are never asked for', () => {
    expect(pointerOf({ blob: CANONICAL.padEnd(1023, '\n') })).toMatchObject({ lfsOid: HEX_C });
    commands = [];
    expect(pointerOf({ blob: CANONICAL.padEnd(1024, '\n') })).toBeUndefined();
    expect(commands).toEqual(['check-attr --stdin', 'cat-file --batch-check']);
  });

  it('has its file read up to 2,047 bytes; at 2,048 the file is pulled without a read', () => {
    expect(pointerOf({ blob: CANONICAL, disk: CANONICAL.padEnd(2047, '\n') })).toMatchObject({ pulled: false });
    expect(readFileSync).toHaveBeenCalledTimes(1);
    expect(pointerOf({ blob: CANONICAL, disk: CANONICAL.padEnd(2048, '\n') })).toMatchObject({ pulled: true });
    expect(readFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('a blob git-lfs does not read as a pointer is an ordinary file', () => {
  it.each([
    ['no pointer line at all', 'just some small text\n'],
    ['an oid that is not hex', `${V1}\noid sha256:not-hex\nsize 3000\n`],
    ['no size', `${V1}\noid sha256:${HEX_C}\n`],
    ['a negative size', `${V1}\noid sha256:${HEX_C}\nsize -1\n`],
    ['a size that is no number', `${V1}\noid sha256:${HEX_C}\nsize 3e3\n`],
    ['a size past 2^53, which git-lfs would read', `${V1}\noid sha256:${HEX_C}\nsize 9007199254740993\n`],
    ['an extension key with no name', EXTENDED.replace('ext-0-foo', 'ext-0-')],
    ['an extension key that does not start as one', EXTENDED.replace('ext-0-foo', 'x-ext-0-foo')],
    ['an unknown version', `version https://git-lfs.example.test/v9\noid sha256:${HEX_C}\nsize 3000\n`],
    ['its lines out of order', `${V1}\nsize 3000\noid sha256:${HEX_C}\n`],
    ['two extensions of one priority', `${V1}\next-0-a sha256:${HEX_A}\next-0-b sha256:${HEX_B}\noid sha256:${HEX_C}\nsize 3000\n`],
    ['an extension with no oid', `${V1}\next-0-a none\noid sha256:${HEX_C}\nsize 3000\n`],
    ['a line past size', `${CANONICAL}extra line\n`],
    ['a byte order mark before the version line (Go\'s TrimSpace keeps it)', `\uFEFF${CANONICAL}`],
  ])('%s', (_what, blob) => {
    expect(pointerOf({ blob })).toBeUndefined();
  });

});

describe('what is asked of git', () => {
  it('is nothing without a member, and no blob without a file under the filter', () => {
    expect(readLfsState(ROOT, [])).toMatchObject({ ok: true, pointers: [] });
    expect(commands).toEqual([]);
    expect(read({ 'a.md': { blob: CANONICAL, filter: 'unspecified' } })).toMatchObject({ ok: true, pointers: [] });
    expect(commands).toEqual(['check-attr --stdin']);
  });

  it('is one of each command, however many files and however many share a blob', () => {
    const state = read({ 'a.bin': { blob: CANONICAL }, 'b.bin': { blob: CANONICAL }, 'c.bin': { blob: EXTENDED } });
    expect(state).toMatchObject({ ok: true, pointers: [{ gitPath: 'a.bin' }, { gitPath: 'b.bin' }, { gitPath: 'c.bin' }] });
    expect(commands).toEqual(['check-attr --stdin', 'cat-file --batch-check', 'cat-file --batch']);
  });

  it('is of regular files on disk only', () => {
    const regular = [entry('a'), entry('b', { mode: '100755' })];
    const others = [entry('link', { mode: '120000' }), entry('sub', { mode: '160000' }), entry('sparse')];
    expect(lfsMembersOf([...regular, ...others], new Set([`${ROOT}/sparse`]))).toEqual(regular);
  });
});

describe('a file the disk does not settle', () => {
  it('is undecidable when absent or no regular file, by path', () => {
    const state = read({ 'b.bin': { blob: CANONICAL, disk: errno('ENOENT') }, 'a.bin': { blob: CANONICAL, disk: DIRECTORY } });
    expect(state).toEqual({ ok: true, pointers: [], unread: [], undecidable: ['a.bin', 'b.bin'] });
  });

  it('is unread when the OS refuses it, with the errno and what was refused', () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw errno('EIO');
    });
    const state = read({ 'b.bin': { blob: CANONICAL }, 'a.bin': { blob: CANONICAL, disk: errno('EACCES') } });
    expect(state).toEqual({
      ok: true,
      pointers: [],
      undecidable: [],
      unread: [{ gitPath: 'a.bin', operation: 'lstat', errno: 'EACCES' }, { gitPath: 'b.bin', operation: 'read', errno: 'EIO' }],
    });
  });

  it('is a defect, thrown as it is, when the failure is not the file system\'s', () => {
    const defect = new TypeError('not a refusal');
    expect(() => read({ 'a.bin': { blob: CANONICAL, disk: defect } })).toThrow(defect);
  });

  it('is named with its remedy in what the user is told', () => {
    const at = { ok: false, cwd: ROOT, repositoryRoot: ROOT } as const;
    const undecidable = gitSnapshotFailureOf({ ...at, kind: 'lfs-undecidable', undecidable: ['"a.bin"'], undecidableCount: 3 });
    expect(undecidable.code).toBe(GIT_SNAPSHOT_INDEX_HIDES_CODE);
    expect(undecidable.reason).toMatch(/^3 Git LFS file\(s\).*"a\.bin" and 2 more.*git lfs pull/u);
    const unread = gitSnapshotFailureOf({ ...at, kind: 'lfs-file-unread', path: '"a.bin"', operation: 'read', errno: 'EACCES', unreadCount: 2 });
    expect(unread.code).toBe(GIT_SNAPSHOT_UNREADABLE_CODE);
    expect(unread.reason).toMatch(/read the Git LFS file "a\.bin" \(and 1 more\).*EACCES/u);
    expect(unread.reason).not.toContain('git lfs pull');
  });
});

/** Why a pass over one pointer has no answer, and what the user is told of it. */
function refusal(): { kind: string; code: string; reason: string } {
  const state = read({ 'a.bin': { blob: CANONICAL } });
  if (state.ok) throw new Error('the pass answered');
  return { kind: state.kind, ...gitSnapshotFailureOf({ ...state, cwd: ROOT, repositoryRoot: ROOT } as GitTreeKeyFailure) };
}

describe('a git that does not answer', () => {
  const COMMANDS = ['check-attr --stdin', 'cat-file --batch-check', 'cat-file --batch'];

  it.each(COMMANDS)('fails the pass when git %s fails, with git\'s words', (command) => {
    instead.set(command, 'fails');
    expect(refusal()).toMatchObject({ kind: 'lfs-unlisted', code: GIT_FAILED_CODE, reason: expect.stringContaining(`fatal: ${command} refused`) });
  });

  it.each(COMMANDS.flatMap((command) => [[command, 'nothing', ''], [command, 'what cannot be read', 'cut off']] as const))(
    'fails the pass when git %s answers %s',
    (command, _what, stdout) => {
      instead.set(command, Buffer.from(stdout));
      expect(refusal()).toMatchObject({ kind: 'lfs-unreadable', code: GIT_FAILED_CODE });
    },
  );
});

describe('whether the filter is configured', () => {
  it.each([
    ['is yes when git lists a key', answered(Buffer.from('filter.lfs.clean x')), { ok: true, configured: true }],
    ['is no on git\'s "no such key"', failed(1, ''), { ok: true, configured: false }],
    ['is not known on any other failure', failed(3, 'bad config'), { ok: false, kind: 'lfs-unlisted', command: 'git config' }],
    ['is not known when git did not run', { ...failed(1, ''), error: errno('ENOENT') } as GitBytesRunResult, { ok: false, kind: 'lfs-unlisted' }],
  ])('%s', (_what, attempt, expected) => {
    vi.mocked(runGitBytes).mockReturnValue(attempt);
    expect(lfsFilterConfigured(ROOT)).toMatchObject(expected);
  });
});
