import { promises as fs } from 'node:fs';

import { isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { CACHE_ENV, normalizedTmpdir, outside, recogniseVatCacheRoot, VAT_CACHE_DIR_ENV, vatCacheRoot, withPlaceKindSnapshot } from '@vibe-agent-toolkit/utils/io';
import { removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { decodeTextContent } from '@vibe-agent-toolkit/utils/text';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeContentKey, contentKeyParts, type KeyedContent, type ParserKind } from '../src/content-key.js';
import { parseHtmlContent } from '../src/html-link-parser.js';
import { type ParseResult, parseMarkdownContent } from '../src/link-parser.js';
import {
  ParseCache,
  type ParseCacheOptions,
  type ParseFacts,
  defaultParseCache,
  dehydrate,
  parseCacheDirectory,
  rehydrate,
  vatCacheNamespace,
  vatCacheNamespaceRoot,
} from '../src/parse-cache.js';
import { parseContentCached } from '../src/parse-dispatcher.js';

import { ioMovedBy } from './helpers/counters-moved.js';

// ---------------------------------------------------------------------------
// Fixtures — external constants, never derived from the code under test.
// ---------------------------------------------------------------------------

/** Exercises every optional ParseResult key markdown can populate. */
const SIMPLE_DOC = `---
title: Simple
tags:
  - a
  - b
---

# Heading One

See [the other doc](./other.md), [ref][label] and [dangling][nope].

## Heading Two

<a id="anchor-target"></a>

[label]: ./target.md
`;

/** Same body, no frontmatter — lets the fact-shape test stand on its own. */
const NO_FRONTMATTER_DOC = `# Heading One

See [the other doc](./other.md), [ref][label] and [dangling][nope].

## Heading Two

<a id="anchor-target"></a>

[label]: ./target.md
`;

/** Frontmatter that refers back into itself: unbounded depth, so never filed. */
const CYCLIC_FRONTMATTER_DOC = '---\ncyc: &anchor\n  self: *anchor\n---\n\n# Cyclic\n';

/**
 * Frontmatter JSON **cannot** carry. Every value here survives `yaml.parse`
 * but is destroyed (or fatal) under `JSON.stringify`:
 *
 * - `.inf` / `.nan` → `Infinity` / `NaN`, both of which JSON writes as `null`
 * - `!!binary`      → a `Buffer`, which JSON writes as `{type,data}`
 *
 * A cache that stored the parsed object as JSON would hand a warm run different
 * values from a cold one. The "fixture can distinguish" test below pins that
 * this is really true of this exact string rather than merely believed. (A
 * cyclic anchor, which `JSON.stringify` cannot write at all, is no longer here:
 * it nests without end, so `outputDepth` refuses it and nothing is ever filed —
 * {@link CYCLIC_FRONTMATTER_DOC}.)
 */
const EXOTIC_FRONTMATTER_DOC = `---
inf: .inf
nan: .nan
bin: !!binary "R0lGODlh"
---

# Exotic

[link](./x.md)
`;

/**
 * Two reference candidates the markdown AST cannot produce: an `@`-prefixed
 * token, and a variable-anchored path inside a code span.
 *
 * The code span is the load-bearing half for a *serialization* test: it makes
 * `inCodeSpan` true and `variableExpansion` non-null on the second row, so a
 * round trip that dropped or defaulted either boolean/enum column would be
 * visible rather than coincidentally equal.
 */
const LEXICAL_DOC = '@docs/x.md\n\nUse `${CLAUDE_PLUGIN_ROOT}/s.js` here.\n';

const MALFORMED_FRONTMATTER_DOC = `---
title: [unclosed
---

# Broken
`;

/**
 * `"# Té\\n<0xFF>\\n"` — 8 bytes on disk, of which `0xFF` is not valid UTF-8.
 *
 * Chosen so the three numbers that are interchangeable on ASCII genuinely
 * differ: `byteLength` 8, `content.length` 7, `Buffer.byteLength(content)` 10.
 * On an all-ASCII fixture a `sizeBytes` assertion cannot tell a cache that
 * re-attaches the real byte count from one that re-derives it from the decoded
 * string. Asserted explicitly below, not assumed.
 */
const LOSSY_BYTES = new Uint8Array([0x23, 0x20, 0x54, 0xc3, 0xa9, 0x0a, 0xff, 0x0a]);

/**
 * One document the two parsers read differently.
 *
 * The dispatcher picks its parser off `keyed.parserKind`, and a dispatch test is
 * worthless unless the two branches can produce different answers on the same
 * bytes. The markdown parser reads `[text](href)` and treats the raw `<a>` as
 * opaque HTML; parse5 reads the `<a href>` and treats the bracket syntax as
 * literal text. The "fixture distinguishability" test below pins that this is
 * really true of this exact string rather than merely believed.
 */
const DUAL_PARSER_DOC = `# Dual

[markdown syntax](./markdown-only.md)

<a href="./html-only.md">html syntax</a>
`;

const MARKDOWN_ONLY_HREF = './markdown-only.md';
const HTML_ONLY_HREF = './html-only.md';

/**
 * Fails {@link ParseCache}'s safe-key charset — it contains path separators, so
 * a cache that used it unchecked could read and write outside its own tree.
 */
const UNSAFE_KEY = '../escape/attempt';

const LOSSY_BYTE_LENGTH = 8;
const LOSSY_STRING_LENGTH = 7;
const LOSSY_REENCODED_LENGTH = 10;

const SHARD_LENGTH = 2;

/**
 * `keyed` carrying `text` as its key: a key no parser produced, which only an untyped source (a
 * damaged entry, a JSON round trip) can hand over. Forged the way such a source would, through a
 * JSON round trip whose untyped result nothing checked, so the cache's own key guard is what
 * refuses it. The one place this suite mints a malformed key; every other key here is computed
 * from bytes.
 *
 * @param keyed - Well-formed content
 * @param text - The forged key text
 * @returns The content under the forged key
 */
function withForgedKey(keyed: KeyedContent, text: string): KeyedContent {
  const entry = JSON.stringify({ ...keyed, key: text });
  const forged: KeyedContent = JSON.parse(entry);
  return forged;
}

// POSIX permission bits. `chmod` on Windows only toggles the read-only flag,
// so the tests that use these are POSIX-only (see the `skipIf` guards).
const MODE_RO_OWNER = 0o500;
const MODE_RW_OWNER = 0o700;
const PERMISSION_BITS = 0o777;
const MODE_WORLD_WRITABLE = 0o777;

const isWindows = process.platform === 'win32';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function keyedFromBytes(bytes: Uint8Array, parserKind: ParserKind = 'markdown'): KeyedContent {
  // Through the real decoder, exactly as `readContentWithKey` does it — which is
  // also where `decoding` comes from. Hand-building that struct here would let
  // this helper claim a provenance the bytes do not have.
  const { text, ...decoding } = decodeTextContent(bytes);
  return {
    content: text,
    decoding,
    key: computeContentKey(bytes, parserKind),
    parserKind,
    byteLength: bytes.byteLength,
  };
}

function keyedFromText(text: string, parserKind: ParserKind = 'markdown'): KeyedContent {
  return keyedFromBytes(new Uint8Array(Buffer.from(text, 'utf-8')), parserKind);
}

function freshParse(keyed: KeyedContent): ParseResult {
  return parseMarkdownContent(keyed.content, keyed.byteLength);
}

function hrefsOf(result: ParseResult): string[] {
  return result.links.map((link) => link.href);
}

/** Pull the YAML between the leading `---` fences. Test-local on purpose. */
function extractFrontmatter(doc: string): string {
  const match = /^---\n([\S\s]*?)\n---\n/.exec(doc);
  return match?.[1] ?? '';
}

interface ParseCacheTestSuite {
  /** The temp directory: a fresh `mkdtemp` for every test, or one per describe emptied before each test. */
  readonly dir: () => string;
  /** A cache rooted at the temp dir, with an EMPTY env (so no ambient toggle). */
  readonly makeCache: (options?: ParseCacheOptions) => ParseCache;
  /** The path the test independently expects an entry to land at. */
  readonly expectedEntryPath: (key: string) => string;
  /** Parse a doc, `set` it, then `get` it back through a SEPARATE cache instance. */
  readonly roundTrip: (keyed: KeyedContent) => Promise<ParseResult | null>;
}

/**
 * @param scope - `test`: a fresh directory per test. `describe`: one directory for the
 *   describe, emptied before each test — so every test's one-shot pool has the same
 *   `cacheDir`, and adopts the thread the last one parked instead of starting its own
 *   (a parse thread serves only the cache directory it was started for).
 */
function setupParseCacheTestSuite(scope: 'test' | 'describe' = 'test'): ParseCacheTestSuite {
  let tempDir = '';
  const makeDir = async (): Promise<void> => {
    tempDir = await fs.mkdtemp(safePath.join(normalizedTmpdir(), 'vat-parse-cache-'));
  };
  const removeDir = async (): Promise<void> => {
    // Restore write permission first: a test that dropped it would otherwise
    // leave a directory `rm` cannot descend into.
    await fs.chmod(tempDir, MODE_RW_OWNER).catch(() => undefined);
    await removeScratchDir(tempDir);
  };

  if (scope === 'test') {
    beforeEach(makeDir);
    afterEach(removeDir);
  } else {
    beforeAll(makeDir);
    beforeEach(async () => {
      const entries = await fs.readdir(tempDir);
      await Promise.all(entries.map((entry) => fs.rm(safePath.join(tempDir, entry), { recursive: true, force: true })));
    });
    afterAll(removeDir);
  }

  const makeCache = (options: ParseCacheOptions = {}): ParseCache =>
    new ParseCache({ cacheDir: tempDir, env: {}, ...options });

  return {
    dir: () => tempDir,
    makeCache,
    expectedEntryPath: (key: string) =>
      safePath.join(tempDir, key.slice(-SHARD_LENGTH), `${key}.json`),
    roundTrip: async (keyed: KeyedContent) => {
      await makeCache().set(keyed, freshParse(keyed));
      return makeCache().get(keyed);
    },
  };
}

async function readEntry(entryPath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(entryPath, 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

async function writeEntry(entryPath: string, body: string): Promise<void> {
  const shardDir = entryPath.slice(0, entryPath.lastIndexOf('/'));
  await fs.mkdir(shardDir, { recursive: true });
  await fs.writeFile(entryPath, body, 'utf-8');
}

/**
 * Write a genuinely valid entry through the cache, then rewrite its envelope.
 *
 * Starting from a real `set()` matters: it means the only thing wrong with the
 * resulting entry is whatever `mutate` changed, so a miss can be attributed to
 * that and nothing else.
 */
async function reseatEntry(
  suite: ParseCacheTestSuite,
  keyed: KeyedContent,
  mutate: (entry: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  await suite.makeCache().set(keyed, freshParse(keyed));
  const entryPath = suite.expectedEntryPath(keyed.key);
  await writeEntry(entryPath, JSON.stringify(mutate(await readEntry(entryPath))));
}

/**
 * Rewrite the first stored link of an entry, leaving everything else intact.
 *
 * The element-shape cases need to corrupt exactly one field of exactly one
 * array member. An entry that is wrong at the top level proves nothing about
 * whether the validator ever looks *inside* an array — which is precisely what
 * the predicate this schema replaced never did.
 */
function withFirstLink(
  entry: Record<string, unknown>,
  mutate: (link: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const facts = entry['facts'] as { links: Record<string, unknown>[] };
  const [first, ...rest] = facts.links;
  if (first === undefined) throw new Error('fixture has no stored link to rewrite');
  return { ...entry, facts: { ...facts, links: [mutate(first), ...rest] } };
}

/** `link` without the named keys — the "this entry predates the field" arrangement. */
function withoutKeys(
  link: Record<string, unknown>,
  ...dropped: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(link).filter(([key]) => !dropped.includes(key)));
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch (error) {
    if (!isPathAbsentError(error)) throw error;
    return false;
  }
}

/**
 * Every route by which `get` returns nothing, as an arrangement a test drives.
 *
 * They are one table rather than five tests because the claim under test is the
 * same for all of them: the caller has to parse, so the counter has to move.
 * Two of these never touch the disk at all (the unusable key and the disabled
 * cache), which is exactly why they are easy to forget to count.
 */
interface MissRoute {
  readonly name: string;
  readonly arrange: (
    suite: ParseCacheTestSuite,
  ) => Promise<{ cache: ParseCache; keyed: KeyedContent }>;
}

const MISS_ROUTES: readonly MissRoute[] = [
  {
    name: 'an entry that was never written',
    arrange: (suite) =>
      Promise.resolve({ cache: suite.makeCache(), keyed: keyedFromText(SIMPLE_DOC) }),
  },
  {
    name: 'an entry that is corrupt JSON',
    arrange: async (suite) => {
      const keyed = keyedFromText(SIMPLE_DOC);
      await writeEntry(suite.expectedEntryPath(keyed.key), '{ "v": 1, "facts": {');
      return { cache: suite.makeCache(), keyed };
    },
  },
  {
    name: 'an entry whose facts are structurally wrong',
    arrange: async (suite) => {
      const keyed = keyedFromText(SIMPLE_DOC);
      await reseatEntry(suite, keyed, () => ({ facts: { links: 'not-an-array' } }));
      return { cache: suite.makeCache(), keyed };
    },
  },
  {
    // The hole the hand-written predicate left, and the reason a schema
    // replaced it: `Array.isArray(links)` is satisfied by an array of anything.
    name: 'an entry whose stored link is the wrong shape inside the array',
    arrange: async (suite) => {
      const keyed = keyedFromText(SIMPLE_DOC);
      await reseatEntry(suite, keyed, (entry) =>
        withFirstLink(entry, (link) => ({ ...link, line: 'not-a-number' })));
      return { cache: suite.makeCache(), keyed };
    },
  },
  {
    // `.strict()` on the envelope: an entry carrying a fact this build has no
    // field for disagrees about what an entry *contains*, which is worth a
    // reparse. This is the direction that catches a field REMOVAL.
    name: 'an entry carrying a fact this build does not know',
    arrange: async (suite) => {
      const keyed = keyedFromText(SIMPLE_DOC);
      await reseatEntry(suite, keyed, (entry) => ({
        ...entry,
        facts: { ...(entry['facts'] as Record<string, unknown>), retiredFact: [] },
      }));
      return { cache: suite.makeCache(), keyed };
    },
  },
  {
    name: 'a key outside the safe charset',
    arrange: (suite) =>
      Promise.resolve({
        cache: suite.makeCache(),
        keyed: withForgedKey(keyedFromText(SIMPLE_DOC), UNSAFE_KEY),
      }),
  },
  {
    name: 'a cache constructed disabled',
    arrange: (suite) =>
      Promise.resolve({
        cache: suite.makeCache({ enabled: false }),
        keyed: keyedFromText(SIMPLE_DOC),
      }),
  },
];

// ---------------------------------------------------------------------------
// Fixture distinguishability — these guard every assertion further down.
// ---------------------------------------------------------------------------

describe('fixture distinguishability', () => {
  it('EXOTIC_FRONTMATTER_DOC really produces frontmatter JSON cannot carry', () => {
    const parsed = freshParse(keyedFromText(EXOTIC_FRONTMATTER_DOC));
    const frontmatter = parsed.frontmatter ?? {};

    expect(frontmatter['inf']).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(frontmatter['nan'])).toBe(true);
    expect(Buffer.isBuffer(frontmatter['bin'])).toBe(true);
    // A JSON round trip of the object loses every one of them — which makes
    // "cache the source, not the object" a correctness requirement rather than
    // a preference.
    const written = JSON.stringify(frontmatter);
    expect(written).toContain('"inf":null');
    expect(written).toContain('"nan":null');
    expect(written).toContain('"bin":{"type":"Buffer"');
  });

  it('DUAL_PARSER_DOC really makes the two parsers disagree', () => {
    const keyed = keyedFromText(DUAL_PARSER_DOC);

    const asMarkdown = hrefsOf(parseMarkdownContent(keyed.content, keyed.byteLength));
    const asHtml = hrefsOf(parseHtmlContent(keyed.content, keyed.byteLength));

    // Each parser sees exactly the link the other one cannot. Without this, a
    // dispatch assertion would pass under a parser chosen at random.
    expect(asMarkdown).toContain(MARKDOWN_ONLY_HREF);
    expect(asMarkdown).not.toContain(HTML_ONLY_HREF);
    expect(asHtml).toContain(HTML_ONLY_HREF);
    expect(asHtml).not.toContain(MARKDOWN_ONLY_HREF);
  });

  it('LOSSY_BYTES really makes the three size numbers differ', () => {
    const keyed = keyedFromBytes(LOSSY_BYTES);

    expect(keyed.byteLength).toBe(LOSSY_BYTE_LENGTH);
    expect(keyed.content).toHaveLength(LOSSY_STRING_LENGTH);
    expect(Buffer.byteLength(keyed.content, 'utf-8')).toBe(LOSSY_REENCODED_LENGTH);
  });
});

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe('parseCacheDirectory', () => {
  it('sits under a per-build namespace, not directly beside the other tenants', () => {
    // Relative to the cache root, which the shared setup points at this file's own directory; the
    // default root's spelling is `cache-root.integration.test.ts`'s question.
    expect(parseCacheDirectory()).toBe(safePath.join(vatCacheRoot(), vatCacheNamespace(), 'parse'));
  });

  it('leaves the build-independent tenants OUTSIDE the namespace', () => {
    // URL reachability and fetched link content are facts about the world, not
    // about this build. Namespacing them would re-fetch on every VAT upgrade.
    expect(parseCacheDirectory().startsWith(vatCacheRoot())).toBe(true);
    expect(vatCacheNamespaceRoot()).not.toBe(vatCacheRoot());
  });
});

describe('dehydrate', () => {
  it('stores parse facts only — never content, sizeBytes or frontmatter', () => {
    const parsed = freshParse(keyedFromText(NO_FRONTMATTER_DOC));

    const facts = dehydrate(parsed) as Record<string, unknown>;

    expect(Object.keys(facts).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'anchors',
      'contentMeasures',
      'estimatedTokenCount',
      'headings',
      'links',
      'skillText',
      'unresolvedReferences',
    ]);
    expect('content' in facts).toBe(false);
    expect('sizeBytes' in facts).toBe(false);
    expect('frontmatter' in facts).toBe(false);
  });

  it('carries the frontmatter SOURCE, and never the parsed object', () => {
    const parsed = freshParse(keyedFromText(EXOTIC_FRONTMATTER_DOC));

    const facts = dehydrate(parsed) as Record<string, unknown>;

    expect(facts['frontmatterSource']).toBe(extractFrontmatter(EXOTIC_FRONTMATTER_DOC));
    expect('frontmatter' in facts).toBe(false);
  });
});

describe('rehydrate', () => {
  it('re-attaches content and sizeBytes from the ARGUMENT, not the entry', () => {
    const original = keyedFromText(NO_FRONTMATTER_DOC);
    const other = keyedFromBytes(LOSSY_BYTES);
    const facts = dehydrate(freshParse(original));

    const result = rehydrate(facts, other);

    // Content follows the KeyedContent handed in, not the document the entry
    // was written from.
    expect(result.content).toBe(other.content);
    expect(result.content).not.toBe(original.content);
    // sizeBytes is the real on-disk byte count, NOT a re-derivation from the
    // decoded string (10) nor its UTF-16 length (7).
    expect(result.sizeBytes).toBe(other.byteLength);
    expect(result.sizeBytes).not.toBe(Buffer.byteLength(other.content, 'utf-8'));
    expect(result.sizeBytes).not.toBe(other.content.length);
  });

  it('re-derives exotic frontmatter from the source', () => {
    const keyed = keyedFromText(EXOTIC_FRONTMATTER_DOC);
    const facts = dehydrate(freshParse(keyed));

    const result = rehydrate(facts, keyed);

    expect(result.frontmatter?.['inf']).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(result.frontmatter?.['nan'])).toBe(true);
    expect(Buffer.isBuffer(result.frontmatter?.['bin'])).toBe(true);
  });

  it('re-derives frontmatterError from a malformed source', () => {
    const keyed = keyedFromText(MALFORMED_FRONTMATTER_DOC);
    const fresh = freshParse(keyed);

    const result = rehydrate(dehydrate(fresh), keyed);

    expect(fresh.frontmatterError).toBeDefined();
    expect(result.frontmatterError).toBe(fresh.frontmatterError);
  });
});

describe('dehydrate / rehydrate — lexical references', () => {
  it('round-trips lexical references exactly', () => {
    const keyed = keyedFromText(LEXICAL_DOC);
    const parsed = freshParse(keyed);

    // Through real JSON, not through the object. `structuredClone` would NOT
    // do here even though it is the usual deep-copy answer: an entry on disk is
    // a JSON *string*, and JSON is the encoding that drops undefined-valued
    // keys. Naming the string is the point of the test, not an artifact of it.
    const serialized = JSON.stringify(dehydrate(parsed));
    const revived = rehydrate(JSON.parse(serialized) as ParseFacts, keyed);

    // Not a vacuous pass: the fixture really does produce rows, and the second
    // one really does carry the two columns a defaulting round trip would flip.
    expect(parsed.lexicalReferences).toHaveLength(2);
    expect(revived.lexicalReferences?.[1]?.inCodeSpan).toBe(true);
    expect(revived.lexicalReferences?.[1]?.variableExpansion).toBe('brace');
    expect(revived.lexicalReferences).toStrictEqual(parsed.lexicalReferences);
  });

  it('sets no own key valued undefined when a document has no lexical references', () => {
    const facts = dehydrate(freshParse(keyedFromText('# Title\n')));

    expect(Object.hasOwn(facts, 'lexicalReferences')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The cache itself
// ---------------------------------------------------------------------------

describe('ParseCache round trip', () => {
  const suite = setupParseCacheTestSuite();

  it('returns a result strictly equal to a fresh parse', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const fresh = freshParse(keyed);

    const cached = await suite.roundTrip(keyed);

    expect(cached).toStrictEqual(fresh);
  });

  it('round-trips a document whose frontmatter JSON cannot carry', async () => {
    const keyed = keyedFromText(EXOTIC_FRONTMATTER_DOC);
    const fresh = freshParse(keyed);

    const cached = await suite.roundTrip(keyed);

    expect(cached).not.toBeNull();
    expect(cached?.frontmatter?.['inf']).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(cached?.frontmatter?.['nan'])).toBe(true);
    expect(Buffer.isBuffer(cached?.frontmatter?.['bin'])).toBe(true);
    expect(cached?.links).toStrictEqual(fresh.links);
  });

  it('re-attaches sizeBytes from the fresh read for lossy-UTF-8 content', async () => {
    const keyed = keyedFromBytes(LOSSY_BYTES);

    const cached = await suite.roundTrip(keyed);

    expect(cached?.sizeBytes).toBe(LOSSY_BYTE_LENGTH);
    expect(cached?.content).toBe(keyed.content);
  });

  it('files the entry under <shard>/<key>.json carrying facts and no version', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    await suite.makeCache().set(keyed, freshParse(keyed));

    const entry = await readEntry(suite.expectedEntryPath(keyed.key));

    // No `v`: the namespace directory separates builds, so an envelope version
    // would be a second, hand-maintained answer to the same question.
    expect('v' in entry).toBe(false);
    expect('content' in (entry['facts'] as Record<string, unknown>)).toBe(false);
  });

  it('leaves no temp files behind', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    await suite.makeCache().set(keyed, freshParse(keyed));

    const shardDir = safePath.join(suite.dir(), contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH));
    const names = await fs.readdir(shardDir);

    expect(names).toEqual([`${keyed.key}.json`]);
  });
});

describe('ParseCache aliasing (D3: never hand out shared objects)', () => {
  const suite = setupParseCacheTestSuite();

  it('mints a fresh object graph per get, so callers cannot alias each other', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();
    await cache.set(keyed, freshParse(keyed));

    const first = await cache.get(keyed);
    const second = await cache.get(keyed);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.links).not.toBe(second?.links);
    expect(first?.links[0]).not.toBe(second?.links[0]);
    expect(first?.headings).not.toBe(second?.headings);
  });

  it('keeps one consumer\'s in-place mutation out of the next hit', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();
    await cache.set(keyed, freshParse(keyed));

    const first = await cache.get(keyed);
    // Exactly what skill-packager.ts does to links it received from a parse.
    const firstLink = first?.links[0];
    if (firstLink !== undefined) firstLink.resolvedId = 'mutated-by-consumer-a';

    const second = await cache.get(keyed);

    // Both reads have to have been HITS. Without this line an always-miss cache
    // passes the assertion below for the wrong reason — `second` is `null`, so
    // the optional chain yields `undefined` and the mutation is "not visible"
    // because nothing was returned at all. Verified against that mutant.
    expect(cache.stats).toStrictEqual({ hits: 2, misses: 0, writeFailures: 0 });
    expect(second?.links[0]?.resolvedId).toBeUndefined();
  });
});

describe('ParseCache misses', () => {
  const suite = setupParseCacheTestSuite();

  it('reads a never-written key as a miss', async () => {
    expect(await suite.makeCache().get(keyedFromText(SIMPLE_DOC))).toBeNull();
  });

  it('reads a structurally wrong payload as a miss', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    await writeEntry(
      suite.expectedEntryPath(keyed.key),
      JSON.stringify({ facts: { links: 'not-an-array' } }),
    );

    expect(await suite.makeCache().get(keyed)).toBeNull();
  });
});

describe('ParseFactsSchema — the boundary, and the one thing it cannot see', () => {
  const suite = setupParseCacheTestSuite();

  it('CANNOT tell an entry written before an OPTIONAL field from one that never had it', async () => {
    // The honest negative, pinned so nobody reads the schema as total coverage.
    // `ResourceLink.startOffset` is optional because remark reports no position
    // for a quoted, parenthesised GFM autolink — so "this entry predates the
    // span columns" and "this link never had one" are the same bytes, and no
    // validator can separate them. Within one VAT version nothing separates
    // them: the namespace is the version alone, and a developer who adds such a
    // field clears the cache (`vat cache clear`). See cache-namespace.ts.
    const keyed = keyedFromText(SIMPLE_DOC);

    // Fixture guard: deleting a field the fixture never carried would make this
    // pass for the wrong reason.
    expect(freshParse(keyed).links[0]?.startOffset).toEqual(expect.any(Number));

    await reseatEntry(suite, keyed, (entry) =>
      withFirstLink(entry, (link) => withoutKeys(link, 'startOffset', 'endOffset')));

    const hit = await suite.makeCache().get(keyed);

    expect(hit).not.toBeNull();
    expect(hit?.links[0]?.startOffset).toBeUndefined();
  });

  it('strips an unknown key from INSIDE an element rather than rejecting the entry', async () => {
    // The counterpart to the envelope's `.strict()`: a stale field on a link is
    // a field this build no longer reads, which harms nothing. Turning every
    // such entry cold would spend a reparse on a change that cannot produce a
    // wrong answer.
    const keyed = keyedFromText(SIMPLE_DOC);
    await reseatEntry(suite, keyed, (entry) =>
      withFirstLink(entry, (link) => ({ ...link, retiredColumn: 'stale' })));

    const hit = await suite.makeCache().get(keyed);

    expect(hit).not.toBeNull();
    expect(hit?.links[0]).not.toHaveProperty('retiredColumn');
  });
});

describe('ParseCache SAFE_KEY rejects traversal (not just separators)', () => {
  const suite = setupParseCacheTestSuite();

  // A charset like `[\w.-]+` accepts the string '..' outright — `.` and `-`
  // are both in it, and two dots in a row are not specially excluded. Unlike
  // UNSAFE_KEY above (which already contains a `/` and so is rejected by even
  // the loosest separator check), this key is chosen to pass a charset-only
  // regex and prove the traversal case specifically.
  const DOT_DOT_KEY = '..';

  it('treats a key of exactly ".." as unsafe, never escaping the cache directory', async () => {
    const cacheDir = safePath.join(suite.dir(), 'nested', 'cache');
    const cache = suite.makeCache({ cacheDir });
    const keyed = withForgedKey(keyedFromText(SIMPLE_DOC), DOT_DOT_KEY);

    await cache.set(keyed, freshParse(keyed));

    // A safe implementation never touches the filesystem for an unsafe key —
    // not even the parent of `cacheDir` should have been created, let alone a
    // file escaping one level above it (`shardDir` for key '..' computes to
    // `cacheDir/..`, i.e. `nested/`, one level outside `cacheDir` itself).
    expect(await exists(safePath.join(suite.dir(), 'nested'))).toBe(false);
  });

  it('reads a key of exactly ".." as a miss', async () => {
    const keyed = withForgedKey(keyedFromText(SIMPLE_DOC), DOT_DOT_KEY);

    expect(await suite.makeCache().get(keyed)).toBeNull();
  });
});

describe('ParseCache fail-soft writes', () => {
  const suite = setupParseCacheTestSuite();

  it.skipIf(isWindows)('treats an unwritable cache directory as a no-op', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    await fs.chmod(suite.dir(), MODE_RO_OWNER);

    const cache = suite.makeCache();

    // `false`, not a throw and not a silent `undefined`: fail-soft still means
    // the caller is never interrupted, but it no longer means the caller cannot
    // find out. A parse worker filing entries on the parent's behalf has to
    // know, or it answers "cached" for an entry that is not there.
    await expect(cache.set(keyed, freshParse(keyed))).resolves.toBe(false);
    expect(await cache.get(keyed)).toBeNull();
  });

  it.skipIf(isWindows)(
    'counts a failed write in writeFailures, so it stays distinguishable from a cold cache',
    async () => {
      const keyed = keyedFromText(SIMPLE_DOC);
      await fs.chmod(suite.dir(), MODE_RO_OWNER);

      const cache = suite.makeCache();
      await cache.set(keyed, freshParse(keyed));

      // Without a separate counter, this looks byte-identical to a
      // legitimately-cold cache that has simply never been written to.
      expect(cache.stats).toStrictEqual({ hits: 0, misses: 0, writeFailures: 1 });
    },
  );

  it.skipIf(isWindows)(
    'refuses to persist into a pre-existing world/group-writable shard directory',
    async () => {
      const keyed = keyedFromText(SIMPLE_DOC);
      const cacheDir = safePath.join(suite.dir(), 'cache');
      const cache = suite.makeCache({ cacheDir });
      const shardDir = safePath.join(cacheDir, contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH));

      // Simulate another local user pre-creating the shard directory, wide
      // open, before VAT ever touches it. `mkdir`'s mode is masked by the
      // process umask, so force it with an explicit `chmod`.
      await fs.mkdir(shardDir, { recursive: true, mode: MODE_WORLD_WRITABLE });
      await fs.chmod(shardDir, MODE_WORLD_WRITABLE);

      await cache.set(keyed, freshParse(keyed));

      expect(cache.stats).toStrictEqual({ hits: 0, misses: 0, writeFailures: 1 });
      expect(await cache.get(keyed)).toBeNull();
    },
  );

  it.skipIf(isWindows)(
    'asks the shard-safety question ONCE per directory, not once per entry',
    async () => {
      // The observable face of the memo in `prepareShard`: the safety `stat`
      // and the `mkdir` are per-DIRECTORY questions that a cold run was asking
      // per-ENTRY — measured at 1,640 ms of `cache-write` for 2,157 entries on
      // a 12.6k-file adopter, two of its four syscalls apiece.
      //
      // One entry written twice, so the two writes share a shard by
      // construction: the shard is the key's last two characters and the key is
      // a hash of the content, so two DIFFERENT documents would collide only by
      // luck and the case would silently stop testing anything.
      const cacheDir = safePath.join(suite.dir(), 'cache');
      const cache = suite.makeCache({ cacheDir });
      const keyed = keyedFromText(SIMPLE_DOC);
      const shardDir = safePath.join(cacheDir, contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH));

      expect(await cache.set(keyed, freshParse(keyed))).toBe(true);

      // Another local user opens the shard wide AFTER this run prepared it. The
      // documented trade: the answer is the run's, so the second write is not
      // re-asked and succeeds. Re-`stat`ing per entry is what this refuses.
      await fs.chmod(shardDir, MODE_WORLD_WRITABLE);

      expect(await cache.set(keyed, freshParse(keyed))).toBe(true);
      expect(cache.stats.writeFailures).toBe(0);

      // The positive control on the paragraph above: a cache that has NOT
      // prepared this shard still refuses it, so the pass is the memo rather
      // than the safety check having stopped working.
      const fresh = suite.makeCache({ cacheDir });
      expect(await fresh.set(keyed, freshParse(keyed))).toBe(false);
      expect(fresh.stats.writeFailures).toBe(1);
    },
  );

  it.skipIf(isWindows)('memoizes an ownership-unsafe shard as refused for the run', async () => {
    // The other half of the memo's contract: an unsafe shard is unsafe for the
    // run, so making it safe mid-run is not re-asked. Pins that the eviction
    // below is scoped to an errno, not to every `false`.
    const cacheDir = safePath.join(suite.dir(), 'cache');
    const cache = suite.makeCache({ cacheDir });
    const keyed = keyedFromText(SIMPLE_DOC);
    const shardDir = safePath.join(cacheDir, contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH));
    await fs.mkdir(shardDir, { recursive: true, mode: MODE_WORLD_WRITABLE });
    await fs.chmod(shardDir, MODE_WORLD_WRITABLE);

    expect(await cache.set(keyed, freshParse(keyed))).toBe(false);

    await fs.chmod(shardDir, MODE_RW_OWNER);

    expect(await cache.set(keyed, freshParse(keyed))).toBe(false);
    expect(cache.stats.writeFailures).toBe(2);

    // Positive control: the shard IS safe now, to a cache that never judged it.
    expect(await suite.makeCache({ cacheDir }).set(keyed, freshParse(keyed))).toBe(true);
  });

  it.each([
    { syscall: 'mkdir', code: 'EMFILE' },
    { syscall: 'mkdir', code: 'EAGAIN' },
    { syscall: 'lstat', code: 'EBUSY' },
  ] as const)(
    'retries a shard whose $syscall failed with a transient $code, instead of refusing it for the run',
    async ({ syscall, code }) => {
      // 🪤 A descriptor shortage mid-run is not a verdict about the directory.
      // Memoizing it as `false` turned one EMFILE into every later entry in that
      // shard going uncached for the whole run. (`lstat` runs only on POSIX.)
      if (syscall === 'lstat' && isWindows) return;
      const cache = suite.makeCache({ cacheDir: safePath.join(suite.dir(), 'cache') });
      const keyed = keyedFromText(SIMPLE_DOC);
      const refusal = Object.assign(new Error(`${code}: transient`), { code });
      const spy = vi.spyOn(fs, syscall).mockRejectedValueOnce(refusal);
      try {
        expect(await cache.set(keyed, freshParse(keyed))).toBe(false);
        expect(await cache.set(keyed, freshParse(keyed))).toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(cache.stats.writeFailures).toBe(1);
      expect(await cache.get(keyed)).not.toBeNull();
    },
  );
});

describe('ParseCache enable toggle', () => {
  const suite = setupParseCacheTestSuite();

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the process environment per construction when none is injected, and an injected one wins', () => {
    const cacheDir = suite.dir();
    vi.stubEnv(CACHE_ENV, '0');
    expect(new ParseCache({ cacheDir }).enabled).toBe(false);
    expect(new ParseCache({ cacheDir, env: {} }).enabled).toBe(true);
    vi.stubEnv(CACHE_ENV, '1');
    expect(new ParseCache({ cacheDir }).enabled).toBe(true);
  });

  it('is enabled by default', () => {
    expect(suite.makeCache().enabled).toBe(true);
  });

  it.each(['false', 'FALSE', 'no', 'off', 'n', ' 0 '])(
    'is disabled by VAT_CACHE=%j, not only by the literal "0"',
    (raw) => {
      // 🪤 The defect: this was `env['VAT_CACHE'] !== '0'`, so every spelling
      // an operator actually reaches for left caching ON while reading as if
      // it had been turned off. A switch whose off position is one exact
      // string is not a switch. Now shared with `projectionStoreSelected()`
      // and the linkAuth kill switch via `parseEnvBoolean`.
      expect(suite.makeCache({ env: { VAT_CACHE: raw } }).enabled).toBe(false);
    },
  );

  it.each(['true', 'yes', 'on', '1'])('stays enabled for VAT_CACHE=%j', (raw) => {
    expect(suite.makeCache({ env: { VAT_CACHE: raw } }).enabled).toBe(true);
  });

  it.each(['maybe', '', '2', '   '])(
    'leaves the cache ON for the unparsable VAT_CACHE=%j — this gate picks the CONVENIENT side',
    (raw) => {
      // `parseEnvBoolean` never guesses; the caller picks the safe side, and
      // safe differs by caller. This one gates a CACHE, so an unreadable value
      // costs at worst a cache the operator meant to turn off — whereas the
      // linkAuth `command` kill switch reads the same `undefined` as "deny"
      // because there it gates a capability. Same parser, opposite defaults,
      // both deliberate.
      expect(suite.makeCache({ env: { VAT_CACHE: raw } }).enabled).toBe(true);
    },
  );

  it('is disabled by VAT_CACHE=0, and an explicit option still wins', () => {
    expect(suite.makeCache({ env: { VAT_CACHE: '0' } }).enabled).toBe(false);
    expect(suite.makeCache({ env: { VAT_CACHE: '1' } }).enabled).toBe(true);
    expect(suite.makeCache({ env: { VAT_CACHE: '0' }, enabled: true }).enabled).toBe(true);
    expect(suite.makeCache({ enabled: false }).enabled).toBe(false);
  });

  it('does no filesystem IO at all when disabled', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cacheDir = safePath.join(suite.dir(), 'never-created');
    const cache = suite.makeCache({ cacheDir, enabled: false });

    // A disabled cache stored nothing, and says so — see the fail-soft case
    // above for why `false` rather than `undefined`.
    await expect(cache.set(keyed, freshParse(keyed))).resolves.toBe(false);

    expect(await cache.get(keyed)).toBeNull();
    expect(await exists(cacheDir)).toBe(false);
  });
});

/**
 * The io operations `work` counted (byte counts left out), with a project directory beside the cache
 * as the root: an operation on the cache that states no purpose is then unintended, as it is in a
 * run over a project.
 *
 * @param scratch - The test's directory, which holds the project and the cache
 * @param work - The cache calls to measure
 * @returns The counters that moved, with how much
 */
async function cacheIoOf(scratch: string, work: () => Promise<unknown>): Promise<Record<string, number>> {
  const project = safePath.join(scratch, 'project');
  await fs.mkdir(project, { recursive: true });
  return withPlaceKindSnapshot(project, async () => {
    // Counting resolves VAT's state roots once per process, and counts that; have it done first.
    await outside.lstat('vatState', scratch);
    const moved = await ioMovedBy(work);
    return Object.fromEntries(Object.entries(moved).filter(([name, count]) => count !== 0 && !name.endsWith('Bytes')));
  });
}

/** A cache beside the measured project ({@link cacheIoOf}), and one document for it. */
function cacheAndDocument(suite: ParseCacheTestSuite): { cache: ParseCache; keyed: KeyedContent; shardDir: string } {
  const cacheDir = safePath.join(suite.dir(), 'cache');
  const keyed = keyedFromText(SIMPLE_DOC);
  return { cache: suite.makeCache({ cacheDir }), keyed, shardDir: safePath.join(cacheDir, contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH)) };
}

describe('ParseCache io states its purpose', () => {
  const suite = setupParseCacheTestSuite();
  // The shard's owner and mode are looked at on POSIX only.
  const shardLooks = isWindows ? {} : { 'io.fs.lstat': 1 };
  const shardLookCount = isWindows ? 0 : 1;
  const ONE_READ = { 'io.fs.reads': 1, 'io.place.vatState': 1 };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts a cold write at vatState, none of it unintended', async () => {
    const { cache, keyed } = cacheAndDocument(suite);

    const io = await cacheIoOf(suite.dir(), () => cache.set(keyed, freshParse(keyed)));

    expect(cache.stats.writeFailures).toBe(0);
    expect(io).toEqual({ ...shardLooks, 'io.fs.mkdir': 1, 'io.fs.writes': 1, 'io.fs.rename': 1, 'io.place.vatState': shardLookCount + 3 });
  });

  it('counts a warm hit as one read at vatState', async () => {
    const { cache, keyed } = cacheAndDocument(suite);
    await cache.set(keyed, freshParse(keyed));

    const io = await cacheIoOf(suite.dir(), () => cache.get(keyed));

    expect(cache.stats.hits).toBe(1);
    expect(io).toEqual(ONE_READ);
  });

  it('counts a miss as one read at vatState', async () => {
    const { cache, keyed } = cacheAndDocument(suite);

    const io = await cacheIoOf(suite.dir(), () => cache.get(keyed));

    expect(cache.stats.misses).toBe(1);
    expect(io).toEqual(ONE_READ);
  });

  it('counts a failed rename once, and sweeps the temp file at vatState', async () => {
    const { cache, keyed, shardDir } = cacheAndDocument(suite);
    // ENOSPC is no contention, so no platform tries it again.
    const refusal = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(refusal);

    const io = await cacheIoOf(suite.dir(), () => cache.set(keyed, freshParse(keyed)));

    expect(rename).toHaveBeenCalledTimes(1);
    expect(cache.stats.writeFailures).toBe(1);
    expect(await fs.readdir(shardDir)).toEqual([]);
    expect(io).toEqual({ ...shardLooks, 'io.fs.mkdir': 1, 'io.fs.writes': 1, 'io.fs.rename': 1, 'io.fs.remove': 1, 'io.place.vatState': shardLookCount + 4 });
  });

  it('counts one failure when the sweep of the temp file is refused too', async () => {
    const { cache, keyed } = cacheAndDocument(suite);
    const refusal = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(refusal);
    const sweep = vi.spyOn(fs, 'rm').mockRejectedValueOnce(refusal);

    expect(await cache.set(keyed, freshParse(keyed))).toBe(false);

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(cache.stats.writeFailures).toBe(1);
  });

  it('writes under a temp name of the key, the process, the thread and a counter, beside the entry', async () => {
    const { cache, keyed, shardDir } = cacheAndDocument(suite);
    const rename = vi.spyOn(fs, 'rename');

    await cache.set(keyed, freshParse(keyed));
    await cache.set(keyed, freshParse(keyed));

    const temps = rename.mock.calls.map(([from]) => String(from));
    const stem = `${shardDir}/${keyed.key}.${String(process.pid)}.`;
    expect(temps).toHaveLength(2);
    expect(new Set(temps).size).toBe(2);
    for (const temp of temps) {
      expect(temp.startsWith(stem)).toBe(true);
      expect(temp.slice(stem.length)).toMatch(/^\d+\.\d+\.tmp$/u);
    }
  });

  it('on win32 tries a contended rename again, each try at vatState, and asks no shard for its owner', async () => {
    const { cache, keyed } = cacheAndDocument(suite);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const contention = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(contention);

    const io = await cacheIoOf(suite.dir(), () => cache.set(keyed, freshParse(keyed)));

    expect(rename).toHaveBeenCalledTimes(2);
    expect(cache.stats.writeFailures).toBe(0);
    expect(io).toEqual({ 'io.fs.mkdir': 1, 'io.fs.writes': 1, 'io.fs.rename': 2, 'io.place.vatState': 4 });
  });
});

describe('ParseCache maintenance', () => {
  const suite = setupParseCacheTestSuite();

  it.skipIf(isWindows)('creates cache directories mode 0700 (POSIX only)', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cacheDir = safePath.join(suite.dir(), 'nested', 'parse');
    await suite.makeCache({ cacheDir }).set(keyed, freshParse(keyed));

    const stats = await fs.stat(safePath.join(cacheDir, contentKeyParts(keyed.key).hex.slice(-SHARD_LENGTH)));

    expect(stats.mode & PERMISSION_BITS).toBe(MODE_RW_OWNER);
  });
});

describe('ParseCache — a bug is not a miss', () => {
  // The `no-blind-catch` split: the fail-soft contract covers the FILESYSTEM
  // refusing (EACCES, ENOSPC, EROFS — pinned above) and a corrupt entry. A
  // `TypeError` thrown from inside the read or write path is neither, and
  // absorbing it as a miss would make the cache quietest exactly when broken.
  const suite = setupParseCacheTestSuite();

  it('get() propagates a non-filesystem error from the read', async () => {
    const bug = new TypeError('simulated defect inside readFile');
    const readFile = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(bug);
    try {
      await expect(suite.makeCache().get(keyedFromText(SIMPLE_DOC))).rejects.toBe(bug);
    } finally {
      readFile.mockRestore();
    }
  });

  it('get() still treats a filesystem refusal on the read as a miss', async () => {
    const refusal = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const readFile = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(refusal);
    try {
      const cache = suite.makeCache();
      expect(await cache.get(keyedFromText(SIMPLE_DOC))).toBeNull();
      expect(cache.stats).toStrictEqual({ hits: 0, misses: 1, writeFailures: 0 });
    } finally {
      readFile.mockRestore();
    }
  });

  it('set() propagates a non-filesystem error from the write, and does not count it', async () => {
    const bug = new TypeError('simulated defect inside writeFile');
    const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(bug);
    try {
      const keyed = keyedFromText(SIMPLE_DOC);
      const cache = suite.makeCache();
      await expect(cache.set(keyed, freshParse(keyed))).rejects.toBe(bug);
      expect(cache.stats.writeFailures).toBe(0);
    } finally {
      writeFile.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Observability — without these counters every equivalence test below is
// theatre: a cache that never hits returns byte-identical results to one that
// always does.
// ---------------------------------------------------------------------------

describe('ParseCache stats', () => {
  const suite = setupParseCacheTestSuite();

  it('starts at zero on a fresh instance', () => {
    expect(suite.makeCache().stats).toStrictEqual({ hits: 0, misses: 0, writeFailures: 0 });
  });

  it('counts the miss first, then counts the hit that follows it', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();

    expect(await cache.get(keyed)).toBeNull();
    expect(cache.stats).toStrictEqual({ hits: 0, misses: 1, writeFailures: 0 });

    await cache.set(keyed, freshParse(keyed));

    expect(await cache.get(keyed)).not.toBeNull();
    // The miss is still on the board: the counters are cumulative, not a
    // per-lookup verdict.
    expect(cache.stats).toStrictEqual({ hits: 1, misses: 1, writeFailures: 0 });
  });

  it.each(MISS_ROUTES)('counts $name as a miss', async ({ arrange }) => {
    const { cache, keyed } = await arrange(suite);

    expect(await cache.get(keyed)).toBeNull();
    expect(cache.stats).toStrictEqual({ hits: 0, misses: 1, writeFailures: 0 });
  });

  it('counts per instance, not per process', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    await suite.makeCache().set(keyed, freshParse(keyed));

    const reader = suite.makeCache();
    await reader.get(keyed);

    expect(reader.stats).toStrictEqual({ hits: 1, misses: 0, writeFailures: 0 });
    expect(suite.makeCache().stats).toStrictEqual({ hits: 0, misses: 0, writeFailures: 0 });
  });
});

/** One bounded parse of `keyed` through `cache` — the dispatcher's cache front. */
function parseKeyedThrough(keyed: KeyedContent, cache: ParseCache): Promise<ParseResult> {
  if (keyed.parserKind === 'none') throw new Error('test fixture: no parser routes a `none` document');
  return parseContentCached(keyed.content, keyed.parserKind, { dispatcher: undefined, cache });
}

describe('the dispatcher\'s cache front (parseContentCached)', () => {
  const suite = setupParseCacheTestSuite('describe');
  // These tests are about the wire transport, the shipped default: pinned so a
  // developer's `VAT_PARSE_TRANSPORT=cache` cannot move them onto the other
  // path. Pinned once for the describe, not per test, so every one-shot pool
  // keys on the same environment and adopts the thread the last one parked.
  beforeAll(() => {
    vi.stubEnv('VAT_PARSE_TRANSPORT', 'wire');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('parses on a cold cache and records the miss', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();

    const result = await parseKeyedThrough(keyed, cache);

    expect(result).toStrictEqual(freshParse(keyed));
    expect(cache.stats).toStrictEqual({ hits: 0, misses: 1, writeFailures: 0 });
  });

  it('serves the second call from the entry the first one filed', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();

    const cold = await parseKeyedThrough(keyed, cache);
    const warm = await parseKeyedThrough(keyed, cache);

    expect(warm).toStrictEqual(cold);
    // Without this line the assertion above holds under an always-miss cache.
    expect(cache.stats).toStrictEqual({ hits: 1, misses: 1, writeFailures: 0 });
  });

  it('round-trips exotic frontmatter through a warm lookup', async () => {
    const keyed = keyedFromText(EXOTIC_FRONTMATTER_DOC);
    const cache = suite.makeCache();

    const cold = await parseKeyedThrough(keyed, cache);
    const warm = await parseKeyedThrough(keyed, cache);

    expect(cache.stats).toStrictEqual({ hits: 1, misses: 1, writeFailures: 0 });
    expect(warm.frontmatter?.['inf']).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(warm.frontmatter?.['nan'])).toBe(true);
    expect(Buffer.isBuffer(warm.frontmatter?.['bin'])).toBe(true);
    expect(warm.links).toStrictEqual(cold.links);
  });

  it('never files frontmatter that refers back into itself: it nests without end', async () => {
    const keyed = keyedFromText(CYCLIC_FRONTMATTER_DOC);
    const cache = suite.makeCache();

    // The worker refuses it for this run (ADR I6: a per-run outcome is never
    // stored), so the second call misses and is refused again.
    await expect(parseKeyedThrough(keyed, cache)).rejects.toMatchObject({ code: 'PARSE_LIMIT_EXCEEDED' });
    await expect(parseKeyedThrough(keyed, cache)).rejects.toMatchObject({ code: 'PARSE_LIMIT_EXCEEDED' });

    expect(cache.stats).toStrictEqual({ hits: 0, misses: 2, writeFailures: 0 });
  });

  it('chooses the parser from keyed.parserKind, on identical bytes', async () => {
    const asMarkdown = keyedFromText(DUAL_PARSER_DOC, 'markdown');
    const asHtml = keyedFromText(DUAL_PARSER_DOC, 'html');
    const cache = suite.makeCache();

    const markdownResult = await parseKeyedThrough(asMarkdown, cache);
    const htmlResult = await parseKeyedThrough(asHtml, cache);

    expect(markdownResult).toStrictEqual(
      parseMarkdownContent(asMarkdown.content, asMarkdown.byteLength),
    );
    expect(htmlResult).toStrictEqual(parseHtmlContent(asHtml.content, asHtml.byteLength));
    // Same bytes, different kind — so different keys, and neither read the
    // other's entry.
    expect(cache.stats).toStrictEqual({ hits: 0, misses: 2, writeFailures: 0 });
  });

  it('keeps the two kinds in separate entries across a warm run', async () => {
    const asMarkdown = keyedFromText(DUAL_PARSER_DOC, 'markdown');
    const asHtml = keyedFromText(DUAL_PARSER_DOC, 'html');
    const cache = suite.makeCache();
    await parseKeyedThrough(asMarkdown, cache);
    await parseKeyedThrough(asHtml, cache);

    const warmMarkdown = await parseKeyedThrough(asMarkdown, cache);
    const warmHtml = await parseKeyedThrough(asHtml, cache);

    expect(cache.stats).toStrictEqual({ hits: 2, misses: 2, writeFailures: 0 });
    expect(hrefsOf(warmMarkdown)).toContain(MARKDOWN_ONLY_HREF);
    expect(hrefsOf(warmHtml)).toContain(HTML_ONLY_HREF);
    expect(hrefsOf(warmMarkdown)).not.toContain(HTML_ONLY_HREF);
  });

  it('never lets one hit alias the next (skill-packager mutates links in place)', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache();
    await parseKeyedThrough(keyed, cache);

    const firstHit = await parseKeyedThrough(keyed, cache);
    const [firstLink] = firstHit.links;
    // Throw rather than skip: a fixture with no links would make this test pass
    // vacuously, which is the failure mode it exists to rule out.
    if (firstLink === undefined) throw new Error('SIMPLE_DOC produced no links to mutate');
    firstLink.resolvedId = 'mutated-downstream';
    const secondHit = await parseKeyedThrough(keyed, cache);

    // Both reads really were hits — a miss would re-parse and hide the aliasing.
    expect(cache.stats).toStrictEqual({ hits: 2, misses: 1, writeFailures: 0 });
    expect(secondHit.links[0]?.resolvedId).toBeUndefined();
    expect(secondHit.links).not.toBe(firstHit.links);
    expect(secondHit.links[0]).not.toBe(firstHit.links[0]);
  });

  it('parses every call when the cache is disabled, counting each as a miss', async () => {
    const keyed = keyedFromText(SIMPLE_DOC);
    const cache = suite.makeCache({ enabled: false });

    const first = await parseKeyedThrough(keyed, cache);
    const second = await parseKeyedThrough(keyed, cache);

    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(cache.stats).toStrictEqual({ hits: 0, misses: 2, writeFailures: 0 });
  });
});

describe('defaultParseCache', () => {
  it('hands back one shared instance, created lazily', () => {
    expect(defaultParseCache()).toBe(defaultParseCache());
  });
});

describe('ParseCache tags the cache root it writes under', () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await fs.mkdtemp(safePath.join(normalizedTmpdir(), 'vat-parse-cache-tag-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeScratchDir(scratch);
  });

  it('writes CACHEDIR.TAG into a fresh VAT_CACHE_DIR on its first write', async () => {
    const root = safePath.join(scratch, 'ci-cache');
    vi.stubEnv(VAT_CACHE_DIR_ENV, root);
    const keyed = keyedFromText(SIMPLE_DOC);
    expect(await new ParseCache({ env: {} }).set(keyed, freshParse(keyed))).toBe(true);
    expect(recogniseVatCacheRoot(root)).toEqual({ kind: 'recognised', by: 'tag' });
  });

  it('does not tag anything when given an explicit directory', async () => {
    const root = safePath.join(scratch, 'ci-cache');
    vi.stubEnv(VAT_CACHE_DIR_ENV, root);
    const keyed = keyedFromText(SIMPLE_DOC);
    const explicit = new ParseCache({ env: {}, cacheDir: safePath.join(scratch, 'explicit') });
    expect(await explicit.set(keyed, freshParse(keyed))).toBe(true);
    expect(recogniseVatCacheRoot(root)).toEqual({ kind: 'absent' });
  });
});
