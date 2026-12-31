/**
 * A collapsed `ls-files --others --directory` entry is looked at once: the `lstat` that rules out a
 * symbolic link also says what the entry is and when it was modified, and its realization is built
 * from that one look.
 *
 * The modification times are planted, so a row that lost its `mtime` (or read another one) differs
 * from the file's. A look the filesystem would not answer settles nothing: that entry is looked at
 * again when it is realized.
 */
import nodeFs, { rmSync, utimesSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { NO_GIT_MEMBERS, RunContentCache } from '../../src/projection/content-cache.js';
import { DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor } from '../../src/projection/contributors/filesystem-extent.js';
import { type CrawlSource, type EnumeratedPath, GitCrawlSource } from '../../src/projection/crawl-source.js';
import { ProjectionBuilder } from '../../src/projection/projection.js';
import { collectRealization } from '../../src/projection/realizations.js';
import type { ResourceRealizationRow } from '../../src/schemas/projection-resources.js';
import { createCommittedRepo, writeFileIn } from '../test-helpers.js';

const IGNORED_FILE = 'debug.log';
const IGNORED_DIR = 'build';
const UNTRACKED_DIR = 'fresh';
const EMPTY_DIR = 'empty';
/** Beneath {@link IGNORED_DIR}: a walk finds it, so nothing is known about it until it is realized. */
const WALKED_FILE = 'build/out.md';
/** Each planted modification time, distinct from any the fixture's own writes leave. */
const PLANTED_MTIME = new Date('2001-02-03T04:05:06.000Z');

const COLLAPSED: readonly (readonly [string, 'file' | 'directory'])[] = [
  [IGNORED_FILE, 'file'],
  [IGNORED_DIR, 'directory'],
  [UNTRACKED_DIR, 'directory'],
  [EMPTY_DIR, 'directory'],
];

let root: string;

beforeAll(() => {
  root = createCommittedRepo('vat-collapsed-look-', { files: { 'docs/a.md': '# a\n' }, gitignore: `${IGNORED_DIR}/\n*.log\n` });
  writeFileIn(root, IGNORED_FILE, 'log\n');
  writeFileIn(root, WALKED_FILE, '# out\n');
  writeFileIn(root, `${UNTRACKED_DIR}/new.md`, '# new\n');
  mkdirSyncReal(safePath.join(root, EMPTY_DIR));
  for (const [path] of [...COLLAPSED, [WALKED_FILE]]) utimesSync(safePath.join(root, path), PLANTED_MTIME, PLANTED_MTIME);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The git crawl's entry for one path. */
function entryFor(enumerated: readonly EnumeratedPath[], relativePath: string): EnumeratedPath {
  const absolutePath = safePath.resolve(root, relativePath);
  const entry = enumerated.find((found) => found.absolutePath === absolutePath);
  if (entry === undefined) throw new Error(`the crawl did not enumerate ${relativePath}`);
  return entry;
}

/** One entry's realization, from what the crawl knew of it and with no content read. */
function realize({ absolutePath, shape }: EnumeratedPath): Promise<ResourceRealizationRow> {
  return collectRealization(absolutePath, 'res-0000', {
    root,
    extentId: 'ctx-filesystem',
    contentCache: null,
    contentDemand: 'deferred',
    ...(shape !== null && { observedShape: shape }),
  });
}

/**
 * Count every `lstatSync` made through the io module, by path.
 *
 * @param refusal - What the first look at {@link IGNORED_FILE} throws, if anything
 * @returns The count so far for a root-relative path
 */
function countLstats(refusal?: Error): (relativePath: string) => number {
  const refused = safePath.resolve(root, IGNORED_FILE);
  const real = nodeFs.lstatSync;
  const calls = new Map<string, number>();
  vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((path: string, options?: object) => {
    const count = (calls.get(path) ?? 0) + 1;
    calls.set(path, count);
    if (path === refused && count === 1 && refusal !== undefined) throw refusal;
    return real(path, options);
  }) as typeof nodeFs.lstatSync);
  return (relativePath) => calls.get(safePath.resolve(root, relativePath)) ?? 0;
}

describe('a collapsed untracked entry is looked at once', () => {
  let enumerated: readonly EnumeratedPath[];
  /** The looks the crawl itself made, by path. */
  const lookedAt = new Map<string, number>();

  beforeAll(async () => {
    const lstats = countLstats();
    enumerated = await new GitCrawlSource(root, []).enumerate();
    for (const [path] of COLLAPSED) lookedAt.set(path, lstats(path));
    vi.restoreAllMocks();
  });

  it.each(COLLAPSED)('%s: a %s realized from the look that listed it, its mtime included', async (path, kind) => {
    const lstats = countLstats();
    __resetWorkCountersForTest();

    const row = await realize(entryFor(enumerated, path));

    expect(lstats(path), 'the realization looks at nothing again').toBe(0);
    expect(readWorkCounters()['fs.lstat']).toBe(0);
    expect(row).toMatchObject({ exists: true, isDirectory: kind === 'directory', isSymlink: false, symlinkResolves: null });
    expect(row.mtime).toEqual(PLANTED_MTIME);
  });

  // Not the ignored directory: the walk that descends into it looks at it too.
  it.each([[IGNORED_FILE], [UNTRACKED_DIR], [EMPTY_DIR]])('%s: the crawl looks once', (path) => {
    expect(lookedAt.get(path)).toBe(1);
  });

  it('looks at a path a walk found when it is realized, since nothing looked before', async () => {
    const entry = entryFor(enumerated, WALKED_FILE);
    const lstats = countLstats();

    const row = await realize(entry);

    expect(entry.shape).toBeNull();
    expect(lstats(WALKED_FILE)).toBe(1);
    expect(row.mtime).toEqual(PLANTED_MTIME);
  });
});

describe('a look the filesystem would not answer', () => {
  it('keeps the entry a member and looks at it again', async () => {
    const lstats = countLstats(Object.assign(new Error('EACCES: refused'), { code: 'EACCES' }));

    const entry = entryFor(await new GitCrawlSource(root, []).enumerate(), IGNORED_FILE);
    const row = await realize(entry);

    expect(entry.shape).toBeNull();
    expect(lstats(IGNORED_FILE)).toBe(2);
    expect(row.exists).toBe(true);
    expect(row.mtime).toEqual(PLANTED_MTIME);
  });

  it('rethrows an error that is no filesystem fault', async () => {
    const bug = new TypeError('not a filesystem answer');
    countLstats(bug);

    await expect(new GitCrawlSource(root, []).enumerate()).rejects.toBe(bug);
  });
});

describe('the filesystem extent', () => {
  it('builds a row from the look its source carries, mtime included', async () => {
    // A time the file on disk does not have: only the carried look can put it in the row.
    const carried = new Date('1999-12-31T23:59:59.000Z');
    const absolutePath = safePath.resolve(root, IGNORED_FILE);
    const source: CrawlSource = {
      kind: 'git',
      enumerate: () => Promise.resolve([{ absolutePath, place: 'look' as const, shape: { shape: 'file', mtime: carried } }]),
      unlistable: [],
      symlinks: [],
    };
    const base = new ProjectionBuilder({ root, contentCache: new RunContentCache(NO_GIT_MEMBERS) }).base();

    const { realizations } = await new FilesystemExtentContributor(() => source, DEFAULT_CONTENT_DEMAND).contribute(base, null);

    expect(realizations.map((row) => [row.path, row.mtime])).toEqual([[IGNORED_FILE, carried]]);
  });
});
