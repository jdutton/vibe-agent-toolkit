import nodeFs, { mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, MAX_DECODABLE_BYTES, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { ioMovedBy } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readContentWithKey } from '../src/content-key.js';
import { NO_GIT_MEMBERS, POPULATION_PARSE_LIMITS, RunContentCache, readKeyedContent } from '../src/projection/content-cache.js';
import { testDecision } from '../src/testing/test-content-key.js';

const DOC = 'doc.md';
const ORIGINAL = '# original\n';

let root: string;

/** The fixture document's absolute path. */
function docPath(): string {
  return safePath.join(root, DOC);
}

beforeEach(() => {
  root = toForwardSlash(mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-content-cache-')));
  writeFileSync(docPath(), ORIGINAL);
});

describe('RunContentCache', () => {
  it('reads a path once however many times it is asked for', async () => {
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    const first = await cache.read(testDecision(docPath(), 'markdown'));
    const second = await cache.read(testDecision(docPath(), 'markdown'));

    // Identity, not equality: a second read that produced an equal value would
    // still have traversed the file, which is the cost this exists to remove.
    expect(second).toBe(first);
    expect(cache.stats).toEqual({
      hits: 1,
      misses: 1,
      entries: 1,
      bytesHeld: Buffer.byteLength(ORIGINAL),
    });
  });

  it('serves the first read after the file changes, so one run sees one instant', async () => {
    const cache = new RunContentCache(NO_GIT_MEMBERS);
    const first = await cache.read(testDecision(docPath(), 'markdown'));
    writeFileSync(docPath(), '# rewritten mid-run\n');

    const later = await cache.read(testDecision(docPath(), 'markdown'));

    expect(later.content).toBe(ORIGINAL);
    expect(later.key).toBe(first.key);
    // And the rewrite really did land — otherwise this test would pass against a
    // cache that does nothing.
    expect((await readContentWithKey(testDecision(docPath(), 'markdown'), null)).key).not.toBe(first.key);
  });

  it('does not serve one parser kind the other one’s entry', async () => {
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    const asMarkdown = await cache.read(testDecision(docPath(), 'markdown'));
    const asHtml = await cache.read(testDecision(docPath(), 'html'));

    // Same bytes, two keys: `computeContentKey` mixes the parser kind into the
    // preimage, so a cache keyed on the path alone would hand one route the
    // other's key — a well-formed value with the wrong contents.
    expect(asHtml.key).not.toBe(asMarkdown.key);
    expect(asHtml.parserKind).toBe('html');
    expect(cache.stats.entries).toBe(2);
    expect(cache.stats.hits).toBe(0);
  });

  it('does not cache a failed read', async () => {
    const cache = new RunContentCache(NO_GIT_MEMBERS);
    const missing = safePath.join(root, 'absent.md');

    await expect(cache.read(testDecision(missing, 'markdown'))).rejects.toThrow();
    writeFileSync(missing, '# arrived late\n');

    // A throw is not a value. A negatively-cached miss would make a file that
    // appeared during the run permanently unreadable to it.
    expect((await cache.read(testDecision(missing, 'markdown'))).content).toBe('# arrived late\n');
  });

  it('reads a file once whether it is asked for through a link to the root or under its real path', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const link = `${root}-link`;
    createSymlink(cap, root, link, 'dir');
    const cache = new RunContentCache({ root: link, resolve: () => null });
    const linked = await cache.read(testDecision(safePath.join(link, DOC), 'markdown'));
    expect(await cache.read(testDecision(docPath(), 'markdown'))).toBe(linked);
    expect(cache.stats.misses).toBe(1);
  });

  it('keys a path outside its members\' root from disk without asking for the members', async () => {
    let asked = 0;
    const cache = new RunContentCache({
      root: safePath.join(root, 'project'),
      resolve: () => {
        asked += 1;
        return null;
      },
    });

    await cache.read(testDecision(docPath(), 'markdown'));
    expect(asked).toBe(0);
    expect(cache.stats.misses).toBe(1);

    // A sibling whose name only starts with the root's is outside it too.
    writeFileSync(safePath.join(root, 'project.md'), ORIGINAL);
    await cache.read(testDecision(safePath.join(root, 'project.md'), 'markdown'));
    expect(asked).toBe(0);

    // The control: a path inside the root asks, once, so the zeros above are the root's doing.
    mkdirSyncReal(safePath.join(root, 'project'));
    writeFileSync(safePath.join(root, 'project', DOC), ORIGINAL);
    await cache.read(testDecision(safePath.join(root, 'project', DOC), 'markdown'));
    await cache.read(testDecision(safePath.join(root, 'project', DOC), 'html'));
    expect(asked).toBe(1);
  });

  it('asks for its members once even when resolving them throws, and rethrows that failure', async () => {
    let asked = 0;
    const failure = new Error('the snapshot failed');
    const cache = new RunContentCache({
      root,
      resolve: () => {
        asked += 1;
        throw failure;
      },
    });

    await expect(cache.read(testDecision(docPath(), 'markdown'))).rejects.toBe(failure);
    await expect(cache.key(testDecision(docPath(), 'html'))).rejects.toBe(failure);
    expect(asked).toBe(1);
  });

  it('answers how it keyed a root from the members it resolved, asking for them once with its reads', async () => {
    let asked = 0;
    const failure = new Error('the snapshot failed');
    const resolvingTo = (answer: 'none' | 'throws'): RunContentCache => new RunContentCache({
      root,
      resolve: () => {
        asked += 1;
        if (answer === 'throws') throw failure;
        return null;
      },
    });

    expect(new RunContentCache(NO_GIT_MEMBERS).memberKeysUnder(root)).toBe('disk');
    const none = resolvingTo('none');
    expect(none.memberKeysUnder(root), 'members that resolved to none key every file from disk').toBe('disk');
    await none.read(testDecision(docPath(), 'markdown'));
    expect(asked, 'the read shares the one resolve').toBe(1);
    expect(none.memberKeysUnder(safePath.join(normalizedTmpdir(), 'vat-content-cache-elsewhere')), 'a root beside the members asks nothing').toBe('disk');
    expect(asked).toBe(1);

    const throws = resolvingTo('throws');
    expect(() => throws.memberKeysUnder(root)).toThrow(failure);
    await expect(throws.read(testDecision(docPath(), 'markdown'))).rejects.toBe(failure);
    expect(asked).toBe(2);
  });

  it('reads a file whose decode is not plain UTF-8 once for both its content and its bytes', async () => {
    const bom = safePath.join(root, 'bom.md');
    writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ORIGINAL)]));
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    expect((await cache.read(testDecision(bom, 'markdown'))).content).toBe(ORIGINAL);
    const held = await cache.readWithBytes(testDecision(bom, 'markdown'));
    expect(held.bytes === null ? null : Buffer.from(held.bytes)).toEqual(readFileSync(bom));
    expect((await cache.readWithBytes(testDecision(docPath(), 'markdown'))).bytes, 'a plain UTF-8 read holds no bytes').toBeNull();
    expect(cache.stats).toMatchObject({ misses: 2, hits: 1 });
  });
});

describe('RunContentCache.openRefusal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens the file for reading once per run, closes it, and reads nothing', async () => {
    const opened = vi.spyOn(nodeFs, 'openSync');
    const closed = vi.spyOn(nodeFs, 'closeSync');
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    const moved = await ioMovedBy(() => {
      expect(cache.openRefusal(docPath())).toBeNull();
      expect(cache.openRefusal(docPath())).toBeNull();
    });

    expect(moved).toMatchObject({ 'io.fs.open': 1, 'io.fs.stat': 0, 'io.fs.reads': 0 });
    // Without blocking: the tree may hold a named pipe by now, where a member's file was.
    const nonBlocking: number | undefined = nodeFs.constants.O_NONBLOCK;
    expect(opened.mock.calls).toEqual([[docPath(), nodeFs.constants.O_RDONLY | (nonBlocking ?? 0)]]);
    expect(closed.mock.calls, 'the one descriptor opened is closed').toEqual([[opened.mock.results[0]?.value]]);
  });

  it('answers what the open threw, for a file whose permissions allow it: a lock refuses only an open', async () => {
    // Windows refuses to open a file another process holds without sharing; a permission check allows it.
    const locked = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    vi.spyOn(nodeFs, 'openSync').mockImplementation(() => {
      throw locked;
    });

    expect(new RunContentCache(NO_GIT_MEMBERS).openRefusal(docPath())).toEqual({ refused: locked });
    await expect(nodeFs.promises.access(docPath(), nodeFs.constants.R_OK)).resolves.toBeUndefined();
  });
});

describe('readKeyedContent', () => {
  it('reads straight from disk when the cache is null', async () => {
    const direct = await readKeyedContent(testDecision(docPath(), 'markdown'), null);
    writeFileSync(docPath(), '# rewritten\n');

    const again = await readKeyedContent(testDecision(docPath(), 'markdown'), null);

    // The uncached path must stay a real read: it is what the blob stage's
    // content-changed and unreadable branches are still reachable through.
    expect(again.key).not.toBe(direct.key);
  });

  it('reads through the cache when one is supplied', async () => {
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    await readKeyedContent(testDecision(docPath(), 'markdown'), cache);
    await readKeyedContent(testDecision(docPath(), 'markdown'), cache);

    expect(cache.stats.hits).toBe(1);
  });
});

describe('POPULATION_PARSE_LIMITS', () => {
  it('caps a population\'s input at no more than a string can hold, so the cap, not a decode, refuses an oversize file', () => {
    // An `oversize` realization of a parsed kind is reported as refused at the input cap
    // (`blob-refusals.ts`), which is true only while every file too large to decode is also past it.
    expect(POPULATION_PARSE_LIMITS.inputBytes).toBeLessThanOrEqual(MAX_DECODABLE_BYTES);
  });

  it('is the one cap a run\'s reads are held to: a parsed kind one byte past it is refused, never read', async () => {
    // Sparse, so the read the cap prevents would cost nothing if it happened.
    const past = safePath.join(root, 'past.md');
    writeFileSync(past, '');
    truncateSync(past, POPULATION_PARSE_LIMITS.inputBytes + 1);
    const at = safePath.join(root, 'at.md');
    writeFileSync(at, '');
    truncateSync(at, POPULATION_PARSE_LIMITS.inputBytes);
    const cache = new RunContentCache(NO_GIT_MEMBERS);

    await expect(cache.read(testDecision(past, 'markdown'))).rejects.toMatchObject({ limit: 'inputBytes' });
    await expect(cache.read(testDecision(at, 'markdown'))).resolves.toMatchObject({ byteLength: POPULATION_PARSE_LIMITS.inputBytes });
  });
});
