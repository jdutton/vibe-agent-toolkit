/**
 * The archive primitives: the two libraries' in-memory parsers count nothing (they parse bytes they
 * are handed), and the one library call that reads the disk, a ZIP of a local folder, is counted
 * once at its edge: one listing and one read, in one place.
 */

import { writeFileSync } from 'node:fs';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ARCHIVE_LIMITS } from '../src/archive/limits.js';
import { emptyZip, tarParser, zipFromBuffer, zipOfLocalFolder } from '../src/io/archive/primitives.js';
import { readTar } from '../src/io/archive/tar-reader.js';
import { readZip, zipOfDirectory, zipOfEntries } from '../src/io/archive/zip-reader.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import { mkdirSyncReal } from '../src/io.js';
import { safePath } from '../src/path-core.js';
import { tarFixture, zipFixture } from '../src/testing/archive-fixtures.js';
import { setupSyncTempDirSuite } from '../src/testing/temp-dir.js';
import { readIoIntent, resetWorkCounterState } from '../src/work-counters.js';

import { ioDeltaSinceReset } from './helpers/io-delta.js';

const ENTRIES = [
  { name: 'pkg/', kind: 'directory' as const },
  { name: 'pkg/a.txt', data: 'alpha' },
  { name: 'pkg/b.txt', data: 'beta' },
];

/** The io.place.* counters that moved. */
function placesMoved(): string[] {
  return Object.keys(ioDeltaSinceReset()).filter((name) => name.startsWith('io.place.'));
}

/** A folder of two files under `tempDir`, one in a subdirectory, made before the counters are reset. */
function folder(tempDir: string): string {
  const dir = safePath.join(tempDir, 'tree');
  mkdirSyncReal(safePath.join(dir, 'sub'), { recursive: true });
  writeFileSync(safePath.join(dir, 'top.txt'), 'top');
  writeFileSync(safePath.join(dir, 'sub', 'deep.txt'), 'deep');
  resetWorkCounterState();
  return dir;
}

describe('io/archive primitives', () => {
  const suite = setupSyncTempDirSuite('io-archive-primitives');
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    resetWorkCounterState();
  });
  afterEach(() => {
    resetWorkCounterState();
  });

  describe('in memory, counting nothing', () => {
    it('tarParser parses a tarball from bytes and moves no io counter', () => {
      // Plain: the parser inflates nothing (the tar reader inflates the one gzip layer first).
      const bytes = tarFixture(ENTRIES, { gzip: false });
      resetWorkCounterState();

      const parser = tarParser({});
      parser.push(bytes);
      parser.end();
      const names: string[] = [];
      for (let event = parser.next(); event !== undefined; event = parser.next()) {
        if (event.type === 'entry') names.push(event.entry.path);
      }

      expect(names).toEqual(['pkg/', 'pkg/a.txt', 'pkg/b.txt']);
      expect(ioDeltaSinceReset()).toEqual({});
    });

    it('zipFromBuffer reads a ZIP from bytes and moves no io counter', () => {
      const bytes = zipFixture(ENTRIES);
      resetWorkCounterState();

      const entries = zipFromBuffer(bytes).getEntries();

      expect(entries.map((entry) => entry.entryName)).toEqual(['pkg/', 'pkg/a.txt', 'pkg/b.txt']);
      expect(entries[1]?.getData().toString('utf8')).toBe('alpha');
      expect(ioDeltaSinceReset()).toEqual({});
    });

    it('emptyZip builds a ZIP in memory and moves no io counter', () => {
      const zip = emptyZip();
      zip.addFile('one.txt', Buffer.from('1'));
      const bytes = zip.toBuffer();

      expect(zipFromBuffer(bytes).getEntries().map((entry) => entry.entryName)).toEqual(['one.txt']);
      expect(ioDeltaSinceReset()).toEqual({});
    });
  });

  describe('zipOfLocalFolder, counted once at its edge', () => {
    it('counts one listing and one read, in one place, however many files the folder holds', () => {
      const dir = folder(suite.getTempDir());

      const zip = zipOfLocalFolder(dir);

      expect(zip.getEntries().map((entry) => entry.entryName).sort((a, b) => a.localeCompare(b))).toEqual(['sub/', 'sub/deep.txt', 'top.txt']);
      expect(ioDeltaSinceReset()).toMatchObject({ 'io.fs.readdir': 1, 'io.fs.reads': 1 });
      expect(placesMoved()).toHaveLength(1);
    });

    it('classifies the folder against the given root: place root, no intent noted', () => {
      const dir = folder(suite.getTempDir());

      withGivenRoot(dir, () => zipOfLocalFolder(dir));

      expect(ioDeltaSinceReset()).toMatchObject({ 'io.fs.readdir': 1, 'io.fs.reads': 1 });
      // The root's own realpath also counts io.place.root; the operation adds no other place.
      expect(placesMoved()).toEqual(['io.place.root']);
      expect(readIoIntent()).toEqual({});
    });

    it('counts the call when the library throws: the edge was reached', () => {
      const missing = safePath.join(suite.getTempDir(), 'absent');
      resetWorkCounterState();

      expect(() => zipOfLocalFolder(missing)).toThrow();
      expect(ioDeltaSinceReset()).toMatchObject({ 'io.fs.readdir': 1, 'io.fs.reads': 1 });
      expect(placesMoved()).toHaveLength(1);
    });
  });
  describe('the readers and writers built on them', () => {
    it('readTar and readZip list an archive from bytes and move no io counter', () => {
      const tar = tarFixture(ENTRIES, { gzip: true });
      const zip = zipFixture(ENTRIES);
      resetWorkCounterState();

      expect(readTar(tar, 'fixture.tgz', ARCHIVE_LIMITS)).toHaveLength(3);
      expect(readZip(zip, 'fixture.zip', ARCHIVE_LIMITS)).toHaveLength(3);
      expect(zipOfEntries([{ place: 'one.txt', data: Buffer.from('1'), executable: false }]).length).toBeGreaterThan(0);
      expect(ioDeltaSinceReset()).toEqual({});
    });

    it('zipOfDirectory reads its folder through the edge: one listing, one read, one place', () => {
      const dir = folder(suite.getTempDir());

      zipOfDirectory(dir);

      expect(ioDeltaSinceReset()).toMatchObject({ 'io.fs.readdir': 1, 'io.fs.reads': 1 });
      expect(placesMoved()).toHaveLength(1);
    });
  });
});
