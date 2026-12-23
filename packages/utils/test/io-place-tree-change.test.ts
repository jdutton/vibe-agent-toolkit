/**
 * The tree-change writes and the archive extraction count their io through the fs primitives: a
 * copy counts one write per file and the bytes it wrote, an extraction one chmod per file, every
 * operation classified against the root the call was given (never unintended, never unclassified),
 * and the one create-and-fill a file goes through closes the file whatever its write did.
 */
import nodeFs from 'node:fs';

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { extractArchive } from '../src/io/archive/archive.js';
import { createSymlink, symlinkCapability } from '../src/io/fs/symlink.js';
import { copyTree } from '../src/io/fs/tree-change/copy-tree.js';
import { createFileUnder, renameFileAtomic, renameFileAtomicAs } from '../src/io/fs/tree-change/files.js';
import type { IoPurpose } from '../src/io/place/purposes.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { safePath } from '../src/path-core.js';
import { tarFixture } from '../src/testing/archive-fixtures.js';
import { setupAsyncTempDirSuite } from '../src/testing/temp-dir.js';
import type { IoCounter } from '../src/work-counters.js';

import { type IoDelta, ioDeltaOf, useCountedTempSuite } from './helpers/io-delta.js';

const suite = setupAsyncTempDirSuite('io-place-tree-change');

/** The places no operation of a given-root call may land in: outside, by accident, or nowhere. */
const STRAYS: readonly IoCounter[] = ['io.place.unintended', 'io.place.unclassified', 'io.place.host', 'io.place.purposeMismatch'];

/** Every operation counted, and every one of them counted at the root. */
function expectAllAtRoot(delta: IoDelta): void {
  for (const stray of STRAYS) expect(delta[stray] ?? 0, stray).toBe(0);
  const places = Object.entries(delta).filter(([counter]) => counter.startsWith('io.place.'));
  expect(places.map(([counter]) => counter)).toEqual(['io.place.root']);
}

const FILES: Readonly<Record<string, string>> = { 'a.md': 'alpha', 'b.md': 'bravo!', 'sub/c.md': 'charlie, longer' };
const FILE_BYTES = Object.values(FILES).reduce((sum, text) => sum + Buffer.byteLength(text), 0);

describe('io counted by the tree-change writes', () => {
  let root = '';
  const at = (relative: string): string => safePath.join(root, relative);

  useCountedTempSuite(suite);
  beforeEach(() => {
    root = suite.getTempDir();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('copyTree of a 3-file tree counts one write per file and the bytes written, all at the root', async () => {
    await nodeFs.promises.mkdir(at('src/sub'), { recursive: true });
    for (const [relative, text] of Object.entries(FILES)) nodeFs.writeFileSync(at(`src/${relative}`), text);

    const delta = await ioDeltaOf(() => copyTree(at('src'), at('dest'), '', { links: 'preserve', side: 'source', onto: 'fresh' }));

    expect(delta['io.fs.writes']).toBe(3);
    expect(delta['io.fs.writtenBytes']).toBe(FILE_BYTES);
    expect(delta['io.fs.readBytes']).toBe(FILE_BYTES);
    expectAllAtRoot(delta);
    expect(nodeFs.readFileSync(at('dest/sub/c.md'), 'utf-8')).toBe(FILES['sub/c.md']);
  });

  it('renameFileAtomicAs takes a stated purpose only: with none there is renameFileAtomic', () => {
    expectTypeOf(renameFileAtomicAs).parameter(0).toEqualTypeOf<IoPurpose>();
  });

  it('renameFileAtomicAs counts one rename at the place its purpose states; renameFileAtomic is the same with none', async () => {
    await nodeFs.promises.mkdir(at('src'));
    nodeFs.writeFileSync(at('one.tmp'), 'one');
    const outsideTheRoot = (run: () => unknown): Promise<IoDelta> => withGivenRoot(at('src'), () => ioDeltaOf(run));

    expect(await outsideTheRoot(() => renameFileAtomicAs('vatState', at('one.tmp'), at('two.tmp')))).toEqual({ 'io.fs.rename': 1, 'io.place.vatState': 1 });
    expect(await outsideTheRoot(() => renameFileAtomic(at('two.tmp'), at('three.tmp')))).toEqual({ 'io.fs.rename': 1, 'io.place.vatState': 1, 'io.place.unintended': 1 });
    expect(nodeFs.readFileSync(at('three.tmp'), 'utf-8')).toBe('one');
  });

  it('copyTree of a preserved link reads the link under the source root, never as unintended under the copy', async ({ skip }) => {
    await nodeFs.promises.mkdir(at('src'));
    nodeFs.writeFileSync(at('src/a.md'), 'alpha');
    createSymlink(symlinkCapability() ?? skip(), 'a.md', at('src/to-a'), 'file');

    const delta = await ioDeltaOf(() => copyTree(at('src'), at('dest'), '', { links: 'preserve', side: 'source', onto: 'fresh' }));

    // The visitor's own readlink, and the walk's that types the copy.
    expect(delta['io.fs.readlink']).toBe(2);
    expect(delta['io.fs.symlink']).toBe(1);
    expectAllAtRoot(delta);
  });

  it('copyTree from a source named by a link makes no realpath of it before the walk reads its chain', async ({ skip }) => {
    await nodeFs.promises.mkdir(at('src'));
    nodeFs.writeFileSync(at('src/a.md'), 'alpha');
    createSymlink(symlinkCapability() ?? skip(), at('src'), at('src-link'), 'dir');
    const link = at('src-link');
    const onLink = (call: readonly unknown[]): boolean => typeof call[0] === 'string' && safePath.resolve(call[0]).startsWith(link);
    // The default object, as every primitive and counting reach it: a call through it is a call made.
    // eslint-disable-next-line local/no-fs-realpathSync -- a test double must name the function it intercepts; it never resolves a path through it
    const realpaths = [vi.spyOn(nodeFs.realpathSync, 'native'), vi.spyOn(nodeFs.promises, 'realpath')];
    const lstats = [vi.spyOn(nodeFs, 'lstatSync'), vi.spyOn(nodeFs.promises, 'lstat')];

    await copyTree(link, at('dest'), '', { links: 'preserve', side: 'source', onto: 'fresh' });

    const ordersOf = (spies: typeof realpaths | typeof lstats): number[] =>
      spies.flatMap((spy) => spy.mock.calls.flatMap((call, index) => (onLink(call) ? [spy.mock.invocationCallOrder[index] ?? 0] : [])));
    const firstRead = Math.min(...ordersOf(lstats));
    expect(firstRead, 'the walk read the link').toBeLessThan(Infinity);
    expect(ordersOf(realpaths).filter((order) => order < firstRead), 'a realpath of the link before its chain was read').toEqual([]);
  });

  it('extracting the fixture tarball counts one chmod and one write per file, all at the root', async () => {
    const tarball = tarFixture([
      { name: 'skill/', kind: 'directory' },
      { name: 'skill/SKILL.md', data: '# skill\n' },
      { name: 'skill/run.sh', data: 'echo\n', mode: 0o755 },
    ]);
    await nodeFs.promises.mkdir(at('into'));

    const delta = await ioDeltaOf(() => extractArchive({ bytes: tarball, label: 'fixture.tar' }, at('into'), { format: 'tar', limits: { maxEntries: 10, maxBytes: 4096 } }));

    expect(delta['io.fs.chmod']).toBe(2);
    expect(delta['io.fs.writes']).toBe(2);
    expect(delta['io.fs.writtenBytes']).toBe('# skill\n'.length + 'echo\n'.length);
    expectAllAtRoot(delta);
  });

  it('createFileUnder asks the created mode only of a mode that depends on it', async () => {
    const fixed = await ioDeltaOf(() => createFileUnder(root, 'fixed.md', 'x', { mode: 0o600, existing: 'refuse', writing: 'a file' }));
    const derived = await ioDeltaOf(() => createFileUnder(root, 'derived.md', 'x', { mode: (created) => created & 0o600, existing: 'refuse', writing: 'a file' }));

    expect(fixed['io.fs.stat'] ?? 0).toBe(0);
    expect(derived['io.fs.stat']).toBe(1);
    // Windows keeps only the read-only bit, so a writable file reports 0o666 there.
    expect(nodeFs.statSync(at('fixed.md')).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    expectAllAtRoot(derived);
  });

  it('createFileUnder closes the file when its write is refused, and throws the refusal', async () => {
    const refusal = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const close = vi.fn(async () => undefined);
    vi.spyOn(nodeFs.promises, 'open').mockResolvedValue({
      writeFile: () => Promise.reject(refusal),
      chmod: () => Promise.resolve(),
      stat: () => Promise.resolve({ mode: 0o100644 }),
      close,
    } as unknown as nodeFs.promises.FileHandle);

    await expect(createFileUnder(root, 'full.md', 'x', { mode: 0o644, existing: 'refuse', writing: 'a file' })).rejects.toBe(refusal);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
