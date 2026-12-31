/**
 * What a run's content cache prepares before its files are keyed: the sizes the store holds, and
 * the opens made in a helper thread, which is a stand-in here. Every path is absent from the disk,
 * so a file that "opened" is one the helper said opened.
 */

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import type { GitMembers } from '@vibe-agent-toolkit/utils/git';
import { openAhead } from '@vibe-agent-toolkit/utils/process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ContentKey, formatContentKey, NO_PARSER_KIND, type ParserKind } from '../src/content-key.js';
import { NO_GIT_MEMBERS, RunContentCache } from '../src/projection/content-cache.js';
import { testDecision } from '../src/testing/test-content-key.js';

vi.mock('../src/projection/opens-worth-a-thread.js', () => ({ OPENS_WORTH_A_THREAD: 2 }));
vi.mock('@vibe-agent-toolkit/utils/process', async (importOriginal) => ({ ...(await importOriginal<object>()), openAhead: vi.fn() }));

const ROOT = safePath.resolve('/no-such-tree/project');
const at = (path: string): string => safePath.join(ROOT, path);
const DOC = at('doc.md');
const OTHER = at('other.md');
const CODE = at('code.ts');
/** Tracked, under the root, and never git content. */
const DEPENDENCY = at('node_modules/dep/README.md');
/** Tracked by the same repository, outside the root. */
const OUTSIDE = safePath.resolve('/no-such-tree/elsewhere.md');

/** Each path's object name: its place in the listing, as hex. */
const oidAt = (place: number): string => String(place).padStart(40, '0');

/** The members at `paths`, and which sizes git was asked for. */
function membersAt(paths: readonly string[]): { members: GitMembers; sized: string[] } {
  const sized: string[] = [];
  const members: GitMembers = {
    repositoryRoot: safePath.resolve('/no-such-tree'),
    paths: () => paths,
    memberAt: (path) => (paths.includes(path) ? { oid: oidAt(paths.indexOf(path)), keyKind: 'git-sha1' } : undefined),
    sizeOf: (member) => {
      sized.push(member.oid);
      return Promise.resolve(1);
    },
    bytesOf: () => Promise.reject(new Error('nothing is read')),
  };
  return { members, sized };
}

const cacheOver = (members: GitMembers): RunContentCache => new RunContentCache({ root: ROOT, resolve: () => members });

const kindOf = (path: string): ParserKind => (path.endsWith('.md') ? 'markdown' : NO_PARSER_KIND);

const keyAt = (place: number, parserKind: ParserKind): ContentKey => formatContentKey({ parserKind, keyKind: 'git-sha1', hex: oidAt(place) });

/** Have the helper say that exactly `opened` opened, recording what it is asked and when it is stopped. */
function helperOpening(opened: readonly string[]): { asked: string[]; stop: ReturnType<typeof vi.fn> } {
  const asked: string[] = [];
  const stop = vi.fn(() => Promise.resolve());
  vi.mocked(openAhead).mockReturnValue({
    opened: (path) => {
      asked.push(path);
      return opened.includes(path);
    },
    stop,
  });
  return { asked, stop };
}

beforeEach(() => {
  vi.mocked(openAhead).mockReset();
});

describe('startOpening', () => {
  it('opens ahead what a population of the root keys, but for what this run has probed', () => {
    helperOpening([]);
    const cache = cacheOver(membersAt([DOC, OUTSIDE, OTHER, DEPENDENCY, CODE]).members);
    cache.openRefusal(OTHER);
    cache.startOpening(ROOT);

    expect(vi.mocked(openAhead).mock.calls).toEqual([[[DOC, CODE]]]);
  });

  it('starts nothing for a root with too few such members, however many others git tracks', () => {
    const cache = cacheOver(membersAt([DOC, OUTSIDE, DEPENDENCY]).members);

    expect(cache.startOpening(ROOT)).toBeUndefined();
    expect(openAhead).not.toHaveBeenCalled();
  });

  it('starts nothing for a root whose files key from disk, and does not have git list any member for it', () => {
    const resolve = vi.fn(() => membersAt([DOC, OTHER]).members);
    const cache = new RunContentCache({ root: safePath.resolve('/no-such-tree/another'), resolve });

    expect(cache.startOpening(ROOT)).toBeUndefined();
    expect(openAhead).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('spares the probe of a file the helper opened, counted all the same, and makes any other itself', () => {
    helperOpening([DOC]);
    const cache = cacheOver(membersAt([DOC, OTHER]).members);
    cache.startOpening(ROOT);
    const before = readWorkCounters()['fs.stat'];

    expect(cache.openRefusal(DOC)).toBeNull();
    expect(cache.openRefusal(OTHER)).toMatchObject({ refused: { code: 'ENOENT' } });
    expect(readWorkCounters()['fs.stat'] - before).toBe(2);
  });

  it('asks the helper nothing once it is stopped', async () => {
    const { asked, stop } = helperOpening([DOC, OTHER]);
    const cache = cacheOver(membersAt([DOC, OTHER]).members);
    const stopOpening = cache.startOpening(ROOT);
    cache.openRefusal(DOC);
    await stopOpening?.();

    expect(stop).toHaveBeenCalledOnce();
    expect(cache.openRefusal(OTHER)).not.toBeNull();
    expect(asked).toEqual([DOC]);
  });
});

/** What the store is asked, and whether something is left to parse, when it holds `held`. */
async function learned(cache: RunContentCache, held: readonly ContentKey[]): Promise<{ asked: readonly ContentKey[] | null; toParse: boolean }> {
  let asked: readonly ContentKey[] | null = null;
  const toParse = await cache.learnSizes(ROOT, kindOf, (keys) => {
    asked = keys;
    return Promise.resolve(new Map(held.map((key) => [key, 1])));
  });
  return { asked, toParse };
}

describe('learnSizes', () => {
  it('asks the store for the members the root keys, each under its parser, and says whether one is left to parse', async () => {
    const { members } = membersAt([DOC, CODE, DEPENDENCY, OUTSIDE]);
    const [doc, code] = [keyAt(0, 'markdown'), keyAt(1, NO_PARSER_KIND)];

    expect(await learned(cacheOver(members), [doc])).toEqual({ asked: [doc, code], toParse: false });
    expect(await learned(cacheOver(members), [code])).toEqual({ asked: [doc, code], toParse: true });
  });

  it('spares git the size of a member the store holds, and of no other', async () => {
    helperOpening([DOC, OTHER]);
    const { members, sized } = membersAt([DOC, OTHER]);
    const cache = cacheOver(members);
    cache.startOpening(ROOT);
    await learned(cache, [keyAt(0, 'markdown')]);

    expect([await cache.key(testDecision(DOC, 'markdown')), await cache.key(testDecision(OTHER, 'markdown'))]).toEqual([keyAt(0, 'markdown'), keyAt(1, 'markdown')]);
    expect(sized).toEqual([oidAt(1)]);
  });

  it('asks the store nothing when files key from disk', async () => {
    expect(await learned(new RunContentCache(NO_GIT_MEMBERS), [])).toEqual({ asked: null, toParse: false });
  });
});
