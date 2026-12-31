import { mkdir, writeFile } from 'node:fs/promises';
// `dirname` only — `join`/`resolve`/`relative` are ESLint-banned in favour of
// `safePath`, which has no `dirname` because it never needed one.
import { dirname } from 'node:path';

import { compareCodeUnits, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { GitTracker, runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { computeContentKey } from '../src/content-key.js';
import { AST_SYNTACTIC_FORMS } from '../src/projection/blob-references.js';
import { buildClaudeContextPopulation } from '../src/projection/claude-context-population.js';
import { type PopulationCache, type RealizedContentKeys, type TreePopulationOptions } from '../src/projection/merge.js';
import type { QueryPopulateResult } from '../src/projection/query-projection.js';
import {
  buildResourcePopulation,
  buildResourceProjection,
  type ResourcePopulationSource,
} from '../src/projection/resource-population.js';
import { emptyBlobRows } from '../src/projection/store-hydration.js';
import { ALL_BLOB_REQUEST } from '../src/projection/store.js';
import type {
  BlobFactsRead,
  BlobFactsWrite,
  BlobScopedTableName,
  ExtentKey,
  ExtentRequest,
  ExtentScopedRows,
  ExtentScopedTableName,
  FactStore,
} from '../src/projection/store.js';
import { ResourceRegistry, type RegistryCrawl } from '../src/resource-registry.js';

import { extentKeyOf, FakeFactStore, noDatabaseFile, WIDE_STORE_BUDGETS } from './fake-fact-store.js';
import { NO_REDUCES } from './helpers/no-reduces.js';
import { readNoMapRowSets, readNoRowSets, writeNoRowSets } from './helpers/no-row-sets.js';
import { inOwnRun, noStoredDocument } from './helpers/population-run.js';
import { setupSubdirTestSuite } from './test-helpers.js';

/** The query lane's population, copying a hit's references as `vat resources query` does with no populating lens. */
const buildCopying = (options: TreePopulationOptions): Promise<QueryPopulateResult> => buildResourceProjection(options, 'copy');

/** The plain markdown member every fixture below starts from. */
const DOC_A = 'a.md';

/** Present in two fixtures, and a member in both — it is a file like any other. */
const GITIGNORE = '.gitignore';

/** Tracked: the half `git ls-files` and this lane agree about. */
const COMMITTED = 'committed.md';

/** Untracked but not ignored — a member `git ls-files` alone does not list. */
const UNCOMMITTED = 'uncommitted.md';

/** Ignored, and the directory holding it. The half this lane declines. */
const IGNORED_DIR = 'build';
const IGNORED_DOC = `${IGNORED_DIR}/generated.md`;

/** Any stable string: {@link CapturingStore} never reads, so it names nothing. */
const FIXTURE_TREE_HASH = 'fixture-tree';

/**
 * A `.claude/rules` file whose second glob names a subtree this tree does not
 * have — one live pattern and one dead one, which is the whole question
 * `claude_rule_patterns` exists to answer.
 */
const RULE_WITH_ONE_DEAD_GLOB = '---\npaths: ["docs/**/*.md", "gone/**/*.md"]\n---\n\nScoped.\n';

const suite = setupSubdirTestSuite('resource-population-');

/** Write one fixture file, creating its parent directory. */
async function write(relativePath: string, content: string): Promise<void> {
  const absolute = safePath.join(suite.tempDir, relativePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, 'utf-8');
}

/** Run git in the fixture tree, throwing on any failure. */
function git(args: readonly string[]): void {
  runGitOrThrow([...args], { cwd: suite.tempDir });
}

/**
 * A repository holding one committed, one untracked and one ignored markdown
 * file, plus the ignored directory containing the third.
 *
 * Committing first is not ceremony: `git ls-files` answers nothing for a
 * repository with no commit, so a fixture that only wrote files would report
 * every path as untracked and the assertions would pass for the wrong reason.
 * The two files written AFTER the commit have unambiguous status by construction.
 *
 * @returns The tracker built over the finished fixture
 */
async function buildIgnoredFixture(): Promise<GitTracker> {
  git(['init', '--quiet']);
  await write(COMMITTED, '# Committed\n');
  await write(GITIGNORE, `${IGNORED_DIR}/\n`);
  git(['add', '-A']);
  git(['-c', 'user.name=VAT Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
  await write(UNCOMMITTED, '# Not yet committed\n');
  await write(IGNORED_DOC, '# Generated\n');

  const tracker = new GitTracker(suite.tempDir);
  await tracker.initialize();
  return tracker;
}

/**
 * Run the lane against the fixture tree, capturing the rows it built.
 *
 * @param tracker - The run's ignore oracle
 * @returns The store double, holding whatever was written
 */
async function populateCapturing(tracker: GitTracker): Promise<CapturingStore> {
  const store = new CapturingStore();
  await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir,
    gitTracker: tracker,
    cache: { store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH },
  });
  return store;
}

/** The population as root-relative, forward-slashed paths — the readable unit. */
async function populationOf(gitTracker?: GitTracker): Promise<string[]> {
  const { paths } = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir,
    ...(gitTracker !== undefined && { gitTracker }),
  });
  // Code-unit order, never `localeCompare`: the expected arrays below are
  // written in ASCII order, and a locale-dependent sort makes them pass or fail
  // by environment.
  return paths
    .map((absolute) => toForwardSlash(safePath.relative(suite.tempDir, absolute)))
    .sort(compareCodeUnits);
}

/**
 * A store that hands every extent table back REVERSED — SQLite's row order
 * carries no `ORDER BY` guarantee, so a hit must not depend on the order rows
 * were written in.
 */
class ReorderingStore extends FakeFactStore {
  override async readExtent<Table extends ExtentScopedTableName>(key: ExtentKey, request: ExtentRequest<Table>): Promise<Pick<ExtentScopedRows, Table> | undefined> {
    const held = await super.readExtent(key, request);
    if (held === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(held).map(([table, rows]) => [table, [...(rows as readonly unknown[])].reverse()]),
    ) as unknown as Pick<ExtentScopedRows, Table>;
  }
}

describe('buildResourcePopulation', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('admits one order, derived or served by a store that returns rows reordered', async () => {
    await write('b.md', '# B\n');
    await write(DOC_A, '# A\n');
    await write('docs/c.md', '# C\n');
    const cache = { store: new ReorderingStore(WIDE_STORE_BUDGETS), treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH };
    const source: ResourcePopulationSource = {
      storedDocument: noStoredDocument,
      holdsStore: false,
      enumerate: (root, outputs) => inOwnRun(buildResourcePopulation, { outputs, root, cache }),
    };
    const crawlOnce = (): Promise<RegistryCrawl> =>
      new ResourceRegistry({ baseDir: suite.tempDir }).crawl({
        ignoredRefusals: 'record', dataClaims: 'none',
        baseDir: suite.tempDir, outputs: [], unreadable: 'refuse', populationSource: source,
      });

    const written = await crawlOnce();
    const hit = await crawlOnce();

    expect(hit.population).toEqual({ outcome: { population: 'store', stored: 'hit' }, extentSource: 'filesystem' });
    const order = (crawl: RegistryCrawl): string[] => crawl.resources.map((resource) => resource.filePath);
    expect(order(written)).toEqual(order(written).toSorted(compareCodeUnits));
    expect(order(hit)).toEqual(order(written));
  });

  it('publishes one condition order, derived or served by a store that returns rows reordered', async (context) => {
    const cap = symlinkCapability() ?? context.skip();
    await write(DOC_A, '# A\n');
    // Two dangling links: two conditions, so their order is observable.
    createSymlink(cap, 'missing-one.md', safePath.join(suite.tempDir, 'dangling-z.md'), 'file');
    createSymlink(cap, 'missing-two.md', safePath.join(suite.tempDir, 'dangling-y.md'), 'file');
    const cache = { store: new ReorderingStore(WIDE_STORE_BUDGETS), treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH };

    const written = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir, cache });
    const hit = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir, cache });

    expect(hit.outcome.stored).toBe('hit');
    expect(written.conditions.map((row) => row.path)).toEqual(['dangling-y.md', 'dangling-z.md']);
    expect(hit.conditions).toEqual(written.conditions);
  });

  it('carries the population\'s outcome out with its paths: derived without a store, then written, then a hit', async () => {
    await write(DOC_A, '# A\n');
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cache = { store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH };

    const uncached = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir });
    const written = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir, cache });
    const hit = await inOwnRun(buildResourcePopulation, { outputs: [], root: suite.tempDir, cache });

    expect(uncached.outcome).toEqual({ population: 'derived', stored: 'no-store' });
    expect(written.outcome).toEqual({ population: 'derived', stored: 'written' });
    expect(hit.outcome).toEqual({ population: 'store', stored: 'hit' });
    // The hit answers the same membership, so the outcome is the only difference.
    expect(hit.paths).toEqual(written.paths);
  });

  it('enumerates files and declines the directories that contain them', async () => {
    await write(DOC_A, '# A\n');
    await write('docs/b.md', '# B\n');

    // `docs` is a real member of the filesystem extent — the `claude-context`
    // lens keys on a directory — so this asserts the CONSUMER declines it, not
    // that the extent failed to produce it.
    expect(await populationOf()).toEqual([DOC_A, 'docs/b.md']);
  });

  it('enumerates a rules file as a member like any other', async () => {
    // The rules classifier is registered on this lane too (one question for
    // every lane); it classifies, it never narrows membership.
    await write('.claude/rules/scoped.md', RULE_WITH_ONE_DEAD_GLOB);
    await write(DOC_A, '# A\n');

    expect(await populationOf()).toEqual(['.claude/rules/scoped.md', DOC_A]);
  });

  it('admits a file no glob would reach, leaving include/exclude to the caller', async () => {
    await write(DOC_A, '# A\n');
    await write('tools/run.sh', 'echo hi\n');
    await write('assets/logo.png', 'not really a png\n');

    // The population answers ENUMERATION only. Narrowing here as well as in the
    // registry would put the project's globs in two places, and the two would
    // eventually disagree about what the project meant.
    expect(await populationOf()).toEqual([DOC_A, 'assets/logo.png', 'tools/run.sh']);
  });

  it('declines the gitignored half and admits the untracked one', async () => {
    // The population's whole product claim in one fixture.
    const tracker = await buildIgnoredFixture();

    // ⭐ THE BEHAVIOUR-PRESERVATION GATE for declining the ignored half at the
    // extent instead of here: this expectation is unchanged by that work, and it
    // must stay that way. `build/generated.md` is on disk and no longer costs a
    // row; `uncommitted.md` is the file the walker cannot see at all, and
    // admitting it is the reason this lane exists.
    expect(await populationOf(tracker)).toEqual([GITIGNORE, COMMITTED, UNCOMMITTED]);
  });

  it('admits everything outside a git repository, because there is no ignore oracle', async () => {
    await write(DOC_A, '# A\n');
    await write(GITIGNORE, 'ignored/\n');
    await write('ignored/generated.md', '# Generated\n');

    // No repository, so no tracker, so no row is `gitignored` — and a bare
    // `.gitignore` file is not an oracle. Declining here on the strength of the
    // file's mere presence would be a guess dressed up as a rule.
    expect(await populationOf()).toEqual([GITIGNORE, DOC_A, 'ignored/generated.md']);
  });
});

/**
 * A store that records the rows it was handed and answers no read.
 *
 * The only window onto what this lane actually BUILT. `buildResourcePopulation`
 * returns paths and discards its `Projection`, so "the ignored half was never
 * realized" — a claim about rows, not about the returned paths — is otherwise
 * unobservable from outside. Answering no read keeps every run a full
 * enumeration, so the assertion is about work that happened rather than about a
 * cache hit.
 */
class CapturingStore implements FactStore {
  /** The extent-scoped rows of the most recent write, if there was one. */
  written: ExtentScopedRows | undefined;

  async writeExtent(_key: ExtentKey, rows: ExtentScopedRows): Promise<void> {
    this.written = rows;
  }

  async readExtent(_key: ExtentKey): Promise<ExtentScopedRows | undefined> {
    return undefined;
  }

  async writeBlobFacts(_write: BlobFactsWrite): Promise<void> {
    // The blob tier is not what these tests observe; nothing to record.
  }

  async readBlobFacts(_contentKeys: readonly string[]): Promise<BlobFactsRead<BlobScopedTableName>> {
    // A warm miss asks the blob tier for reusable per-file facts; this store holds
    // none, so every file is still derived and the run stays a full enumeration.
    return { rows: emptyBlobRows(), present: new Set() };
  }

  /** The row-set tier: this store holds none. */
  readonly readRowSets = readNoRowSets;
  readonly readMapRowSets = readNoMapRowSets;

  /** The row-set tier: this store keeps none. */
  readonly writeRowSets = writeNoRowSets;

  /** The reduce tier: this store holds none. */
  readonly readReduces = NO_REDUCES.readReduces;
  readonly writeReduces = NO_REDUCES.writeReduces;
  readonly readReducedRows = NO_REDUCES.readReducedRows;

  async close(): Promise<void> {
    // Nothing is held open.
  }

  /** No database file to attach. */
  attachedTo(): never {
    return noDatabaseFile();
  }
}

describe('buildResourcePopulation declines the ignored half before paying for it', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('never realizes a gitignored path, so it never lstats or realpaths one', async () => {
    // ⛔ THE ROT GUARD, and it is the reason this test exists rather than the
    // path-level one above. Dropping the `parameters:` line from the lane leaves
    // the RETURNED PATHS byte-identical — the loop's own `if (row.gitignored)
    // continue` still filters them — so every other test in this file stays
    // green while the lane silently goes back to building 11,122 rows it throws
    // away. Measured before the fix, on an 8,548-file adopter tree: 20,908
    // `lstat` and 12,362 `realpathSync.native` calls, against the walk's zero.
    //
    // The row set is where the saving is observable, so the row set is what this
    // asserts. `build/` — the ignored DIRECTORY — is named explicitly because a
    // predicate that skipped ignored files but descended their directories would
    // still pay for every one of them.
    const store = await populateCapturing(await buildIgnoredFixture());

    const realized = (store.written?.resourceRealizations ?? []).map((row) => row.path);
    expect(realized).not.toContain(IGNORED_DOC);
    expect(realized).not.toContain(IGNORED_DIR);
    // The discriminator: without it an extent that realized NOTHING would pass.
    expect(realized).toContain(COMMITTED);
    expect(realized).toContain(UNCOMMITTED);
  });

  it('declares the decline in provenance, which is what keeps the cache honest', async () => {
    // Stated as a parameter set rather than a constructor argument precisely so
    // it lands here: `selectRequestedContexts` keys a stored context on
    // `(contributorId, parameterSet)`, so a run asking the wide question MISSES
    // this extent instead of being served a population with half the tree
    // missing and reporting success. A `null` here is a poisoned cache key.
    const store = await populateCapturing(await buildIgnoredFixture());

    const provenance = (store.written?.zoneProvenance ?? [])
      .find((row) => row.contributorId === 'builtin:filesystem');
    expect(provenance?.parameterSet).toEqual({ ignored: 'decline' });
  });
});

describe('buildResourceProjection', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('returns the populate outcome beside the projection', async () => {
    await write(DOC_A, '# A\n');
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cache = { store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH };
    const options = { root: suite.tempDir, cache };

    const derived = await inOwnRun(buildCopying, options);
    const served = await inOwnRun(buildCopying, options);

    expect(derived.outcome).toEqual({ population: 'derived', stored: 'written' });
    expect(served.outcome).toEqual({ population: 'store', stored: 'hit' });
  });

  it('asks treeUnchanged with what the run read, at each path under its own root', async () => {
    const content = '# A\n';
    await write(DOC_A, content);
    let realized: RealizedContentKeys | undefined;
    const treeUnchanged = (lookup: RealizedContentKeys): boolean => {
      realized = lookup;
      return true;
    };
    const cache = { store: new FakeFactStore(WIDE_STORE_BUDGETS), treeUnchanged, treeHash: FIXTURE_TREE_HASH };

    await inOwnRun(buildCopying, { root: suite.tempDir, cache });

    expect(realized?.(safePath.join(suite.tempDir, DOC_A))).toEqual({
      contentKey: computeContentKey(Buffer.from(content, 'utf-8'), 'markdown'),
      contentState: 'keyed',
    });
    expect(realized?.(safePath.join(dirname(suite.tempDir), DOC_A))).toBeUndefined();
  });

  it('hands every reference form to the run database, and only the AST forms to the process', async () => {
    // A markdown link (AST) beside a bare token and an `@` import (lexical).
    await write(DOC_A, '# A\n\nSee [b](./docs/b.md), docs/b.md and @docs/b.md.\n');
    await write('docs/b.md', '# B\n');
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const options = { root: suite.tempDir, cache: { store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH } };

    const derived = await inOwnRun(buildCopying, options);
    const served = await inOwnRun(buildCopying, options);

    expect(derived.outcome.population).toBe('derived');
    expect(served.outcome).toEqual({ population: 'store', stored: 'hit' });
    for (const { projection, blobReferences } of [derived, served]) {
      // The store, for exactly the keys the write held or the hit admitted, every form of them there.
      if (!('stored' in blobReferences)) throw new Error('a run whose rows are in the store hands the store');
      const { contentKeys } = blobReferences.stored;
      const keyed = new Set(projection.resourceRealizations.flatMap((row) => (row.contentKey === null ? [] : [row.contentKey])));
      expect(new Set(contentKeys)).toStrictEqual(keyed);
      const { rows } = await store.readBlobFacts(contentKeys, ALL_BLOB_REQUEST);
      const forms = new Set(rows.blobReferences.map((row) => row.syntacticForm));
      expect(forms).toContain('markdown-link');
      expect([...forms].some((form) => !AST_SYNTACTIC_FORMS.has(form)), 'the fixture carries a lexical form').toBe(true);
    }
    expect(served.projection.astReferences).toStrictEqual(derived.projection.astReferences);
    expect(derived.projection.astReferences.every((row) => AST_SYNTACTIC_FORMS.has(row.syntacticForm))).toBe(true);
    expect(derived.projection.astReferences.length).toBeGreaterThan(0);
  });

  it('derives the blob rows a query reads', async () => {
    // These counts are what make the query surface answerable at all — asserted
    // as counts rather than as "not undefined", because four empty tables is
    // exactly the failure shape.
    await write(DOC_A, '# A\n\nSee [b](./docs/b.md).\n');
    await write('docs/b.md', '# B\n');

    const { projection } = await inOwnRun(buildCopying, {
      root: suite.tempDir,
    });

    expect(projection.blobs.length).toBeGreaterThan(0);
    expect(projection.blobSections.length).toBeGreaterThan(0);
    expect(projection.astReferences.length).toBeGreaterThan(0);
  });

  it('describes the same membership as the population lane', async () => {
    // The claim `resourceContributors` makes by being shared: two lanes, one
    // registry, one population. If these ever disagree, `vat resources query` is
    // answering about a corpus `vat resources validate` never looked at — and
    // the disagreement would be silent, because each command is self-consistent.
    //
    // Compared on the FILES only: this lane's projection also carries the
    // directory rows the population loop drops, which is a difference in what
    // the caller reads rather than in what was enumerated.
    await write(DOC_A, '# A\n');
    await write('docs/b.md', '# B\n');

    const { projection } = await inOwnRun(buildCopying, {
      root: suite.tempDir,
    });
    const realizedFiles = projection.resourceRealizations
      .filter((row) => !row.isDirectory && row.exists && !row.gitignored)
      .map((row) => toForwardSlash(row.path))
      .sort(compareCodeUnits);

    expect(realizedFiles).toEqual(await populationOf());
  });

  it('declines the gitignored half exactly as the population lane does', async () => {
    // The shared `DECLINE_IGNORED` parameter set, asserted where it is
    // observable. A query that could answer about `build/generated.md` would be
    // answering about a file the project told git to forget and validation never
    // sees.
    const tracker = await buildIgnoredFixture();

    const { projection } = await inOwnRun(buildCopying, {
      root: suite.tempDir,
      gitTracker: tracker,
    });
    const realized = projection.resourceRealizations.map((row) => toForwardSlash(row.path));

    expect(realized).not.toContain(IGNORED_DOC);
    expect(realized).not.toContain(IGNORED_DIR);
    // The discriminator: an extent that realized nothing would pass without it.
    expect(realized).toContain(COMMITTED);
    expect(realized).toContain(UNCOMMITTED);
  });

  it('answers a rule-pattern question', async () => {
    // `ClaudeRulesScopeContributor` was once registered only in the
    // claude-context lane, so `vat resources query` and `vat resources check` —
    // which populate through THIS function — saw an empty `claude_rule_patterns`
    // table and reported it as a corpus with no dead globs.
    await write('.claude/rules/scoped.md', RULE_WITH_ONE_DEAD_GLOB);
    await write('docs/guide.md', '# Guide\n');

    const { projection } = await inOwnRun(buildCopying, {
      root: suite.tempDir,
    });

    expect(projection.claudeRulePatterns.map((row) => [row.pattern, row.status])).toEqual([
      ['docs/**/*.md', 'matched'],
      ['gone/**/*.md', 'inert'],
    ]);
    expect(projection.claudeRulePatterns[0]?.witnessPath).toBe('docs/guide.md');
  });
});

/** A store double that also records the key of every extent read, in order. */
class KeyRecordingStore extends FakeFactStore {
  readonly keysRead: string[] = [];

  override readExtent<Table extends ExtentScopedTableName>(key: ExtentKey, request: ExtentRequest<Table>): Promise<Pick<ExtentScopedRows, Table> | undefined> {
    this.keysRead.push(extentKeyOf(key));
    return super.readExtent(key, request);
  }
}

describe('one question for every resources lane', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('files the membership, query and lens lanes under one store key', async () => {
    await write(DOC_A, '# A\n');
    await write('CLAUDE.md', '# Root\n');
    const keyOf = async (run: (cache: PopulationCache) => Promise<unknown>): Promise<string | undefined> => {
      const store = new KeyRecordingStore(WIDE_STORE_BUDGETS);
      await run({ store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH });
      return store.keysRead.at(-1);
    };
    const root = suite.tempDir;

    const membership = await keyOf((cache) => inOwnRun(buildResourcePopulation, { outputs: [], root, cache }));
    const query = await keyOf((cache) => inOwnRun(buildCopying, { root, cache }));
    const lens = await keyOf((cache) => inOwnRun(buildClaudeContextPopulation, { root, cache }));

    expect(membership).toBeDefined();
    expect(query).toBe(membership);
    expect(lens).toBe(membership);
  });

  it('runs every resources-lane contributor on the claude-context lane too', async () => {
    // A hand-kept copy of the contributor set drifts silently: the lens would
    // answer about a population the resources verbs never built.
    await write(DOC_A, '# A\n');
    await write('CLAUDE.md', '# Root\n');
    const root = suite.tempDir;
    const contributorIds = (projection: { zoneProvenance: readonly { contributorId: string }[] }): Set<string> =>
      new Set(projection.zoneProvenance.map((row) => row.contributorId));

    const resources = contributorIds((await inOwnRun(buildCopying, { root })).projection);
    const lens = contributorIds((await inOwnRun(buildClaudeContextPopulation, { root })).projection);

    // The discriminator: the classifiers as well as the enumerator.
    expect(resources.size).toBeGreaterThan(1);
    expect([...resources].filter((id) => !lens.has(id))).toEqual([]);
  });

  it('serves membership from the store while the full lane misses on an evicted blob, then writes', async () => {
    // A count-window eviction of a tracked NON-data file's blob key: the extent
    // is still stored, so membership — which reads no blob table — hits, and the
    // full lane's coverage gate fails, re-derives and re-writes.
    const gitTracker = await buildIgnoredFixture();
    const store = new FakeFactStore(WIDE_STORE_BUDGETS);
    const cache = { store, treeUnchanged: () => true, treeHash: FIXTURE_TREE_HASH };
    const options = { root: suite.tempDir, gitTracker, cache };
    const { projection } = await inOwnRun(buildCopying, options);
    const evicted = projection.resourceRealizations.find((row) => row.path === COMMITTED)?.contentKey;
    if (evicted === undefined || evicted === null) throw new Error(`no content key for ${COMMITTED}`);
    store.forgetBlobFacts(evicted);

    const membership = await inOwnRun(buildResourcePopulation, { ...options, outputs: [] });
    const full = await inOwnRun(buildCopying, options);
    const healed = await inOwnRun(buildCopying, options);

    expect(membership.outcome).toEqual({ population: 'store', stored: 'hit' });
    expect(full.outcome).toEqual({ population: 'derived', stored: 'written' });
    expect(healed.outcome).toEqual({ population: 'store', stored: 'hit' });
  });
});
