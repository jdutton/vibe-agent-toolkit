/**
 * The crawl and the text reads go through the fs primitives: a crawl gives its base as the root its
 * io is classified against, so every listing it makes is counted, in the root, and none is
 * unintended; a text read counts its open, its one `fstat` and the bytes it read.
 */

import { writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { crawlDirectorySync } from '../src/io/fs/file-crawler.js';
import { fileContentHash } from '../src/io/fs/file-hash.js';
import { readDecodableBytes, readTextContent, readTextContentSync } from '../src/io/fs/text-file.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { safePath } from '../src/path-core.js';
import { hostileTreePerTest } from '../src/testing/hostile-tree.js';
import { __resetWorkCountersForTest } from '../src/work-counter-dump.js';
import { readIoIntent } from '../src/work-counters.js';

import { type IoDelta, ioDeltaOf } from './helpers/io-delta.js';

/** The io counters that moved while a run ran, with how much. */
type Moved = IoDelta;

/** The sum of the moved counters that count an operation (every `io.fs.*` but the byte counts). */
function operationsIn(moved: Moved): number {
  return Object.entries(moved)
    .filter(([counter]) => counter.startsWith('io.fs.') && !counter.endsWith('Bytes'))
    .reduce((sum, [, count]) => sum + count, 0);
}

/** The moved `io.place.*` counters. */
function placesIn(moved: Moved): Moved {
  return Object.fromEntries(Object.entries(moved).filter(([counter]) => counter.startsWith('io.place.')));
}

describe('crawlDirectory classifies its io against its base', () => {
  const hostile = hostileTreePerTest('io-place-crawl');
  beforeEach(() => {
    hostile.plant();
    __resetWorkCountersForTest();
  });
  afterEach(() => {
    hostile.clear();
  });

  it('lists each directory once, every operation in the root, none unintended', async () => {
    const tree = hostile.tree();
    const directories = [
      tree.root,
      tree.member,
      safePath.join(tree.root, 'nested'),
      safePath.join(tree.root, 'nested', 'deep'),
      tree.dotdotNamed,
      ...(tree.unreadable === null ? [] : [tree.unreadable]),
      ...(tree.longPath === null ? [] : [tree.longPath]),
    ];

    const moved = await ioDeltaOf(() =>
      crawlDirectorySync({
        baseDir: tree.root,
        exclude: [],
        respectGitignore: false,
        unreadable: { degrade: () => undefined },
        outputs: [],
      }),
    );

    expect(moved['io.fs.readdir']).toBe(directories.length);
    expect(placesIn(moved)).toEqual({ 'io.place.root': operationsIn(moved) });
    expect(readIoIntent()).toEqual({});
  });
});

describe('the text reads count through the counted reader', () => {
  const hostile = hostileTreePerTest('io-place-read');
  const TEXT = 'counted bytes\n';
  let file = '';
  let root = '';
  beforeEach(() => {
    hostile.plant();
    root = hostile.tree().member;
    file = safePath.join(root, 'counted.txt');
    writeFileSync(file, TEXT);
    __resetWorkCountersForTest();
  });
  afterEach(() => {
    hostile.clear();
  });

  /** One open, one `fstat`, the file's bytes read, all in the root. */
  const READ_WHOLE: Moved = { 'io.fs.open': 1, 'io.fs.stat': 1, 'io.fs.readBytes': Buffer.byteLength(TEXT) };

  it.each<[string, () => unknown]>([
    ['readTextContent', () => readTextContent(file)],
    ['readTextContentSync', () => readTextContentSync(file)],
    ['readDecodableBytes', () => readDecodableBytes(file, () => undefined)],
  ])('%s', async (_name, read) => {
    const moved = await withGivenRoot(root, () => ioDeltaOf(read));

    expect(moved).toMatchObject(READ_WHOLE);
    expect(moved['io.fs.reads']).toBeGreaterThanOrEqual(1);
    expect(placesIn(moved)).toEqual({ 'io.place.root': operationsIn(moved) });
  });

  it('fileContentHash counts one whole-file read of the file\'s bytes', async () => {
    const moved = await withGivenRoot(root, () => ioDeltaOf(() => fileContentHash(file)));

    expect(moved).toEqual({ 'io.fs.reads': 1, 'io.fs.readBytes': Buffer.byteLength(TEXT), 'io.place.root': 1 });
  });
});
