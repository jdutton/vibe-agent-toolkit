/**
 * `PopulateOptions.cache` end to end — a real corpus, the real driver, and a
 * store double standing in for a backend.
 *
 * ## The oracle is a string diff, not a judgement
 *
 * `store-hydration.ts` reconstructs three context-less tables by *reachability*
 * and calls that reconstruction "a claim, and the claim is falsifiable rather
 * than argued". This file is where it is falsified: `exportProjection` sorts
 * every table by its primary key and redacts the one path that legitimately
 * varies, so a hydrated projection and a freshly populated one are either the
 * same document or they are not. Every hit assertion below is therefore
 * `serializeProjection(hydrated) === serializeProjection(populated)` — one
 * comparison over every table, which no per-table deep-equal could match for
 * either coverage or honesty. A bespoke comparison would have to *choose* which
 * columns to compare, and the columns a hydration bug drops are exactly the ones
 * nobody thinks to list.
 *
 * ## The store double
 *
 * {@link FakeFactStore} (`fake-fact-store.ts`) is deliberately the
 * dumbest store that can answer, and its header says why it lives in this
 * package's tests rather than in `projection-sqlite`. What is under test here
 * is the driver's *reuse rule*, which is backend-independent by construction.
 *
 * ## The fixture writes real files, and says so before it claims anything
 *
 * A population that produced no rows would satisfy every assertion in this file
 * vacuously: an empty projection hydrates to an empty projection, byte for byte,
 * under a completely broken hydration. The first test is therefore a control
 * that pins non-trivial row counts in every table the caching path has to carry,
 * and every later assertion is read against it.
 */


import { writeFile } from 'node:fs/promises';

import { CRAWL_STORE_READ_ID, CRAWL_STORE_WRITE_ID, safePath } from '@vibe-agent-toolkit/utils';
import {
  GitTracker,
} from '@vibe-agent-toolkit/utils/git';
import { EXTENT_SOURCE_ENV } from '@vibe-agent-toolkit/utils/io';
import { __readCrawlTimingSnapshot, __setCrawlTimingForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import type { ContentKey } from '../src/content-key.js';
import { resolveParseLimits } from '../src/parse-limits.js';
import { ContributorRegistry } from '../src/projection/contributor.js';
import { ClosureExtentContributor } from '../src/projection/contributors/closure-extent.js';
import { DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor } from '../src/projection/contributors/filesystem-extent.js';
import { crawlSourceFor, EXTENT_SOURCE_GIT } from '../src/projection/crawl-source.js';
import { serializeProjection } from '../src/projection/export.js';
import { CONTENT_PARSING_SKIP, describeStoreMiss, populate, type PopulationOutcome, storeMissOf } from '../src/projection/merge.js';
import type { Projection } from '../src/projection/projection.js';
import type { ContentDemand } from '../src/projection/realizations.js';
import type { RowSetId } from '../src/projection/row-set-id.js';
import type {
  BlobFactsRead,
  BlobFactsWrite,
  BlobRequest,
  BlobScopedRows,
  BlobScopedTableName,
  ExtentKey,
  ExtentRequest,
  ExtentScopedRows,
  ExtentScopedTableName,
  FactStore,
  MapRowSetsRead,
  ReduceSubjectId,
  ReduceWrite,
  RowSetRead,
  RowSetGroup,
  RowSetRequest,
  RowSetWrite,
  StoreAttachTarget,
} from '../src/projection/store.js';
import { PROJECTION_STORE_READ_FAILED_CODE } from '../src/projection/stored-reads.js';
import type { JsonValue } from '../src/schemas/projection-shared.js';

import { FailingBlobStore, FakeFactStore, noDatabaseFile, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { inOwnRun } from './helpers/population-run.js';
import { setupSubdirTestSuite, useCorpusSuite } from './test-helpers.js';

/** A self-referencing YAML anchor: it nests without end, so `outputDepth` refuses it at once. */
const CYCLIC_FRONTMATTER_DOC = '---\ncyc: &anchor\n  self: *anchor\n---\n\n# Cyclic\n';

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const suite = setupSubdirTestSuite('projection-store-roundtrip-');

const SKILL_KIND = 'skill';
const EXTENT_NAME = 'foo-bundle';

/** The id the driver charges the closure contributor under. */
const CLOSURE_ID = `closure:${EXTENT_NAME}`;

/** The id the driver charges the filesystem contributor under. */
const FILESYSTEM_ID = 'builtin:filesystem';

const NESTED_DIR = 'skills/foo';
const ROOT_DOC = 'skills/foo/SKILL.md';
const DOC_B = 'skills/foo/b.md';
const DOC_C = 'skills/foo/c.md';

/**
 * A chain `SKILL.md → b.md → c.md`.
 *
 * More than one edge on purpose: a one-edge closure would reach the same extent
 * whether the driver followed `blob_references` or merely admitted the declared
 * root, so the fixture could not tell a served closure from an empty one — which
 * is the precise failure the blob-coverage rule exists to catch.
 */
const CORPUS: readonly { readonly path: string; readonly content: string }[] = [
  { path: ROOT_DOC, content: '---\nname: foo\n---\n\n# Foo\n\nSee [b](./b.md).\n' },
  // The `paths:` is a harness-read `harness_blob_facts.paths` value the round trip must bring back.
  { path: DOC_B, content: '---\npaths: "skills/**, docs/*.md"\n---\n# B\n\nOn to [c](./c.md).\n' },
  // The `@b.md` is no link and no closure edge here; it is a Claude import, so the
  // blob tier carries a `harness_blob_imports` row the round trip must bring back.
  { path: DOC_C, content: '# C\n\nNothing links out of here. See @b.md, though.\n' },
  // The harness facts are derived only for what Claude Code REACHES, so a memory
  // file has to reach B and C for the blob tier to carry any `harness_blob_*`
  // rows for the round trip to bring back.
  { path: 'CLAUDE.md', content: '# Acme widgets\n\n@skills/foo/b.md\n\n@skills/foo/c.md\n' },
];

/**
 * The tree hash this suite's runs share.
 *
 * An opaque string, which is exactly what {@link ExtentKey.treeHash} promises:
 * the store neither produces nor interprets it, so a test does not need git to
 * exercise the key.
 */
const TREE_HASH = 'tree-0000000000000000000000000000000000000000';

/** A second tree hash, naming a corpus this suite never populates. */
const OTHER_TREE_HASH = 'tree-1111111111111111111111111111111111111111';

/** The declaration the closure contributor runs under. */
const FULL_DEPTH_DECLARATION: JsonValue = {
  kind: SKILL_KIND,
  closureFrom: ROOT_DOC,
  follow: ['markdown-link'],
  maxDepth: 'full',
};

/**
 * The same declaration bounded to one hop.
 *
 * One id, two questions — §7.3's closure primitive is a generic contributor
 * handed a declaration, so `parameterSet` and not `contributorId` is what
 * separates them.
 */
const ONE_HOP_DECLARATION: JsonValue = { ...FULL_DEPTH_DECLARATION, maxDepth: 1 };

/** What a {@link BrokenFactStore} throws. */
const STORE_FAILURE = 'the projection store is unreachable';

/**
 * A store that fails the way a real one fails: on the read, before anything else
 * has happened.
 *
 * Every method throws, so no test can accidentally pass by reaching a working
 * one behind it.
 */
class BrokenFactStore implements FactStore {
  /** @returns Never */
  async writeBlobFacts(): Promise<void> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readBlobFacts(): Promise<BlobFactsRead<BlobScopedTableName>> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async writeRowSets(): Promise<never> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readRowSets(): Promise<never> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readMapRowSets(): Promise<never> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readReduces(): Promise<never> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async writeReduces(): Promise<boolean> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readReducedRows(): Promise<never> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async writeExtent(): Promise<void> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async readExtent(): Promise<ExtentScopedRows | undefined> {
    throw new Error(STORE_FAILURE);
  }

  /** @returns Never */
  async close(): Promise<void> {
    throw new Error(STORE_FAILURE);
  }

  /** No database file to attach. */
  attachedTo(): never {
    return noDatabaseFile();
  }
}

/**
 * A store holding every blob row but the harness tables' — the state another
 * root's run leaves behind when it filed the same bytes without reaching them.
 * Delegates everything else to a real double.
 */
class HarnesslessFactStore implements FactStore {
  /**
   * @param inner - The store whose answers are served, minus the harness rows
   */
  constructor(private readonly inner: FactStore) {}

  /** @param write - Passed through */
  writeBlobFacts(write: BlobFactsWrite): Promise<void> {
    return this.inner.writeBlobFacts(write);
  }

  /**
   * @param contentKeys - The keys to look up
   * @param request - Passed through
   * @returns What the inner store holds, with both harness tables empty, and its presence
   */
  async readBlobFacts<Table extends BlobScopedTableName>(
    contentKeys: readonly ContentKey[],
    request: BlobRequest<Table>,
  ): Promise<BlobFactsRead<Table>> {
    const read = await this.inner.readBlobFacts(contentKeys, request);
    const held: Record<string, readonly unknown[]> = { ...read.rows };
    for (const table of ['harnessBlobFacts', 'harnessBlobImports']) {
      if (table in held) held[table] = [];
    }
    return { rows: held as unknown as Pick<BlobScopedRows, Table>, present: read.present };
  }

  /** @param write - Passed through */
  writeRowSets(write: RowSetWrite): Promise<number> {
    return this.inner.writeRowSets(write);
  }

  /**
   * @param ids - Passed through
   * @param request - Passed through
   * @returns The inner store's row sets
   */
  readRowSets<Table extends string>(ids: readonly RowSetId[], request: RowSetRequest<Table>): Promise<RowSetRead<Table>> {
    return this.inner.readRowSets(ids, request);
  }

  /**
   * @param groups - Passed through
   * @returns What the inner store holds of them
   */
  readMapRowSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]> {
    return this.inner.readMapRowSets(groups);
  }

  /**
   * @param subjects - Passed through
   * @param limit - Passed through
   * @returns The inner store's candidates
   */
  readReduces(subjects: readonly ReduceSubjectId[], limit: number): ReturnType<FactStore['readReduces']> {
    return this.inner.readReduces(subjects, limit);
  }

  /**
   * @param writes - Passed through
   * @param held - Passed through
   */
  writeReduces(writes: readonly ReduceWrite[], held: readonly string[]): Promise<boolean> {
    return this.inner.writeReduces(writes, held);
  }

  /**
   * @param keys - Passed through
   * @param relation - Passed through
   * @returns The inner store's rows
   */
  readReducedRows(keys: readonly string[], relation: string): ReturnType<FactStore['readReducedRows']> {
    return this.inner.readReducedRows(keys, relation);
  }

  /**
   * @param key - Passed through
   * @param rows - Passed through
   */
  writeExtent(key: ExtentKey, rows: ExtentScopedRows): Promise<void> {
    return this.inner.writeExtent(key, rows);
  }

  /**
   * @param key - Passed through
   * @param request - Passed through
   * @returns The inner store's extent
   */
  readExtent<Table extends ExtentScopedTableName>(key: ExtentKey, request: ExtentRequest<Table>): Promise<Pick<ExtentScopedRows, Table> | undefined> {
    return this.inner.readExtent(key, request);
  }

  /** @returns The inner store's close */
  close(): Promise<void> {
    return this.inner.close();
  }

  attachedTo<T>(target: StoreAttachTarget, schema: string, work: () => T): T {
    return this.inner.attachedTo(target, schema, work);
  }
}

// ---------------------------------------------------------------------------
// Driving the corpus
// ---------------------------------------------------------------------------

/**
 * The filesystem extent alone — a population that reads no blob table.
 *
 * @param contentDemand - What this registration asks be keyed, or omitted to
 *   register under `DEFAULT_CONTENT_DEMAND`, the demand every resources lane uses
 * @returns A registry holding one contributor
 */
function filesystemOnly(contentDemand?: ContentDemand): ContributorRegistry {
  const registry = new ContributorRegistry();
  registry.register(new FilesystemExtentContributor((at) => crawlSourceFor(at, []), contentDemand ?? DEFAULT_CONTENT_DEMAND));
  return registry;
}

/** The filesystem extent plus a closure over it — the two-contributor question. */
function filesystemAndClosure(): ContributorRegistry {
  const registry = filesystemOnly();
  registry.register(new ClosureExtentContributor(EXTENT_NAME, SKILL_KIND));
  return registry;
}

/** What one population run is asked to do. */
interface RunRequest {
  /** What the cache reports when asked whether the tree still matches its key. Default true. */
  readonly treeUnchanged?: boolean;
  /** The contributors to register. */
  readonly registry: ContributorRegistry;
  /** The store to cache through, or omitted to run with no cache at all. */
  readonly store?: FactStore;
  /** Which tree the store is keyed on; defaults to {@link TREE_HASH}. */
  readonly treeHash?: string;
  /** The closure declaration; defaults to {@link FULL_DEPTH_DECLARATION}. */
  readonly declaration?: JsonValue;
  /** `'skip'` to decline content parsing; omitted to parse. */
  readonly contentParsing?: typeof CONTENT_PARSING_SKIP;
  /**
   * A git oracle to populate under, or omitted for the tracker-less run.
   *
   * An AMBIENT input: it reaches the filesystem contributor through
   * `ProjectionBase` rather than through any parameter set, and it decides every
   * realization's `gitignored`. That is why it has to be part of the store key.
   */
  readonly gitTracker?: GitTracker;
}

/** What one population run produced, and what it cost. */
interface Run {
  /** The projection itself, for row-count controls. */
  readonly projection: Projection;
  /** Where `populate()` says the projection came from, and what it did with the store. */
  readonly outcome: PopulationOutcome;
  /** {@link serializeProjection} of it — the oracle every hit is compared on. */
  readonly document: string;
  /**
   * One entry per contributor invocation, `id@pass`.
   *
   * Empty is the observable signature of a hit: `populate` short-circuits before
   * the builder exists, so nothing can have run.
   */
  readonly contributorRuns: readonly string[];
}

/**
 * Populate the fixture corpus.
 *
 * @param request - Registry, cache, declaration and blob setting
 * @returns The projection, its document, and every contributor invocation
 */
async function run(request: RunRequest): Promise<Run> {
  const contributorRuns: string[] = [];
  const { projection, outcome } = await inOwnRun(populate, {
    root: suite.tempDir,
    registry: request.registry,
    // Handed on every run, registered or not: `requestedContributors` reads the
    // registry and ignores a parameter set nobody claims, so one constant keeps
    // the filesystem contributor's own parameter set at `null` across every arm.
    parameters: { [CLOSURE_ID]: request.declaration ?? FULL_DEPTH_DECLARATION },
    onContributorTiming: (timing) => {
      contributorRuns.push(`${timing.contributorId}@${timing.pass}`);
    },
    ...(request.store === undefined
      ? {}
      : {
        cache: {
          store: request.store,
          treeHash: request.treeHash ?? TREE_HASH,
          treeUnchanged: () => request.treeUnchanged ?? true,
        },
      }),
    ...(request.contentParsing === undefined ? {} : { contentParsing: request.contentParsing }),
    ...(request.gitTracker === undefined ? {} : { gitTracker: request.gitTracker }),
  });
  return { projection, outcome, document: serializeProjection(projection), contributorRuns };
}

/** Where this suite points the crawl-timing seam. Beneath the fixture, removed with it. */
function dumpDir(): string {
  return safePath.join(suite.tempDir, '.crawl-dumps');
}

/**
 * The synthetic store ids the timing seam has accumulated so far.
 *
 * @returns `projection-store:read` and/or `projection-store:write`, in the order filed
 */
function storeTimingIds(): string[] {
  return __readCrawlTimingSnapshot()
    .entries.map((entry) => entry.contributorId)
    .filter((id) => id === CRAWL_STORE_READ_ID || id === CRAWL_STORE_WRITE_ID);
}

// ---------------------------------------------------------------------------

describe('populate through a projection store', () => {
  useCorpusSuite(suite, [NESTED_DIR], CORPUS);

  afterEach(() => {
    // Module-level state shared by every test in this file. An enabled seam
    // would leak into the next test and make its counts unreadable — and a
    // suite that only passes in isolation is the signature of exactly that.
    __setCrawlTimingForTest(null);
    // Same hazard, different global: `crawlSourceSelector` reads this at each
    // call, so a test that sets it and does not clear it silently changes the
    // store key of every test after it.
    delete process.env[EXTENT_SOURCE_ENV];
  });

  describe('the fixture', () => {
    it('produces a non-trivial projection, so no later assertion can pass vacuously', async () => {
      // Read this first. Every claim below is of the form "hydrated equals
      // populated", and an empty projection satisfies all of them under a
      // completely broken hydration. These counts are the negative control that
      // makes the rest of the file mean something.
      const { projection } = await run({ registry: filesystemAndClosure() });

      // Two contexts: the filesystem extent, and the closure over it.
      expect(projection.resolutionContexts).toHaveLength(2);
      expect(projection.zoneProvenance).toHaveLength(2);
      // Three documents, realized in both extents, plus the directories.
      expect(projection.resourceRealizations.length).toBeGreaterThan(CORPUS.length);
      expect(projection.resources.length).toBeGreaterThanOrEqual(CORPUS.length);
      // The closure admitted more than its declared root, which is what proves
      // the edges were followed rather than the extent reduced to one file.
      expect(projection.resourceExtents.length).toBeGreaterThan(CORPUS.length);
      // The blob tier is populated and the reference graph is real — two edges,
      // `SKILL.md → b.md → c.md`.
      expect(projection.blobs.length).toBeGreaterThanOrEqual(CORPUS.length);
      expect(projection.blobReferences.length).toBeGreaterThanOrEqual(2);
      expect(projection.blobSections.length).toBeGreaterThan(0);
      expect(projection.harnessBlobImports.length).toBeGreaterThan(0);
      expect(projection.harnessBlobFacts.some((row) => row.paths !== null)).toBe(true);
      // And the roots row the driver places itself.
      expect(projection.roots).toHaveLength(1);
    });
  });

  describe('the round trip', () => {
    it('hydrates a byte-identical document from the store on a second run over the same tree', async () => {
      // The whole design in one assertion. `selectRequestedRows` rebuilds
      // `roots`, `resources` and `resourceTags` by reachability rather than by
      // reading them back under a context, and this is where that reconstruction
      // is falsified: a single dropped or surplus row moves the document.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const populated = await run({ registry: filesystemAndClosure(), store });
      const hydrated = await run({ registry: filesystemAndClosure(), store });

      // The hit is asserted FIRST, and it is not decoration. Measured against a
      // store double whose `readExtent` always answers `undefined`, the document
      // comparison below stays GREEN — because two correct full populations of an
      // unchanged tree also produce identical documents. The oracle can prove a
      // hydration wrong; only the absence of contributor work can prove a
      // hydration HAPPENED.
      expect(hydrated.contributorRuns).toEqual([]);
      expect(hydrated.document).toBe(populated.document);
    });

    it('runs no contributor at all when the store answers the run', async () => {
      // Identical documents alone would not prove a hit — a correct re-population
      // produces the identical document too, which is what makes this file's
      // oracle usable in the first place. The saving is only observable as work
      // that did not happen.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const populated = await run({ registry: filesystemAndClosure(), store });
      const hydrated = await run({ registry: filesystemAndClosure(), store });

      expect(populated.contributorRuns).toContain(`${FILESYSTEM_ID}@1`);
      expect(populated.contributorRuns.length).toBeGreaterThan(1);
      expect(hydrated.contributorRuns).toEqual([]);
    });

    it('writes both tiers on the miss and neither on the hit', async () => {
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);

      await run({ registry: filesystemAndClosure(), store });
      expect(store.writeBlobFactsCalls).toBe(1);
      expect(store.writeExtentCalls).toBe(1);

      await run({ registry: filesystemAndClosure(), store });
      // A hit reads both tiers — the blob read is how coverage is checked — but
      // it must write neither. A store that rewrote what it just served would
      // turn every hit into the cost it was supposed to avoid.
      expect(store.writeBlobFactsCalls).toBe(1);
      expect(store.writeExtentCalls).toBe(1);
      expect(store.readExtentCalls).toBe(2);
    });

    it('reports a written miss and then a hit, so provenance is the outcome and not a contributor count', async () => {
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const populated = await run({ registry: filesystemAndClosure(), store });
      const hydrated = await run({ registry: filesystemAndClosure(), store });

      expect(populated.outcome).toEqual({ population: 'derived', stored: 'written' });
      expect(hydrated.outcome).toEqual({ population: 'store', stored: 'hit' });
    });

    it('counts and names the store miss a persisting refusal costs every run (I10)', async () => {
      // A refused parse is filed nowhere (I6), so its key is held by no store
      // and every run re-derives the whole population while it persists. That
      // cost is allowed only counted and named: never a silent miss.
      //
      // Refused at its nesting depth: a self-referencing YAML anchor nests
      // without end, so `outputDepth` stops it at once. Which limit refuses is
      // not under test, and a row-cap breach parses 16,385 links on every run
      // (~0.8 s each here, past the 15 s test timeout on a loaded CI box). Not
      // the input cap: a file past it is refused by its size before it is read,
      // an `oversize` row the store holds (the test below).
      await writeFile(safePath.join(suite.tempDir, 'deep.md'), CYCLIC_FRONTMATTER_DOC, 'utf-8');
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);

      const cold = await run({ registry: filesystemAndClosure(), store });
      const warm = await run({ registry: filesystemAndClosure(), store });

      // The cold run met no stored extent, so no refusal caused its miss.
      expect(cold.outcome).toEqual({ population: 'derived', stored: 'written' });
      expect(warm.outcome).toEqual({ population: 'derived', stored: 'written', storeMiss: { refusedPairs: 1 } });
      expect(describeStoreMiss(storeMissOf(warm.outcome))).toBe(
        'store miss: 1 refused pair is held by no store, so the whole population was re-derived; it is re-derived on every run while the refusal persists',
      );
      expect(describeStoreMiss(storeMissOf(cold.outcome))).toBeUndefined();
    });

    it('holds a file past the input cap as a row, so it costs no store miss', async () => {
      // Refused by its size before a byte is read, as the parse would refuse it:
      // an `oversize` realization with no key, not a refused pair. The cap is in
      // the store key, so the verdict is a fact the store may hold.
      await writeFile(safePath.join(suite.tempDir, 'huge.md'), 'x'.repeat(resolveParseLimits(undefined).inputBytes + 1), 'utf-8');
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);

      const cold = await run({ registry: filesystemAndClosure(), store });
      const warm = await run({ registry: filesystemAndClosure(), store });

      expect(cold.outcome).toEqual({ population: 'derived', stored: 'written' });
      expect(warm.outcome).toEqual({ population: 'store', stored: 'hit' });
      expect(warm.document).toBe(cold.document);
    });
  });

  describe('off by default', () => {
    it('produces the identical document with no cache supplied at all', async () => {
      // The guarantee that lets the option ship dark: a run with no `cache` is
      // the run that shipped, byte for byte. Compared against the CACHED MISS
      // rather than the hit, because the miss is the arm that also writes — a
      // driver that mutated the projection on its way into the store would show
      // up here and nowhere else.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const uncached = await run({ registry: filesystemAndClosure() });
      const missed = await run({ registry: filesystemAndClosure(), store });

      expect(missed.document).toBe(uncached.document);
    });

    it('never reaches a store it was not handed', async () => {
      // Cheap, and it pins the thing an eventual "default store" would break:
      // a store the caller did not opt into must not be consulted, or a stale
      // process-wide cache starts answering runs that never asked for one.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);

      await run({ registry: filesystemAndClosure() });

      expect(store.readExtentCalls).toBe(0);
      expect(store.writeExtentCalls).toBe(0);
      expect(store.readBlobFactsCalls).toBe(0);
      expect(store.writeBlobFactsCalls).toBe(0);
    });

    it('reports a derived population with no store', async () => {
      const uncached = await run({ registry: filesystemAndClosure() });

      expect(uncached.outcome).toEqual({ population: 'derived', stored: 'no-store' });
    });
  });

  describe('ambient inputs the parameter sets do not name', () => {
    // 🪤 The reuse rule compares `(contributorId, parameterSet)`, and
    // `FilesystemExtentContributor` has a FIXED id that always runs under
    // `null`. Two inputs it actually reads appear in no parameter set at all —
    // the git tracker (through `ProjectionBase`) and `VAT_EXTENT_SOURCE`
    // (through `crawlSourceFor`) — so before `storeKeyFor` folded them in, two
    // runs asking one question got each other's answer: same key, same
    // provenance rows, materially different realizations, exit 0.
    //
    // These assert the SEPARATION, which is the store's job. That the rows
    // genuinely differ is the filesystem extent's own business and is pinned by
    // its own suites; conflating the two here would make these tests fail for
    // reasons that have nothing to do with the key.

    it('misses when one run had a git oracle and the other did not', async () => {
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const tracker = new GitTracker(suite.tempDir);
      await tracker.initialize();

      await run({ registry: filesystemAndClosure(), store, gitTracker: tracker });
      const trackerless = await run({ registry: filesystemAndClosure(), store });

      // A hit here would hand a tracker-less run rows whose `gitignored` column
      // was decided by an oracle it never had — or, in the other direction,
      // admit the ignored half of a tree because the stored run could not see it.
      expect(trackerless.contributorRuns.length).toBeGreaterThan(0);
      expect(store.writeExtentCalls).toBe(2);
    });

    it('misses when the two runs selected different enumerators', async () => {
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });

      process.env[EXTENT_SOURCE_ENV] = EXTENT_SOURCE_GIT;
      const viaGit = await run({ registry: filesystemAndClosure(), store });

      // The key folds the raw SELECTOR, not the effective source, so this
      // separates even where both would resolve to the walk. Over-separating is
      // the safe direction: the cost is one cold run, and the alternative is a
      // confidently wrong membership.
      expect(viaGit.contributorRuns.length).toBeGreaterThan(0);
      expect(store.writeExtentCalls).toBe(2);
    });

    it('misses when the stored run deliberately keyed no content and this one needs it', async () => {
      // 🚨 The THIRD ambient input, and the one the blob-coverage rule cannot
      // catch. `contentDemand` is a CONSTRUCTOR argument on the filesystem
      // extent, deliberately not a parameter set — `DECLINE_IGNORED`'s docstring
      // argues it "changes what a row says, never which rows exist", so it is
      // absent from `zone_provenance` and the reuse rule cannot see it.
      //
      // That argument is incomplete in exactly one direction. A `'deferred'`
      // registration keys NOTHING, so its realizations carry
      // `contentState: 'deferred'` and `keyedContentKeys` returns the empty
      // list — which makes `blobFactsCover` vacuously TRUE. The guard that
      // exists to stop a blob-reading run accepting a content-less extent
      // passes it, because there are no keys to fail on.
      //
      // So a deriving run hits an extent that names no bytes, hydrates four
      // empty blob tables, and reports success. That is the silent-emptiness
      // failure the coverage rule was written for, arriving by the one route it
      // does not cover — and it is reachable by default the moment two lanes
      // over one tree ask the same registered question under different demands.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const deferred = await run({
        registry: filesystemOnly('deferred'),
        store,
        contentParsing: CONTENT_PARSING_SKIP,
      });
      // The stored extent is real and non-empty — it simply names no content.
      // Without this the assertion below could pass on an extent that was never
      // written at all.
      expect(deferred.projection.resourceRealizations.length).toBeGreaterThan(0);
      expect(store.writeExtentCalls).toBe(1);

      const deriving = await run({ registry: filesystemOnly(), store });

      expect(deriving.contributorRuns).toContain(`${FILESYSTEM_ID}@1`);
      expect(deriving.projection.blobs.length).toBeGreaterThan(0);
      expect(store.writeExtentCalls).toBe(2);
    });

    it('still hits when both runs asked for the same demand, so the demand did not simply stop matching', async () => {
      // The control for the miss above, and it is what stops the fix being "add
      // something that never matches". Two `'deferred'` runs are one question
      // and must still share an answer.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const first = await run({
        registry: filesystemOnly('deferred'),
        store,
        contentParsing: CONTENT_PARSING_SKIP,
      });
      const second = await run({
        registry: filesystemOnly('deferred'),
        store,
        contentParsing: CONTENT_PARSING_SKIP,
      });

      expect(second.contributorRuns).toEqual([]);
      expect(second.document).toBe(first.document);
    });

    it('still hits when the ambient inputs match, so the key did not simply stop working', async () => {
      // The control. Without it, the two misses above are satisfied by a key
      // that never matches anything — which is the failure mode a
      // separation test cannot otherwise distinguish from success.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const tracker = new GitTracker(suite.tempDir);
      await tracker.initialize();

      const first = await run({ registry: filesystemAndClosure(), store, gitTracker: tracker });
      const second = await run({ registry: filesystemAndClosure(), store, gitTracker: tracker });

      expect(second.contributorRuns).toEqual([]);
      expect(second.document).toBe(first.document);
    });
  });

  describe('what makes a stored extent an answer to THIS run', () => {
    it('misses when the tree hash names a different tree', async () => {
      // `ExtentKey` is `(rootId, treeHash)` and both halves are load-bearing. A
      // hash that matched loosely would serve one tree's rows for another's, and
      // the rows would be internally consistent — the worst kind of wrong.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });

      const other = await run({
        registry: filesystemAndClosure(),
        store,
        treeHash: OTHER_TREE_HASH,
      });

      expect(other.contributorRuns.length).toBeGreaterThan(0);
      expect(store.writeExtentCalls).toBe(2);
    });

    it('files NO extent when the tree moved while it was being derived', async () => {
      // ⛔ The key is the hash taken when the run STARTED; the rows are what it
      // READ. An edit landing between the two filed the edited rows under the
      // unedited key, and once the edit was reverted every later run was served
      // them — a wrong answer that outlived the edit that caused it.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const moved = await run({ registry: filesystemAndClosure(), store, treeUnchanged: false });

      expect(store.writeExtentCalls).toBe(0);
      // The silent skip is a named outcome, so a caller cannot read it as a write.
      expect(moved.outcome).toEqual({ population: 'derived', stored: 'skipped-tree-changed' });

      // Nothing was filed, so the same key is a miss rather than a stale hit.
      const next = await run({ registry: filesystemAndClosure(), store });
      expect(next.contributorRuns.length).toBeGreaterThan(0);
      // The positive control: an unmoved tree files, so the zero above is the
      // guard and not a store that never writes.
      expect(store.writeExtentCalls).toBe(1);
    });

    it('misses when the run registered a contributor the stored extent never ran', async () => {
      // The key names a TREE, never a QUESTION. A stored filesystem extent
      // answers half of `{filesystem, closure}`, and half an answer here is a
      // projection whose closure extent is its own declared root — populated,
      // plausible and wrong.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemOnly(), store });

      const broader = await run({ registry: filesystemAndClosure(), store });

      expect(broader.contributorRuns).toContain(`${FILESYSTEM_ID}@1`);
      expect(broader.contributorRuns).toContain(`${CLOSURE_ID}@1`);
    });

    it('hits a broader stored extent while handing back none of the extra contributor rows', async () => {
      // The strongest assertion in the file, and the one the superset-hydration
      // bug breaks. A stored `{filesystem, closure}` extent DOES answer a
      // `{filesystem}` run — the narrower question is contained in it — but
      // `buildResourcePopulation` walks `resourceRealizations` with no extent
      // filter at all, so handing back the closure's re-realization of the same
      // files would show the caller paths no contributor of its own realized.
      //
      // Asserted as equality against a fresh filesystem-only populate rather
      // than as "no row mentions the closure context", because the latter would
      // miss a dropped row, a duplicated identity, or a surplus `resourceTags`
      // entry that the reachability reconstruction dragged along.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const bare = await run({ registry: filesystemOnly() });
      await run({ registry: filesystemAndClosure(), store });

      const narrowed = await run({ registry: filesystemOnly(), store });

      expect(narrowed.contributorRuns).toEqual([]);
      expect(narrowed.document).toBe(bare.document);
    });

    it('misses when a contributor of the same id ran under a different parameter set', async () => {
      // One id, two questions. §7.3's closure primitive is a generic contributor
      // handed a declaration, so `closure:foo-bundle` at `maxDepth: 'full'` and
      // at `maxDepth: 1` are different extents wearing one name — and reusing
      // one for the other returns a confidently wrong membership.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });

      const bounded = await run({
        registry: filesystemAndClosure(),
        store,
        declaration: ONE_HOP_DECLARATION,
      });

      expect(bounded.contributorRuns).toContain(`${CLOSURE_ID}@1`);
      expect(store.writeExtentCalls).toBe(2);
    });
  });

  describe('blob coverage', () => {
    it('misses a blob tier that covers every key but lacks a reached blob\'s harness facts', async () => {
      // The harness facts are derived lazily and written per `(blob, harness)`,
      // so a blob tier can hold every key's `blobs` row and still lack the
      // facts of a blob THIS tree reaches. Served, that absence would throw at
      // the first strict reader; `blobFactsCover` alone calls it a hit.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const populated = await run({ registry: filesystemAndClosure(), store });
      expect(populated.projection.harnessBlobFacts.length).toBeGreaterThan(0);

      const second = await run({ registry: filesystemAndClosure(), store: new HarnesslessFactStore(store) });

      expect(second.contributorRuns).toContain(`${FILESYSTEM_ID}@1`);
      expect(second.document).toBe(populated.document);
    });

    it('misses an extent stored by a run that declined to derive blobs', async () => {
      // A `'skip'` run still writes its extent — that is what lets the next
      // command share the enumeration — but that extent names content keys the
      // blob tier does not hold. Accepting it would reduce every closure extent
      // to its own declared root, converge on iteration one, and report success:
      // the silent-emptiness failure arriving through the cache.
      //
      // The registry is filesystem-only on BOTH arms, because a registered blob
      // reader makes `'skip'` throw outright — the miss under test is the one
      // that survives that refusal.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const skipped = await run({ registry: filesystemOnly(), store, contentParsing: CONTENT_PARSING_SKIP });
      expect(skipped.projection.blobs).toStrictEqual([]);
      expect(store.writeExtentCalls).toBe(1);
      // Not written at all, rather than written empty: "nothing to say about
      // blobs" and "there are none" are different facts.
      expect(store.writeBlobFactsCalls).toBe(0);

      const deriving = await run({ registry: filesystemOnly(), store });

      // One read: the extent hit's coverage read finds the keys uncovered and
      // misses, and derivation reuses what that read decoded through the
      // run's one store reader (`stored-reads.ts`) instead of reading
      // the same keys again.
      expect(store.readBlobFactsCalls).toBe(1);
      expect(deriving.contributorRuns).toContain(`${FILESYSTEM_ID}@1`);
      expect(deriving.projection.blobs.length).toBeGreaterThan(0);
      expect(store.writeBlobFactsCalls).toBe(1);
    });

    it('hits with four empty blob tables when the reading run also declines', async () => {
      // The mirror, and it is what keeps `'skip'` honest on both paths: a run
      // that declined to derive the tier must also decline to read it back, or a
      // hit would hand it four tables a populate would have left empty and
      // hydrated would stop being indistinguishable from populated.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      const populated = await run({ registry: filesystemOnly(), store, contentParsing: CONTENT_PARSING_SKIP });

      const hydrated = await run({ registry: filesystemOnly(), store, contentParsing: CONTENT_PARSING_SKIP });

      expect(hydrated.contributorRuns).toEqual([]);
      expect(hydrated.projection.blobs).toStrictEqual([]);
      expect(hydrated.projection.blobReferences).toStrictEqual([]);
      expect(hydrated.projection.blobSections).toStrictEqual([]);
      expect(hydrated.projection.blobConditions).toStrictEqual([]);
      expect(hydrated.document).toBe(populated.document);
      // The blob tier was never asked, which is the observable half of "declined
      // to read it back" — an empty answer from a read that DID happen would
      // look identical in the rows.
      expect(store.readBlobFactsCalls).toBe(0);
    });

    it('refuses an unsound skip before asking the store, however good an answer it holds', async () => {
      // `populate` resolves the blob decision FIRST, deliberately ahead of the
      // cache read: `'skip'` with a registered blob reader throws, and a run that
      // would have been refused must not be served from a store instead. The
      // soundness of the request is a property of the registry — a caller must
      // not be able to launder an unsound run through a warm cache.
      //
      // The unchanged read count is the whole assertion. A refusal that happened
      // AFTER the read would throw the identical error and pass a test that only
      // checked `rejects`.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });
      const readsBeforeTheRefusal = store.readExtentCalls;

      await expect(run({ registry: filesystemAndClosure(), store, contentParsing: CONTENT_PARSING_SKIP }))
        .rejects.toThrow(CLOSURE_ID);

      expect(store.readExtentCalls).toBe(readsBeforeTheRefusal);
    });
  });

  describe('a failing store', () => {
    it('surfaces the store error instead of quietly re-deriving', async () => {
      // Deliberately NOT recoverable. A cache is recoverable by definition, so
      // swallowing this is tempting — and it is also how a store that has failed
      // to write for a week goes unnoticed while every run pays full price and
      // reports success. The whole value of the cache is unobservable from the
      // outside; only the error is.
      await expect(run({ registry: filesystemAndClosure(), store: new BrokenFactStore() }))
        .rejects.toThrow(STORE_FAILURE);
    });

    it('refuses a hit whose blob tier cannot be read as the store\'s read failure, whatever errno it carries', async () => {
      // The same code the stored admission refuses with, so every verb that reads the
      // tier back publishes one refusal for one failure, never the errno as a file's.
      const store = new FailingBlobStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });
      store.failBlobs = true;

      await expect(run({ registry: filesystemAndClosure(), store }))
        .rejects.toMatchObject({ code: PROJECTION_STORE_READ_FAILED_CODE, cause: store.failure });
    });
  });

  describe('the timing rows', () => {
    it('files a read row and a write row on a miss', async () => {
      __setCrawlTimingForTest(dumpDir());

      await run({ registry: filesystemAndClosure(), store: new FakeFactStore(WIDE_STORE_BUDGETS) });

      expect(storeTimingIds()).toEqual([CRAWL_STORE_READ_ID, CRAWL_STORE_WRITE_ID]);
    });

    it('files a read row and NO write row on a hit', async () => {
      // The pair is what makes a dump readable: read-and-no-write is a hit,
      // both is a miss that paid twice, neither is a run with no store. Without
      // the read row a hit is indistinguishable from a subject that exercised
      // nothing at all — which has already turned one A/B into a measurement of
      // noise.
      const store = new FakeFactStore(WIDE_STORE_BUDGETS);
      await run({ registry: filesystemAndClosure(), store });

      // Re-arming clears the accumulators, so what follows is the hit alone.
      __setCrawlTimingForTest(dumpDir());
      await run({ registry: filesystemAndClosure(), store });

      expect(storeTimingIds()).toEqual([CRAWL_STORE_READ_ID]);
      // And nothing else is charged either — a hit runs no contributor and no
      // blob stage, so the read row is the entire dump.
      expect(__readCrawlTimingSnapshot().entries).toHaveLength(1);
      expect(__readCrawlTimingSnapshot().entries[0]?.stratum).toBe('base');
      expect(__readCrawlTimingSnapshot().entries[0]?.pass).toBe(1);
    });

    it('files neither row when the run has no store', async () => {
      __setCrawlTimingForTest(dumpDir());

      await run({ registry: filesystemAndClosure() });

      expect(storeTimingIds()).toEqual([]);
    });
  });
});
