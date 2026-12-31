/**
 * The work counters' seed table: one seed per counter, each a small piece of
 * real work whose EXACT effect on every counter is pinned.
 *
 * A counter nothing moves on purpose is a counter nobody would notice stop
 * counting, so B1a's honesty while ungated rests here. Each seed builds what its
 * act needs (unmeasured), runs the act between two reads of the counters, and
 * the suite asserts the delta of EVERY counter: the ones named in `delta` by
 * exactly that much, every other one by zero. Exact deltas, never ceilings.
 *
 * The table is split by counter family, one integration file per family, so no
 * file runs past the integration tier's per-file budget. Each family's type is
 * carved out of `WorkCounter` so the compiler rejects a missing or extra key;
 * `work-counters-store.integration.test.ts` asserts the families' union is the
 * whole name set, both ways.
 *
 * The io family ({@link IoCounter}) is seeded nowhere here: every io primitive's counts are pinned
 * once, by the utils primitives' counting table and the integration test that proves it, and
 * restating them per seed would restate that counting in every seed. A seed's delta covers
 * {@link SeededCounter} only.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { readSkillDocument, type SkillTextRun } from '@vibe-agent-toolkit/agent-skills';
import {
  DEFAULT_BLOB_TIER_BUDGET_BYTES,
  DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
  hydrateRunDatabase,
  openSqliteFactStore,
  type RelationSource,
  type RunDatabase,
} from '@vibe-agent-toolkit/projection-sqlite';
import { NO_GIT_MEMBERS, ALL_BLOB_REQUEST, ALL_EXTENT_REQUEST, blobFactsReader, type CollectionConfig, type ProjectConfig, type BlobScopedRows, computeContentKey, createCollectionMimeResolver, type ExtentScopedRows, GitCrawlSource, IGNORE_HOME_SETTLEMENT, isProjectionTable, ParseCache, ParseDispatcher, parseContentCached, ProjectConfigSchema, parseRoutingFor, type ParsePoolPolicy, type PopulationCache, type Projection, readContentWithKey, ResourceRegistry, RunContentCache, StoreQuestionUnavailableError, storedRelationSpecs, withRunPopulation } from '@vibe-agent-toolkit/resources';
import { testContentKey, uncoveredBlobWrite, testDecision } from '@vibe-agent-toolkit/resources/testing';
import { IO_COUNTER_NAMES, type IoCounter, readWorkCounters, safePath, toForwardSlash, WORK_COUNTER_NAMES, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { type GitObjectReaders, gitFindRoot, GitTracker, gitTreeSnapshot, openGitObjectReaders, runGitOrThrow, withGitSnapshotCache } from '@vibe-agent-toolkit/utils/git';
import { PROJECTION_STORE_ENV, TEST_FAIL_REDUCE_WRITE_ENV, mkdirSyncReal, VAT_CACHE_DIR_ENV, normalizedTmpdir , markVatCacheRoot } from '@vibe-agent-toolkit/utils/io';
import { createTempDir, removeTempDir, scratchTmpdirEnv } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';

import { createChecksOverlapGate } from '../../src/commands/checks-overlap-gate.js';
import { checkGitInstalled } from '../../src/commands/doctor.js';
import type { Logger } from '../../src/utils/logger.js';
import { RelationRefusedError, withQueriedProjection } from '../../src/utils/projection-query.js';
import { PROJECTION_STORE_OFF } from '../../src/utils/projection-store.js';
import { gitAtLeast } from '../helpers/installed-git.js';
import { HOME_KEY, hit, keyed as keyedRealization, ROOT } from '../helpers/overlap-gate-fixtures.js';
import { storedGroups, unchangedRowsRefiled } from '../helpers/stored-groups.js';
import { commitTestFixture } from '../test-helpers.js';


/** Every counter a seed pins: all but the io family, which the io primitives' own test pins. */
type SeededCounter = Exclude<WorkCounter, IoCounter>;

/** {@link SeededCounter}'s names, in counter order. */
const SEEDED_COUNTER_NAMES: readonly SeededCounter[] = WORK_COUNTER_NAMES.filter(
  (name): name is SeededCounter => !(IO_COUNTER_NAMES as readonly string[]).includes(name),
);

/** The fact store's counters. */
type StoreLaneCounter = Extract<WorkCounter, `store.${'rows' | 'reads' | 'writes'}.${string}`>;

/** An adopter's reduces': counted with the maps they run after. */
type AdopterReduceCounter = 'reduce.modulesLoaded' | 'reduce.run';

/** The stored reduce's counters: what each step serves from the store and what it computes. */
type ReduceCounter = Exclude<Extract<WorkCounter, `reduce.${string}`>, AdopterReduceCounter>;

/** The parse route's and the content key's counters. */
type ParseCounter = Extract<WorkCounter, `parse.${string}` | `content.${string}`>;

/** The TypeScript steps' own work: the configs parsed and the references resolved. */
type ResolveCounter = Extract<WorkCounter, `resolve.${string}`>;

/** What a registry admits and claims, with no store or query. */
type RegistryCounter = Extract<WorkCounter, `registry.${string}` | `collection.${string}` | `dataSchema.${string}` | 'schema.files.read' | 'fs.stat' | 'fs.lstat'>;

/** Everything a population or a git spawn moves: the rest of the name set. */
type PopulationCounter = Exclude<SeededCounter, StoreLaneCounter | ReduceCounter | ParseCounter | ResolveCounter | RegistryCounter>;

/** What a seed's act did, for a seed whose count is also reported in words. */
type ActResult = string | undefined;

/** The measured work. */
type Act = () => ActResult | Promise<ActResult>;

/** Where a seed puts what it builds, and how it is disposed of. */
interface SeedScope {
  /** A fresh temp directory, removed after the seed. */
  readonly dir: () => string;
  /** A fresh temp directory, removed after the suite. */
  readonly suiteDir: () => string;
  /** Run `dispose` after the seed, however it ended. */
  readonly defer: (dispose: () => Promise<void> | void) => void;
}

/** One counter's seed. */
interface Seed {
  /** Build what the act needs — unmeasured — and return the act. */
  readonly prepare: (scope: SeedScope) => Act | Promise<Act>;
  /**
   * Every counter the act moves, by exactly how much; a counter not named must
   * not move. `'moved'` for the one load-dependent counter: only its own
   * movement is asserted. `store.rows.written.persistent` counts the rows the act changed: the
   * harness adds the unchanged ones that share a stored group with them ({@link Measured.refiled}).
   */
  readonly delta: Partial<Record<SeededCounter, number>> | 'moved';
  /** For a seed whose act reports its count in words: that number, read back. */
  readonly reported?: (result: ActResult) => number;
}

/**
 * The `fs.lstat`s every population's crawl-source choice makes below its root to ask whether
 * the git marker is readable: `.git`, then the chain to `.git/HEAD` (two components).
 */
const GIT_MARKER_LSTATS = 3;

/**
 * The `fs.lstat`s the first population of a root in a process adds, each one component below
 * the root: git's root discovery probing `.git`, and the config loader probing the config file.
 * Both answers are kept for the process, so a later population of the same root walks neither.
 */
const FIRST_POPULATION_LSTATS = 2;

/**
 * The real temp directory's components below the filesystem root (a drive is not one): what a
 * chain walk of a path under it from that root lstats before it reaches the path's own.
 */
const TMP_DEPTH = toForwardSlash(normalizedTmpdir()).split('/').filter((part) => part !== '' && !/^[A-Za-z]:$/u.test(part)).length;

/** A content key the store seeds file rows under. */
const BLOB_KEY = testContentKey('markdown', 'seed');

/** One `blobs` row and nothing else: one row written, one row decoded. */
function oneBlobRow(): BlobScopedRows {
  return {
    blobs: [{
      contentKey: BLOB_KEY,
      bytes: 3,
      encoding: 'utf-8',
      encodingSource: 'default',
      replacementCharacters: 0,
      tokenEstimate: 1,
      frontmatter: null,
      frontmatterValue: null,
      frontmatterError: null,
      frontmatterNotAMapping: false,
      anchors: [],
      wordCount: 1,
      proseCodeUnits: 1,
      codeBlockCodeUnits: 0,
      linkCount: 0,
      headingCount: 1,
      sectionCount: 1,
      findingCount: 0,
    }],
    blobReferences: [],
    blobSections: [],
    blobConditions: [],
    harnessBlobFacts: [],
    harnessBlobImports: [],
    skillTextFacts: [],
    skillTextMatches: [],
  } as unknown as BlobScopedRows;
}

/** An extent naming no rows: a write of the manifest row only. */
const EMPTY_EXTENT = {} as ExtentScopedRows;

/** The extent key the store seeds use. */
const EXTENT_KEY = { rootId: 'seed-root', treeHash: 'seed-tree' };

/**
 * A fact store, closed after the seed.
 *
 * @param scope - The seed's scope
 * @returns The open store
 */
function storeOf(scope: SeedScope): ReturnType<typeof openSqliteFactStore> {
  const store = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory: scope.dir(), blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
  scope.defer(() => store.close());
  return store;
}

/** A read of a store holding one row: one read, one row decoded. */
function decodeSeed(): Seed {
  return {
    prepare: async (scope) => {
      const store = storeOf(scope);
      await store.writeBlobFacts(uncoveredBlobWrite(oneBlobRow()));
      return async () => {
        await store.readBlobFacts([BLOB_KEY], ALL_BLOB_REQUEST);
        return undefined;
      };
    },
    delta: { 'store.reads.blob': 1, 'store.rows.decoded.persistent': 1 },
  };
}

/** A second read of the row the prepare already read on the same open store: it is decoded again. */
function secondReadSeed(): Seed {
  return {
    prepare: async (scope) => {
      const store = storeOf(scope);
      await store.writeBlobFacts(uncoveredBlobWrite(oneBlobRow()));
      await store.readBlobFacts([BLOB_KEY], ALL_BLOB_REQUEST);
      return async () => {
        await store.readBlobFacts([BLOB_KEY], ALL_BLOB_REQUEST);
        return undefined;
      };
    },
    delta: { 'store.reads.blob': 1, 'store.rows.decoded.persistent': 1, 'store.rows.decoded.repeated': 1 },
  };
}

/** A read of an extent never written: one read, nothing decoded. */
function readMissSeed(): Seed {
  return {
    prepare: (scope) => {
      const store = storeOf(scope);
      return async () => {
        await store.readExtent(EXTENT_KEY, ALL_EXTENT_REQUEST);
        return undefined;
      };
    },
    delta: { 'store.reads.extent': 1 },
  };
}

/** One write: of one blob row, or of an extent with no rows. */
function writeSeed(rows: 'one blob row' | 'no rows'): Seed {
  return {
    prepare: (scope) => {
      const store = storeOf(scope);
      return async () => {
        await (rows === 'one blob row' ? store.writeBlobFacts(uncoveredBlobWrite(oneBlobRow())) : store.writeExtent(EXTENT_KEY, EMPTY_EXTENT));
        return undefined;
      };
    },
    delta: rows === 'one blob row'
      ? { 'store.writes.persistent': 1, 'store.rows.written.persistent': 1 }
      : { 'store.writes.persistent': 1 },
  };
}

/**
 * Make the store's use stamps fail with a SQLite error that is not contention. The extents table is
 * found by its `usedAt` column, so the seed needs no seam beyond the store's own file.
 *
 * @param directory - The store directory
 */
function refuseUseStamps(directory: string): void {
  const saboteur = new DatabaseSync(safePath.join(directory, 'projection.db'));
  try {
    const found = saboteur.prepare(
      "SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND p.name = 'usedAt'",
    ).all();
    expect(found, 'exactly one table carries the use stamp').toHaveLength(1);
    saboteur.exec(`CREATE TRIGGER refuse_stamp BEFORE INSERT ON "${String(found[0]?.['name'])}" BEGIN SELECT RAISE(ABORT, 'stamp refused'); END`);
  } finally {
    saboteur.close();
  }
}

/** A served extent read whose use stamp SQLite refuses: the read still counts, and the stamp is lost. */
function stampLostSeed(): Seed {
  return {
    prepare: async (scope) => {
      const directory = scope.dir();
      const store = openSqliteFactStore({ reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined, directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES });
      scope.defer(() => store.close());
      await store.writeExtent(EXTENT_KEY, EMPTY_EXTENT);
      refuseUseStamps(directory);
      return async () => {
        await store.readExtent(EXTENT_KEY, ALL_EXTENT_REQUEST);
        return undefined;
      };
    },
    delta: { 'store.reads.extent': 1, 'store.reads.useStampLost': 1 },
  };
}

export const STORE_SEEDS: Readonly<Record<StoreLaneCounter, Seed>> = {
  'store.rows.decoded.persistent': decodeSeed(),
  'store.rows.decoded.repeated': secondReadSeed(),
  // The blob read that decodes one row: the decode seed counts it too.
  'store.reads.blob': decodeSeed(),
  'store.reads.extent': readMissSeed(),
  'store.reads.useStampLost': stampLostSeed(),
  'store.writes.persistent': writeSeed('no rows'),
  'store.rows.written.persistent': writeSeed('one blob row'),
};

/**
 * A projection of one `blobs` row and one root row, every other table empty.
 */
function oneBlobProjection(): Projection {
  const empty = Object.fromEntries(storedRelationSpecs().filter(isProjectionTable).map((spec) => [spec.key, []]));
  return {
    ...(empty as unknown as Projection),
    ...oneBlobRow(),
    roots: [{ id: EXTENT_KEY.rootId, path: '/seed' }],
  };
}

/** What every `EXPLAIN` the gate prepares adds: four per handle opened, one per gated call. */
function explained(work: { readonly handles: number; readonly gatedCalls: number }): number {
  return (4 * work.handles) + work.gatedCalls;
}

/**
 * Hydrating a run database with {@link oneBlobProjection}'s two non-empty relations: one
 * hydration transaction, its two rows, and the handle's four reference reads.
 *
 * @param scope - The seed's scope
 * @returns The open run database, closed after the seed
 */
function hydratedOneBlob(scope: SeedScope): RunDatabase {
  const projection = oneBlobProjection();
  const database = hydrateRunDatabase({
    rootId: EXTENT_KEY.rootId,
    relations: new Map<string, RelationSource>([
      ['blobs', { rows: projection.blobs }],
      ['roots', { rows: projection.roots }],
    ]),
  });
  scope.defer(() => database.close());
  return database;
}

/** Hydrating a run database over {@link oneBlobProjection}: one hydration, two rows. */
function hydrationSeed(): Seed {
  return {
    prepare: (scope) => () => {
      hydratedOneBlob(scope);
      return undefined;
    },
    delta: {
      'hydration.writes': 1,
      'hydration.rows.written': 2,
      'statement.explained': explained({ handles: 1, gatedCalls: 0 }),
    },
  };
}

/** A run database over {@link oneBlobProjection}, asked one statement. */
function explainedSeed(): Seed {
  return {
    prepare: (scope) => () => {
      hydratedOneBlob(scope).query('SELECT COUNT(*) AS n FROM blobs');
      return undefined;
    },
    delta: {
      'hydration.writes': 1,
      'hydration.rows.written': 2,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
    },
  };
}

/** A document unique to one seed, so no parse cache can already hold it. */
function uniqueDocument(label: string): string {
  return `# ${label}\n\nSeed ${String(process.hrtime.bigint())}.\n`;
}

/**
 * A dispatcher over a private parse cache, shut down after the seed.
 *
 * @param scope - The seed's scope
 * @param policy - The pool's limits
 * @returns The dispatcher
 */
function dispatcherOf(scope: SeedScope, policy: ParsePoolPolicy = {}, cacheDir = scope.dir()): ParseDispatcher {
  const dispatcher = new ParseDispatcher(new ParseCache({ cacheDir, enabled: true }), policy);
  scope.defer(() => dispatcher.shutdown());
  return dispatcher;
}

/**
 * One parse of `content` on `dispatcher`, swallowing a refusal: the seed asserts
 * on counters, and a refusal is the work some seeds exist to count.
 */
async function parseOnce(content: string, dispatcher: ParseDispatcher): Promise<ActResult> {
  await parseContentCached(content, testDecision('in-memory', 'markdown'), { dispatcher }).catch(() => undefined);
  return undefined;
}

/** What reading and keying a file holding `content` adds: one read, one hash over its UTF-8 bytes. */
function readAndKeyed(content: string): Partial<Record<SeededCounter, number>> {
  return { 'content.read': 1, ...keyed(content) };
}

/** What keying `content` adds: one hash over its UTF-8 bytes. */
function keyed(content: string): Partial<Record<SeededCounter, number>> {
  return { 'content.hashed': 1, 'content.hashedBytes': Buffer.byteLength(content, 'utf8') };
}

/** A parse on a pool whose limits the content breaches, or that runs it: one dispatch. */
function parseSeed(label: string, policy: ParsePoolPolicy, moves: Partial<Record<SeededCounter, number>>): Seed {
  return contentSeed(uniqueDocument(label), policy, moves);
}

/** A seed that parses `content` once on a dispatcher of `policy`, moving what keying it moves plus `moves`. */
function contentSeed(content: string, policy: ParsePoolPolicy, moves: Partial<Record<SeededCounter, number>>): Seed {
  return {
    prepare: (scope) => {
      const dispatcher = dispatcherOf(scope, policy);
      return () => parseOnce(content, dispatcher);
    },
    delta: { ...keyed(content), ...moves },
  };
}

/**
 * A seed that writes one object into a fresh repository and asks the object reader about it once.
 *
 * @param label - What makes the object's bytes unique
 * @param ask - The one ask: a read or a size
 * @param moves - What the ask moves
 * @returns The seed
 */
function gitObjectSeed(
  label: string,
  ask: (objects: GitObjectReaders, root: string, oid: string) => Promise<unknown>,
  moves: Partial<Record<SeededCounter, number>>,
): Seed {
  return {
    prepare: (scope: SeedScope) => {
      const root = scope.dir();
      runGitOrThrow(['init', '-q'], { cwd: root });
      const oid = runGitOrThrow(['hash-object', '-w', '--stdin'], { cwd: root, input: uniqueDocument(label) });
      // A stated version, so the once-per-process version probe stays out of the count.
      const objects = openGitObjectReaders({ gitVersion: [2, 45] });
      return async () => {
        try {
          await ask(objects, root, oid);
        } finally {
          await objects.close();
        }
        return undefined;
      };
    },
    delta: moves,
  };
}

/** Every dispatcher's input cap, which is the population's: there is no smaller cap to name. */
const INPUT_CAP = new ParseDispatcher(new ParseCache({ enabled: false }), {}).inputBytes;

/** A document one byte past {@link INPUT_CAP}. */
function overCapDocument(label: string): string {
  const head = uniqueDocument(label);
  return head + 'x'.repeat(INPUT_CAP + 1 - Buffer.byteLength(head, 'utf8'));
}

/** A document with three links: three output rows past a one-row cap. */
const THREE_LINKS = '# Links\n\n[a](./a.md) [b](./b.md) [c](./c.md)\n';

/** A list nested 1,000 levels deep: seconds of parse, refused at the parse clock. */
const DEEPLY_NESTED_LIST = Array.from({ length: 1000 }, (_, level) => ' '.repeat(level * 2) + '- x\n').join('');

/** Bytes a content key is computed over by the hashing seed. */
const HASHED = new TextEncoder().encode('# hashed\n');

export const PARSE_SEEDS: Readonly<Record<ParseCounter, Seed>> = {
  // A dispatch files what it parsed: the parent's write on the wire transport.
  'parse.dispatched': parseSeed('dispatched', {}, { 'parse.dispatched': 1, 'parse.cache.written': 1 }),
  // The wire transport named outright, so an exported VAT_PARSE_TRANSPORT cannot
  // move this seed to the worker's site, which PARSE_SITE_SEEDS covers.
  'parse.cache.written': parseSeed('written', { transport: 'wire' }, {
    'parse.dispatched': 1,
    'parse.cache.written': 1,
  }),
  'parse.cache.hit': (() => {
    const content = uniqueDocument('hit');
    return {
      // Filed by one dispatcher, hit by another over the same cache: a dispatcher
      // answers a key it already parsed from its own memory, with no lookup.
      prepare: async (scope: SeedScope) => {
        const cacheDir = scope.dir();
        await parseOnce(content, dispatcherOf(scope, {}, cacheDir));
        const reader = dispatcherOf(scope, {}, cacheDir);
        return () => parseOnce(content, reader);
      },
      delta: { ...keyed(content), 'parse.cache.hit': 1 },
    };
  })(),
  'parse.redispatched': (() => {
    // The worker files the entry and says so; the read-back then finds it gone,
    // as after a concurrent cache clear, so the document is parsed again: one
    // document dispatched once, and one re-dispatch. Each parse files an entry:
    // the worker's, counted at its stored reply, and the re-parse's.
    const content = uniqueDocument('redispatched');
    return {
      prepare: (scope: SeedScope) => {
        const cache = new ParseCache({ cacheDir: scope.dir(), enabled: true });
        Object.assign(cache, { read: (): Promise<null> => Promise.resolve(null) });
        const dispatcher = new ParseDispatcher(cache, { transport: 'cache' });
        scope.defer(() => dispatcher.shutdown());
        return () => parseOnce(content, dispatcher);
      },
      delta: { ...keyed(content), 'parse.dispatched': 1, 'parse.redispatched': 1, 'parse.cache.written': 2 },
    };
  })(),
  'parse.refused.keyDetermined': {
    prepare: (scope) => {
      const dispatcher = dispatcherOf(scope, { limits: { outputRows: 1 } });
      return () => parseOnce(THREE_LINKS, dispatcher);
    },
    delta: { ...keyed(THREE_LINKS), 'parse.dispatched': 1, 'parse.refused.keyDetermined': 1 },
  },
  'parse.refused.inputCap.read': {
    prepare: (scope) => {
      const file = safePath.join(scope.dir(), 'over-cap.md');
      writeFileSync(file, '# over the cap\n', 'utf8');
      return async () => {
        await readContentWithKey(testDecision(file, 'markdown'), 4).catch(() => undefined);
        return undefined;
      };
    },
    delta: { 'parse.refused.inputCap.read': 1 },
  },
  'parse.refused.inputCap.dispatch': contentSeed(overCapDocument('input cap'), {}, {
    'parse.refused.inputCap.dispatch': 1,
  }),
  'parse.refused.load': {
    // A list nested 1,000 deep parses for seconds (the cost is quadratic in the
    // depth), so a two-second parse clock stops it, and leaves a loaded machine
    // room to load the parser first. Only the count's movement is pinned: a
    // stop under load is not the document's to decide.
    prepare: (scope) => {
      const dispatcher = dispatcherOf(scope, { limits: { timeMs: 2000, heapMb: 1024 } });
      return () => parseOnce(DEEPLY_NESTED_LIST, dispatcher);
    },
    delta: 'moved',
  },
  'content.hashed': {
    prepare: () => () => {
      computeContentKey(HASHED, 'markdown');
      return undefined;
    },
    delta: { 'content.hashed': 1, 'content.hashedBytes': HASHED.byteLength },
  },
  'content.hashedBytes': contentSeed(overCapDocument('hashed bytes'), {}, {
    'parse.refused.inputCap.dispatch': 1,
  }),
  'content.read': (() => {
    const content = uniqueDocument('read');
    return {
      prepare: (scope: SeedScope) => {
        const file = safePath.join(scope.dir(), 'read.md');
        writeFileSync(file, content, 'utf8');
        return async () => {
          await readContentWithKey(testDecision(file, 'markdown'), null);
          return undefined;
        };
      },
      delta: readAndKeyed(content),
    };
  })(),
  // One object read, through one long-lived `cat-file --batch-command` child.
  'content.gitRead': gitObjectSeed('git read', (objects, root, oid) => objects.read(root, oid), { 'content.gitRead': 1, 'git.calls': 1 }),
  // One object sized, through the same one child.
  'content.gitSized': gitObjectSeed('git sized', (objects, root, oid) => objects.size(root, oid), { 'content.gitSized': 1, 'git.calls': 1 }),
};

/**
 * Whether this git takes `--no-lazy-fetch`, asked once at load, unmeasured. Asking spends the
 * object reader's once-per-process `git --version` probe here, in setup, so no seed's count holds
 * it whichever seed runs first. And it states the version every count below depends on: the
 * production run opens its readers asking git, so a seed cannot hand that run a version as the
 * `content.gitRead` seed hands its own reader one.
 */
const LAZY_FETCH_GUARDED = ((): boolean => {
  const objects = openGitObjectReaders({});
  const guarded = objects.guardsLazyFetch();
  // Nothing to wait for: no reader has started, so the set holds no child, and close never rejects.
  objects.close().catch(() => undefined);
  return guarded;
})();

/**
 * The git calls of a population that keys its members from a fresh snapshot: the key's snapshot,
 * its flag listing and its LFS attribute listing, the write path's fresh three, the members
 * listing and the object reader: one `cat-file --batch-command` from git 2.36, else a
 * `--batch-check` and a `--batch` child. A git before 2.45 cannot be told not to fetch a missing
 * object, so the members first ask whether the repository is a partial clone: two `git config`
 * calls (`isPartialClone`).
 */
const POPULATION_GIT_CALLS = 9 + (gitAtLeast(2, 36) ? 0 : 1) + (LAZY_FETCH_GUARDED ? 0 : 2);

/** A logger that keeps what it is told, so a seed can read back a warning. */
function recordingLogger(lines: string[]): Logger {
  const keep = (message: string): void => {
    lines.push(message);
  };
  return { info: keep, warn: keep, error: keep, debug: keep };
}

/** A statement naming no relation. */
const PLAIN_STATEMENT = 'SELECT 1 AS x';

/** A self-referencing YAML anchor: refused at its nesting depth, at once, every run. */
const CYCLIC_FRONTMATTER = '---\ncyc: &anchor\n  self: *anchor\n---\n\n# Cyclic\n';

/**
 * A committed tree, queried through the real query lane against a private
 * store, with the process's temp directory already private to the seed.
 *
 * @param scope - The seed's scope
 * @param files - Root-relative path to content
 * @returns A run of one query over the tree, returning every warning it logged
 */
function queriedTree(scope: SeedScope, files: Readonly<Record<string, string>>, statement?: string): () => Promise<ActResult> {
  return queriedTreeAt(scope, files, statement).query;
}

/**
 * {@link queriedTree}, with the committed tree's root: for a seed that edits the tree between runs.
 *
 * @param scope - The seed's scope
 * @param files - The tree, written and committed; a function of the root for a tree that names its own place
 * @returns The root, and the query act
 */
function queriedTreeAt(
  scope: SeedScope,
  files: Readonly<Record<string, string>> | ((root: string) => Readonly<Record<string, string>>),
  statement = PLAIN_STATEMENT,
): { root: string; query: () => Promise<ActResult> } {
  // First, so the parse cache (under the temp directory) and every directory
  // below start empty: a parse cache another run filled would turn a dispatch
  // into a hit.
  enterPrivateTmp(scope);
  const root = scope.dir();
  for (const [name, content] of Object.entries(typeof files === 'function' ? files(root) : files)) writeFileSync(safePath.join(root, name), content, 'utf8');
  commitTestFixture(root);
  useCacheRoot(scope.dir());
  return { root, query: queryOf(root, statement) };
}

/** Make a fresh directory the seed's temp directory. */
function enterPrivateTmp(scope: SeedScope): void {
  const tmp = scratchTmpdirEnv('vat-work-seed-tmp-');
  tmp.enter();
  scope.defer(() => tmp.leave());
}

/** Point the store at `cacheDir` for the seed. */
function useCacheRoot(cacheDir: string): void {
  vi.stubEnv(VAT_CACHE_DIR_ENV, cacheDir);
  // Tag the cache root here, unmeasured: its once-per-process guard walks the
  // current directory's chain from the filesystem root (`fs.lstat`), a count set
  // by where the checkout lives, not by the population the act measures.
  markVatCacheRoot();
}

/** One run of `statement` over the tree at `root`, returning every warning it logged and its answer. */
function queryOf(root: string, statement: string): () => Promise<ActResult> {
  return async () => {
    const lines: string[] = [];
    await withQueriedProjection(
      { root, verb: 'resources query', perFileRows: 'all', logger: recordingLogger(lines), statements: [statement], base: undefined, watched: undefined , onPopulated: undefined, modulesPrinted: undefined},
      (ask) => {
        lines.push(JSON.stringify(ask(statement)));
      },
    );
    return lines.join('\n');
  };
}

/** A committed tree and the cache one cold run left, for every seed that starts from that state. */
interface PrimedTree {
  /** The cold run itself, as an act: what it leaves is kept for {@link PrimedTree.again}. */
  readonly cold: (scope: SeedScope) => Act;
  /** The tree and a private copy of the primed cache, priming first when no seed has; asks `statement`, else the prime's own. */
  readonly again: (scope: SeedScope, statement?: string) => Promise<{ root: string; query: () => Promise<ActResult> }>;
}

/**
 * One cold run shared by the seeds that start after it. Each gets the tree as committed and its own
 * copy of the cache, so what a seed edits or writes reaches no other, in any order.
 *
 * @param files - The tree
 * @param statement - What the cold run asks
 * @returns The primed tree, built at first use
 */
function primedTree(files: Readonly<Record<string, string>>, statement?: string): PrimedTree {
  let kept: { readonly root: string; readonly cache: string } | undefined;
  const cold = (scope: SeedScope): Act => {
    const { root, query } = queriedTreeAt({ ...scope, dir: scope.suiteDir }, files, statement);
    const cache = process.env[VAT_CACHE_DIR_ENV] ?? '';
    return async () => {
      const result = await query();
      const copy = scope.suiteDir();
      cpSync(cache, copy, { recursive: true });
      kept ??= { root, cache: copy };
      return result;
    };
  };
  return {
    cold,
    again: async (scope, asked = statement ?? PLAIN_STATEMENT) => {
      if (kept === undefined) await cold(scope)();
      if (kept === undefined) throw new Error('The cold run kept nothing.');
      const { root, cache } = kept;
      for (const [name, content] of Object.entries(files)) writeFileSync(safePath.join(root, name), content, 'utf8');
      const own = scope.dir();
      cpSync(cache, own, { recursive: true });
      enterPrivateTmp(scope);
      useCacheRoot(own);
      return { root, query: queryOf(root, asked) };
    },
  };
}

/**
 * One document admitted from disk: stated, read, keyed and parsed once, on a
 * private parse cache so the parse is a dispatch, never another run's hit.
 *
 * @param label - Makes the document unique to this seed
 * @returns The seed
 */
function admissionSeed(label: string): Seed {
  const content = uniqueDocument(label);
  return {
    prepare: (scope) => {
      const root = scope.dir();
      const file = safePath.join(root, 'admitted.md');
      writeFileSync(file, content, 'utf8');
      const registry = new ResourceRegistry({
        baseDir: root,
        parseCache: new ParseCache({ cacheDir: scope.dir(), enabled: true }),
      });
      return async () => {
        await registry.addResource(file);
        return undefined;
      };
    },
    // The stat follows the file's chain first: one lstat, the file itself below the root.
    delta: {
      ...readAndKeyed(content),
      'fs.stat': 1,
      'fs.lstat': 1,
      'parse.dispatched': 1,
      'parse.cache.written': 1,
      'registry.admitted': 1,
    },
  };
}

/** One plain document: what every population seed's tree holds. */
const PLAIN_TREE = { 'a.md': '# A\n\nPlain.\n' };

/** {@link PLAIN_TREE} after one run: the cold seed's, which the served seed starts from. */
const PLAIN_PRIMED = primedTree(PLAIN_TREE);

/**
 * A memory file importing a document: the harness pass derives a pair for each. Bytes no other
 * seed holds, so no earlier seed's parse entry in this process answers one of them.
 */
const IMPORTING_TREE = { 'a.md': '# Imported\n\nPlain.\n', 'CLAUDE.md': '# Memory\n\n@a.md\n' };

/**
 * A document with a reference of each kind: a markdown link (an AST form) and an `@` import (a
 * lexical form). Bytes no other seed holds.
 */
const REFERENCING_TREE = { 'a.md': '# Referencing\n\nSee [b](./b.md) and @b.md.\n', 'b.md': '# B of the referencing tree\n' };

/** The references {@link REFERENCING_TREE} stores: its AST row and its lexical row. */
const REFERENCING_ROWS = { ast: 1, lexical: 1 } as const;

/** Two documents of their own bytes, the second edited after the prime, so only its key is uncovered. */
const EDITED_TREE = { 'a.md': '# Kept\n\nPlain.\n', 'b.md': '# Edited\n\nBefore.\n' };

/** `b.md`'s bytes after the edit. */
const EDITED_B = '# Edited\n\nAfter.\n';

/** A manifest that does not parse: its pair is `defective`. */
const MALFORMED_MANIFEST = '{ "name": \n';

/**
 * One routed `package.json` after a query naming a `data` relation, so the data stage ran: the
 * extracting seed's run, which the served seeds start from.
 */
const DATA_PRIMED = primedTree({ 'package.json': '{ "name": "data-seed" }\n' }, 'SELECT COUNT(*) AS n FROM data__files');

/**
 * A served query naming `tsconfig_files` over a package no script compiles, whose project config
 * declares its one config in `resources.typescript.configs`: the data stage places the one entry
 * under the root (`resolve.tsconfig.declared`), and the step parses it as level 0 of the walk.
 *
 * @returns The seed
 */
function declaredTsconfigSeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = queriedTree(scope, {
        'package.json': '{"name": "declared-tsconfig-seed"}\n',
        'vibe-agent-toolkit.config.yaml': 'resources:\n  typescript:\n    configs: [./tsconfig.json]\n',
        'tsconfig.json': '{"files": ["a.ts"]}\n',
        'a.ts': 'export const declaredSeed = 1;\n',
      }, 'SELECT COUNT(*) AS n FROM tsconfig_files');
      await query();
      return query;
    },
    delta: {
      'resolve.tsconfig.declared': 1,
      // The warm run serves the one config whole: no wave, its recorded calls validated.
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.entriesListed': 4,
      'reduce.tsconfig.subjectsServed': 1,
      'reduce.tsconfig.callsValidated': 8,
      // The served extent, as every served seed: one extent read, one blob-tier read.
      'store.rows.decoded.persistent': 23,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'extent.served': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      // The two declared pairs (package.json and tsconfig.json), each served from the row-set tier (rows measured).
      'rowSet.storeServed': 2,
      'rowSet.rows.decoded': 4,
      // The served run's three git calls and one snapshot, plus the listability check's listing.
      'git.calls': 3 + 1,
      'git.listings': 1,
      'git.snapshots': 1,
      // The git marker's chain twice (the run's crawl-source choice, the listability check's). Placing
      // the entry looks nothing up: only the root and the config file's directory are real-pathed.
      'fs.lstat': 2 * GIT_MARKER_LSTATS,
    },
  };
}

/**
 * A served query naming `tsconfig_files` over a package whose one build script compiles one config,
 * whose `files` name a git file and an absent one and whose `outDir` leaves the root: the tsconfig
 * step reads the package.json and the config (one declared read each), parses in one job (a wave)
 * over the three-file listing, answers one config, and records the absent literal entry as one reach
 * outside git. The `outDir` makes the subject depend on the root's place, so it is not served from
 * the store but computed on the warm run (the wave), reason `rootDependent`. The warm demand checks
 * the tree is listable (`git.listings`).
 *
 * @returns The seed
 */
function tsconfigQuerySeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = queriedTree(scope, {
        'package.json': '{"name": "tsconfig-seed", "scripts": {"build": "tsc -p tsconfig.json"}}\n',
        'tsconfig.json': '{"compilerOptions": {"outDir": "../out"}, "files": ["a.ts", "gen.ts"]}\n',
        'a.ts': 'export const tsconfigSeed = 1;\n',
      }, 'SELECT COUNT(*) AS n FROM tsconfig_files');
      await query();
      return query;
    },
    delta: {
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 3,
      'resolve.tsconfig.reachesOutsideGit': 1,
      // The output map the parse job builds over the config's one root file, which it reads as a ts
      // pair: two rows more than a served run decodes (measured).
      'resolve.ts.outputMapBuilds': 1,
      'resolve.ts.outputMapEntries': 1,
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.rootDependent': 1,
      'reduce.tsconfig.rootDependent.output': 1,
      // The served extent, as every served seed: one extent read, one blob-tier read.
      'store.rows.decoded.persistent': 19,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'extent.served': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      // The two declared reads (package.json and tsconfig.json), each served from the row-set tier:
      // a head row each, and the config's and manifest's node rows (eight between them).
      'rowSet.storeServed': 2,
      'rowSet.rows.decoded': 2 + 8 + 2,
      // The served run's three git calls and one snapshot, plus the listability check's listing.
      'git.calls': 3 + 1,
      'git.listings': 1,
      'git.snapshots': 1,
      // The git marker's chain twice: the run's crawl-source choice, and the listability check's.
      'fs.lstat': 2 * GIT_MARKER_LSTATS,
    },
  };
}

/** The tree every `ts_import_targets` seed starts from: one emitting config over a root file importing a second. */
function tsResolveTree(outDir: string): Record<string, string> {
  return {
    'package.json': '{"name": "ts-resolve-seed", "scripts": {"build": "tsc -p tsconfig.json"}}\n',
    'tsconfig.json': `{"compilerOptions": {"outDir": "${outDir}"}, "files": ["a.ts"]}\n`,
    'a.ts': "import { b } from './b';\nexport const a = b;\n",
    'b.ts': 'export const b = 1;\n',
  };
}

/**
 * A query whose relation the run refuses, as an act that reports the refusal's code: a refusal is an
 * answer, and the run files what it computed for it.
 *
 * @param query - The run of one query
 * @returns The same run, its refusal returned rather than thrown
 */
function refusedQuery(query: () => Promise<ActResult>): () => Promise<ActResult> {
  return async () => {
    try {
      await query();
    } catch (error) {
      if (error instanceof RelationRefusedError) return error.message;
      throw error;
    }
    throw new Error('The query was expected to be refused.');
  };
}

/** The statement every `ts_import_targets` seed asks. */
const TS_RESOLVE_STATEMENT = 'SELECT COUNT(*) AS n FROM ts_import_targets';

/** The root-independent tree after one run, so every subject of both steps is stored. */
const DIST_PRIMED = primedTree(tsResolveTree('dist'), TS_RESOLVE_STATEMENT);

/** The pairs of {@link tsResolveTree}: each is routed, so each has a head row read once when the run is served. */
const TS_TREE_PAIRS = Object.keys(tsResolveTree('dist')).length;

/** The node rows of the tree's one manifest that the workspace step decodes in every run, served or not. */
const MANIFEST_NODE_ROWS = 4;

/**
 * What every run served whole from the store moves, whatever its statement: one extent read and one
 * blob-tier read, the rows that decode (measured: the same for every tree here), and the run's one
 * snapshot, its three git calls and the listability check's listing.
 */
const SERVED_RUN = {
  'store.rows.decoded.persistent': 23,
  'store.reads.extent': 1,
  'store.reads.blob': 1,
  'extent.served': 1,
  'git.calls': 3 + 1,
  'git.listings': 1,
  'git.snapshots': 1,
} as const;

/**
 * The walk of a resolve subject computed over {@link tsResolveTree}: one config, the two files it
 * reaches under one owning manifest (one host), the one collected reference, the output map over the
 * config's one root file, and the two parse stand-ins (see {@link tsResolveQuerySeed}).
 */
const TREE_WALK = {
  'resolve.ts.configs': 1,
  'resolve.ts.files': 2,
  'resolve.ts.references': 1,
  'resolve.ts.hosts': 1,
  'resolve.ts.outputMapBuilds': 1,
  'resolve.ts.outputMapEntries': 1,
  'resolve.ts.modeStandIns': 2,
} as const;

/**
 * A served query naming `ts_import_targets` over a package whose one build script compiles one
 * emitting config whose `outDir` leaves the root (`../out`), whose one root file imports a second
 * file: the workspace step, the tsconfig step (as {@link tsconfigQuerySeed}, with no reach outside
 * git) and the resolve step run. The output location depends on the root's place, so neither step's
 * subject can be stored: both are recomputed on the second run, reason `rootDependent`, `output`.
 * The resolve step then resolves one config, walks two files (the root file and the one it reaches)
 * under one owning manifest (one host), resolves the one collected reference, builds the run's one
 * output map over the config's one root file (one entry: `b.ts` is reached, not a root file), and
 * parses two stand-ins: the import's mode stand-in and the module-indicator stand-in both files
 * share (one package scope, one extension, one text). Every `resolve.ts.*` seed is this one.
 *
 * @returns The seed
 */
function tsResolveQuerySeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = queriedTree(scope, tsResolveTree('../out'), TS_RESOLVE_STATEMENT);
      await query();
      return query;
    },
    delta: {
      ...SERVED_RUN,
      ...TREE_WALK,
      // The tsconfig step, as the tsconfig seed: one config, one wave over the four-file listing.
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 4,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      // Four pairs served from the row-set tier (package.json, tsconfig.json, a.ts, b.ts): a head row
      // each, and the rows the steps decode (the manifest's and config's nodes, the two ts pairs' files
      // and imports).
      'rowSet.storeServed': 4,
      'rowSet.rows.decoded': 14,
      // The git marker's chain three times: the run's crawl-source choice, the listability check's,
      // and the ts instance's git-content routing (`gitExtentSelected`).
      'fs.lstat': 3 * GIT_MARKER_LSTATS,
      // Neither subject can be stored: both depend on the root's place through the config's `outDir`.
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.rootDependent': 1,
      'reduce.tsconfig.rootDependent.output': 1,
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.rootDependent': 1,
      'reduce.tsResolve.rootDependent.output': 1,
    },
  };
}

/** The resolve step's one seed, filed under each of its walk counters and the rootDependent output ones. */
const TS_RESOLVE_SEED = tsResolveQuerySeed();

/**
 * What a run moves when an edit between the runs made the extent miss (re-derived, written, its
 * snapshot taken twice) beside the steps' own counters: the same for every edit seed.
 */
const RECOMPUTED_AFTER_EDIT = {
  'store.reads.extent': 1,
  // The stored files' sizes, then their other rows.
  'store.reads.blob': 2,
  'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
  'extent.derived': 1,
  'git.calls': POPULATION_GIT_CALLS,
  'git.snapshots': 2,
  'fs.lstat': 2 * GIT_MARKER_LSTATS,
} as const;

/**
 * What a run moves whose resolve subject alone is recomputed because of an import (the tsconfig
 * subject is served): the extent served, the subject's walk over the two files and their two
 * references, and the tsconfig subject's served questions.
 */
const RESOLVE_ONLY_RECOMPUTED = {
  'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
  'fs.lstat': 3 * GIT_MARKER_LSTATS,
  'resolve.tsconfig.configs': 1,
  'resolve.tsconfig.entriesListed': 4,
  'resolve.ts.configs': 1,
  'resolve.ts.files': 2,
  'resolve.ts.references': 2,
  'resolve.ts.hosts': 1,
  'resolve.ts.modeStandIns': 2,
  'rowSet.storeServed': 4,
  'rowSet.rows.decoded': 10,
  'reduce.tsconfig.subjectsServed': 1,
  'reduce.tsconfig.callsValidated': 9,
  'reduce.tsResolve.subjectsRecomputed': 1,
} as const;

/**
 * The same query over a root-independent tree (`outDir: "dist"`), asked a second time unchanged:
 * every subject of both steps is served from the stored reduce, and nothing is walked. With `failRestamp`,
 * the second run's write of the held keys' re-stamp is made to fail: the run still succeeds, and counts it.
 *
 * @param failRestamp - Whether the second run's re-stamp write fails
 * @returns The seed
 */
function servedReduceSeed(failRestamp = false): Seed {
  return {
    prepare: async (scope) => {
      const { query } = await DIST_PRIMED.again(scope);
      // The second run serves everything and files nothing, so its only write is the re-stamp.
      if (failRestamp) vi.stubEnv(TEST_FAIL_REDUCE_WRITE_ENV, '1');
      return query;
    },
    delta: {
      ...SERVED_RUN,
      ...(failRestamp ? { 'reduce.restampFailed': 1 } : {}),
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'fs.lstat': 3 * GIT_MARKER_LSTATS,
      // Both steps ask for what they demand and walk nothing: the config is read as a demanded config.
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.entriesListed': 4,
      'resolve.ts.configs': 1,
      // Each pair's head row, and the manifest's nodes: no row of a config or of a ts file's imports.
      'rowSet.storeServed': TS_TREE_PAIRS,
      'rowSet.rows.decoded': TS_TREE_PAIRS + MANIFEST_NODE_ROWS,
      'reduce.tsconfig.subjectsServed': 1,
      // The questions each stored subject asked, put again to this run's answers (measured).
      'reduce.tsconfig.callsValidated': 9,
      'reduce.tsResolve.subjectsServed': 1,
      'reduce.tsResolve.callsValidated': 13,
    },
  };
}

/**
 * The served seed over a config that includes by pattern (`*.ts`), with one matched file removed
 * between the runs: the directory listing both steps recorded about the config moved, so each
 * recomputes the config's subject, reason `changed` (the config's own text, and so its subject, is the
 * same). Nothing imports the removed file.
 *
 * @returns The seed
 */
function changedTsconfigSeed(): Seed {
  return {
    prepare: async (scope) => {
      const { root, query } = queriedTreeAt(scope, { ...tsResolveTree('dist'), 'tsconfig.json': '{"compilerOptions": {"outDir": "dist"}, "include": ["*.ts"]}\n', 'c.ts': 'export const c = 3;\n' }, TS_RESOLVE_STATEMENT);
      await query();
      rmSync(safePath.join(root, 'c.ts'));
      return query;
    },
    delta: {
      ...RECOMPUTED_AFTER_EDIT,
      // Every file left is a stored one, so git is asked no size.
      'git.calls': POPULATION_GIT_CALLS - 1,
      'store.rows.decoded.persistent': 4,
      'store.writes.persistent': 3,
      'store.rows.written.persistent': 4,
      'blob.storeServed': 4,
      'fs.stat': 4,
      ...TREE_WALK,
      'resolve.ts.outputMapEntries': 2,
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 4,
      'rowSet.storeServed': 4,
      'rowSet.rows.decoded': 14,
      // The config's recorded listing no longer holds: its subject is recomputed as changed. Three
      // of its questions were put before one moved. The resolve subject over it is a new subject:
      // its key names the config's document, which moved.
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.changed': 1,
      'reduce.tsconfig.callsValidated': 3,
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.absent': 1,
    },
  };
}

/** The data schema every claiming seed's collections declare: an object with a `name`. */
const SEED_DATA_SCHEMA = { path: 'schemas/data.json', text: '{"type": "object", "required": ["name"]}\n' } as const;

/**
 * The `fs.lstat`s one claimed file one directory below the root costs a crawl, the same five a
 * document at that depth costs (a claim adds none): its directory and itself walked below the root
 * by the population's realpath of it (its identity), the realization's own lstat of it, then its
 * directory and itself walked again by the admission's followed stat. The second walk is not the
 * first one repeated by the claim: the first runs inside the population's bracket, whose memo of
 * each place's kind is gone by the time the registry admits the file. Every crawled file pays it,
 * so sharing that memo is a crawl change of its own, not this seed's.
 */
const CLAIMED_FILE_LSTATS = 5;

/** The `fs.lstat`s loading {@link SEED_DATA_SCHEMA} walks below the root: its directory and itself. */
const SCHEMA_LSTATS = 2;

/** A collection claiming the JSON files under `dir` for {@link SEED_DATA_SCHEMA}. */
function claimingCollection(dir: string): CollectionConfig {
  // An include entry with no glob character is a directory, so the files are named by pattern.
  return { include: [`${dir}/**/*.json`], validation: { dataSchema: SEED_DATA_SCHEMA.path } };
}

/** A claiming seed's data file: an object with the `name` {@link SEED_DATA_SCHEMA} requires. */
function claimedDataText(label: string, file: string): string {
  return `{"name": "${label} ${file}"}\n`;
}

/** What a claiming seed builds, and what its act moves past the crawl's own work. */
interface ClaimingSeedSpec {
  /** Names the seed in its data files. */
  readonly label: string;
  /** The data files' root-relative paths. */
  readonly dataFiles: readonly string[];
  /** The project's collections. */
  readonly collections: Readonly<Record<string, CollectionConfig>>;
  /** Whether the act validates the crawled registry too. */
  readonly validate: boolean;
  /** The collection matchers the act compiles: one per declaring collection per claim-decider build. */
  readonly matchersCompiled: number;
  /** What validating moves beyond rereading the files: extractions and verdicts. */
  readonly verdicts?: Partial<Record<SeededCounter, number>>;
  /**
   * The store the act's run holds, opened in `prepare`, or none; with one, `prepare` runs the act
   * once unmeasured first when `warm`, so the measured run is served what that one filed, and
   * `population` is what the store-holding crawl moves in place of the store-off crawl's counts.
   */
  readonly store?: { readonly warm: boolean; readonly population: Partial<Record<SeededCounter, number>> };
  /** The schema the collections declare, in place of {@link SEED_DATA_SCHEMA}'s, and the findings it makes per data file. */
  readonly schema?: { readonly text: string; readonly findingsPerFile: number };
}

/**
 * Crawl `root` whole in a run of its own, admitting every claimed file, and, when `validate`,
 * validate the crawled registry: the seed's data files satisfy {@link SEED_DATA_SCHEMA}, so the
 * validation reports no data-schema finding, or the seed's own schema's findings.
 *
 * @param root - The tree
 * @param config - The project config declaring the spec's collections
 * @param spec - The seed's collections, act and schema
 * @param cache - The store the run holds, or none
 * @returns Nothing to report
 */
function crawlClaimed(root: string, config: ProjectConfig, spec: ClaimingSeedSpec, cache: PopulationCache | undefined): Promise<ActResult> {
  const { collections, validate } = spec;
  return withRunPopulation({
    root,
    outputs: [],
    membersOf: NO_GIT_MEMBERS,
    gitTracker: new GitTracker(root),
    cacheOf: () => Promise.resolve(cache),
    questionCacheOf: () => Promise.resolve(undefined),
    holdsStore: cache !== undefined,
    collectionsFor: () => Promise.resolve(collections),
    onHomeSettled: IGNORE_HOME_SETTLEMENT,
  }, async (population) => {
    const registry = ResourceRegistry.forRun(population, { baseDir: root, gitTracker: population.gitTracker, config });
    await registry.crawl({ baseDir: root, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', populationSource: population.source, dataClaims: 'project' });
    if (validate) {
      const { issues } = await registry.validate({ skipGitIgnoreCheck: true });
      const findings = issues.filter((issue) => issue.code.startsWith('DATA_SCHEMA_'));
      expect(findings).toHaveLength((spec.schema?.findingsPerFile ?? 0) * spec.dataFiles.length);
    }
    return undefined;
  });
}

/**
 * What a claiming seed's crawl reads and keys, from the files it writes: with no store, each claimed
 * data file; with a store, cold, every member (the schema file too), since the crawl derives the
 * extent through the store; warm, nothing, the extent served whole.
 *
 * @param spec - The seed
 * @param files - Every file the seed writes, by path
 * @returns The files read and keyed, and their bytes
 */
function keyedByCrawl(spec: ClaimingSeedSpec, files: Readonly<Record<string, string>>): { readonly files: number; readonly bytes: number } {
  if (spec.store?.warm === true) return { files: 0, bytes: 0 };
  const read = spec.store === undefined ? spec.dataFiles : Object.keys(files);
  return { files: read.length, bytes: read.reduce((total, path) => total + Buffer.byteLength(files[path] ?? '', 'utf8'), 0) };
}

/**
 * A whole-project crawl of a tree whose collections declare a `dataSchema`, in a run of its own with
 * no store and every cache private to the seed, and, when `validate`, the crawled registry's
 * validation. Each data file is admitted by its claim alone (no document matches), read, keyed and
 * statted once; validating extracts it from that same read (the run's one read and key per file)
 * and loads the schema.
 *
 * @param spec - The seed's tree, collections and act
 * @returns The seed
 */
function claimingSeed(spec: ClaimingSeedSpec): Seed {
  const { label, dataFiles, collections, validate } = spec;
  const files: Record<string, string> = { [SEED_DATA_SCHEMA.path]: spec.schema?.text ?? SEED_DATA_SCHEMA.text };
  for (const file of dataFiles) files[file] = claimedDataText(label, file);
  const keyed = keyedByCrawl(spec, files);
  return {
    prepare: async (scope) => {
      // The temp directory private to the seed first, so every cache below it starts empty.
      const tmp = scratchTmpdirEnv('vat-work-seed-tmp-');
      tmp.enter();
      scope.defer(() => tmp.leave());
      const root = scope.dir();
      vi.stubEnv(VAT_CACHE_DIR_ENV, scope.dir());
      markVatCacheRoot();
      for (const [name, content] of Object.entries(files)) {
        mkdirSyncReal(safePath.join(root, name.slice(0, name.lastIndexOf('/'))), { recursive: true });
        writeFileSync(safePath.join(root, name), content, 'utf8');
      }
      // Find the (absent) repository above the root here, unmeasured: the walk probes `.git` up to
      // the first directory this process already asked about, a count set by which seed ran first.
      expect(gitFindRoot(root)).toBeNull();
      const config = ProjectConfigSchema.parse({ resources: { collections } });
      const cache: PopulationCache | undefined = spec.store === undefined
        ? undefined
        : { store: storeOf(scope), treeHash: 'seed-tree', treeUnchanged: () => true };
      const act = () => crawlClaimed(root, config, spec, cache);
      if (spec.store?.warm === true) await act();
      return act;
    },
    delta: {
      'registry.built': 1,
      'extent.derived': 1,
      'registry.admitted': dataFiles.length,
      'dataSchema.claimed': dataFiles.length,
      'collection.matchers.compiled': spec.matchersCompiled,
      'fs.stat': dataFiles.length,
      'fs.lstat': CLAIMED_FILE_LSTATS * dataFiles.length + (validate ? SCHEMA_LSTATS : 0),
      ...(validate ? { 'schema.files.read': 1 } : {}),
      'content.read': keyed.files,
      'content.hashed': keyed.files,
      'content.hashedBytes': keyed.bytes,
      ...spec.verdicts,
      ...spec.store?.population,
    },
  };
}

/**
 * Two data files one collection claims, validated with no store: each file extracted, checked and
 * its one verdict computed once, and the one schema file read once. Filed under every counter it
 * pins, so its act runs once.
 */
const VALIDATED_SEED: Seed = claimingSeed({
  label: 'validated-claims-seed',
  dataFiles: ['data/a.json', 'data/b.json'],
  collections: { data: claimingCollection('data') },
  validate: true,
  matchersCompiled: 4,
  verdicts: { 'dataSchema.extracted': 2, 'dataSchema.validated': 2, 'dataSchema.verdicts.computed': 2 },
});

/**
 * One statement over two tables of one map that is given two files, and over a reduce of its rows, asked again of a
 * primed tree: each module loaded once, each file mapped once and the reduce run once, whatever the store holds.
 */
const MAPPED_SEED: Seed = {
  prepare: async (scope) => {
    const { root, query } = queriedTreeAt(scope, {
      'a.txt': 'a',
      'b.txt': 'b',
      'same-as-b.txt': 'b',
      'sizes.ts': "import { defineMap } from 'vibe-agent-toolkit/authoring';\nexport default defineMap({ input: { kinds: ['raw'] }, tables: { sizes: { size: { type: 'integer' } } }, map: ({ text }) => ({ sizes: [{ size: text.length }] }) });\n",
      'total.ts': "import { defineReduce } from 'vibe-agent-toolkit/authoring';\nexport default defineReduce({ input: { rows: { of: { n: { type: 'integer' } } } }, tables: { total: { n: { type: 'integer' } } }, reduce: ({ rows }) => ({ total: rows.of }) });\n",
      'vibe-agent-toolkit.config.yaml': 'resources:\n  maps:\n    raw_sizes: { module: ./sizes.ts, include: ["*.txt"] }\n  reduces:\n    all_total: { module: ./total.ts, rows: { of: "SELECT root, size AS n FROM raw_sizes__sizes" } }\n',
    });
    // The population alone: no statement of it names the map or the reduce, so the store holds none of its rows.
    await query();
    return queryOf(root, 'SELECT size FROM raw_sizes__sizes JOIN raw_sizes__routes USING (path) WHERE size IN (SELECT n FROM all_total__total)');
  },
  delta: {
    'map.modulesLoaded': 1,
    'map.filesMapped': 2,
    'reduce.modulesLoaded': 1,
    'reduce.run': 1,
    // A row of each file.
    'store.rows.written.persistent': 2,
    'store.writes.persistent': 1,
    // The two files, probed once each and read through one `cat-file --batch`.
    'content.gitRead': 2,
    'content.gitSized': 2,
    'fs.stat': 2,
    // A served population's three, which links are checked out as files, for the map's module and the reduce's alike, and the reader above.
    'git.calls': 5,
    'git.snapshots': 1,
    'extent.served': 1,
    'store.reads.extent': 1,
    'store.reads.blob': 1,
    'store.rows.decoded.persistent': 32,
    // The query, and the reduce's own statement twice as it is judged and twice as it is read: for what it opens, and for the functions it calls.
    'statement.explained': explained({ handles: 1, gatedCalls: 5 }),
    // The population's, and the check that no link stands on the way to the module.
    'fs.lstat': 2 * GIT_MARKER_LSTATS,
  },
};

/** The seeds filed under several counters: each act runs once, and every counter's case asserts the whole delta. */
const HYDRATION_SEED = hydrationSeed();

export const POPULATION_SEEDS: Readonly<Record<PopulationCounter, Seed>> = {
  // A cold population: the one document, a git member, read once from git and
  // parsed (the crawl reads and hashes nothing), the extent derived and written to
  // the store, and git asked for the tree: the key's snapshot, its flag listing and
  // its LFS attribute listing (`check-attr`), then the write path's fresh three: two
  // snapshots; plus the members listing and the one `cat-file --batch` reader. The
  // statement names no relation, so the run database is hydrated with none. The
  // miss reads the blob tier once in derivation, to reuse covered keys; an empty
  // store covers none. Each member the derivation keys is opened once for the
  // readability probe (`fs.stat`), reading nothing: a file git holds but the run
  // cannot open is unreadable store-on as store-off.
  'extent.derived': {
    prepare: PLAIN_PRIMED.cold,
    delta: {
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'store.writes.persistent': 2,
      'store.rows.written.persistent': 13,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'parse.dispatched': 1,
      'parse.cache.written': 1,
      'content.gitRead': 1,
      'content.gitSized': 1,
      'fs.stat': 1,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS + FIRST_POPULATION_LSTATS,
    },
  },
  // The same tree again: the extent served from the store, nothing parsed,
  // nothing hashed, three git calls (the key's snapshot, its flag listing and its
  // LFS attribute listing): one snapshot, no fresh one, since nothing is written.
  'extent.served': {
    prepare: async (scope) => (await PLAIN_PRIMED.again(scope)).query,
    delta: {
      'store.rows.decoded.persistent': 13,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.served': 1,
      'git.calls': 3,
      'git.snapshots': 1,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
  },
  // A cold population over a memory file that imports the plain document: the
  // harness pass derives the memory file's pair and the imported document's,
  // and everything else is the cold `extent.derived` seed's over two documents.
  'harness.pairsDerived': {
    prepare: (scope) => queriedTree(scope, IMPORTING_TREE),
    delta: {
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'store.writes.persistent': 2,
      'store.rows.written.persistent': 26,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'harness.pairsDerived': 2,
      'parse.dispatched': 2,
      'parse.cache.written': 2,
      // Each document's facts, then its harness pair: a git member is read again, never held.
      'content.gitRead': 4,
      'content.gitSized': 2,
      'fs.stat': 2,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS + FIRST_POPULATION_LSTATS,
    },
  },
  // A written miss after a prime, one file edited: the tree moves, so the extent
  // misses, and the unedited document's key is served from the stored blob tier:
  // read once in derivation, its 3 rows decoded and not written again, and no
  // parse lookup for it. Only the edited document is read, from git: the snapshot
  // stages its new bytes, and the crawl reads and hashes nothing. Both members are
  // keyed, so both are probed once (`fs.stat`).
  'blob.storeServed': {
    prepare: async (scope) => {
      const { root, query } = queriedTreeAt(scope, EDITED_TREE);
      await query();
      writeFileSync(safePath.join(root, 'b.md'), EDITED_B, 'utf8');
      return query;
    },
    delta: {
      'store.reads.extent': 1,
      // The stored document's size, then its other rows.
      'store.reads.blob': 2,
      'store.rows.decoded.persistent': 3,
      'store.writes.persistent': 2,
      // The edited document's rows, and the groups of extent rows it changed: the rest are shared.
      'store.rows.written.persistent': 5,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'blob.storeServed': 1,
      'parse.dispatched': 1,
      'parse.cache.written': 1,
      'content.gitRead': 1,
      // Only the edited member: the served one's size is in its stored row.
      'content.gitSized': 1,
      'fs.stat': 2,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
  },
  // A refusal no store holds forces the whole population again on the second
  // run: re-derived, the cyclic one dispatched and refused again, the stored
  // document's key served from the blob tier the miss reads, and the key's
  // snapshot and the write path's fresh one taken. One blob read: the hit's
  // holds every form the derivation asks for (`stored-reads.ts`), since the lexical
  // forms are copied inside SQLite. No blob row is decoded again.
  'store.miss.refusedPairs': {
    prepare: async (scope) => {
      const query = queriedTree(scope, { ...PLAIN_TREE, 'deep.md': CYCLIC_FRONTMATTER });
      await query();
      return query;
    },
    delta: {
      // The hit's 16, and the tree's 13 extent rows read again: the write merges the contexts another
      // command filed under this tree, so it reads them under its own lock.
      'store.rows.decoded.persistent': 29,
      'store.rows.decoded.repeated': 13,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'store.writes.persistent': 2,
      // The tree is the one already stored, so no row of it is written.
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'store.miss.refusedPairs': 1,
      'blob.storeServed': 1,
      'parse.dispatched': 1,
      'parse.refused.keyDetermined': 1,
      // The refused document alone is read again, from git; the stored one is served.
      'content.gitRead': 1,
      // Only the refused member: the stored one's size is in its stored row.
      'content.gitSized': 1,
      // Each of the two members the re-derivation keys is probed once.
      'fs.stat': 2,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
    reported: (result) => Number(/store miss: (\d+) refused/u.exec(result ?? '')?.[1] ?? Number.NaN),
  },
  // A cold query naming `data__files`: the cold `extent.derived` seed over one manifest (a member,
  // keyed by its object id and read once from git; the data stage reads its bytes through the same
  // memo, so never again), plus the row set extracted and written (one more write, its four rows: file, document,
  // the root node and `/name`), its head row read back through the reader, and `data__files`
  // copied from the store inside SQLite.
  'rowSet.extracted': {
    prepare: DATA_PRIMED.cold,
    delta: {
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'store.writes.persistent': 3,
      'store.rows.written.persistent': 11 + 4,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'rowSet.extracted': 1,
      'rowSet.rows.decoded': 1,
      'hydration.writes': 1,
      'hydration.rows.copied': 1,
      // Its facts, then its rows: a git member is read again, never held.
      'content.gitRead': 2,
      'content.gitSized': 1,
      'fs.stat': 1,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS + FIRST_POPULATION_LSTATS,
    },
  },
  // The same query again: the extent served, the row set found by the coverage read (its head row
  // decoded, nothing extracted or written) and `data__files` copied from the store.
  'rowSet.storeServed': {
    prepare: async (scope) => (await DATA_PRIMED.again(scope)).query,
    delta: {
      'store.rows.decoded.persistent': 11,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.served': 1,
      'rowSet.storeServed': 1,
      'rowSet.rows.decoded': 1,
      'hydration.writes': 1,
      'hydration.rows.copied': 1,
      'git.calls': 3,
      'git.snapshots': 1,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
  },
  // A cold query naming `data__routes` over a malformed manifest: the pair is defective, so nothing
  // is written to the row-set tier and nothing hydrated; `data__routes` is a derived relation.
  'rowSet.refused': {
    prepare: (scope) => queriedTree(scope, { 'package.json': MALFORMED_MANIFEST }, 'SELECT path, state FROM data__routes'),
    delta: {
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'store.writes.persistent': 2,
      'store.rows.written.persistent': 11,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.derived': 1,
      'rowSet.refused': 1,
      // Its facts, then its rows: a git member is read again, never held.
      'content.gitRead': 2,
      'content.gitSized': 1,
      'fs.stat': 1,
      'git.calls': POPULATION_GIT_CALLS,
      'git.snapshots': 2,
      'fs.lstat': GIT_MARKER_LSTATS + FIRST_POPULATION_LSTATS,
    },
  },
  // A served query naming `data__values`: the coverage read decodes the head row and nothing else.
  // The relation is joined inside SQLite from the routed pair's two stored nodes and its one route,
  // which is inserted for the join.
  'rowSet.rows.decoded': {
    prepare: async (scope) => (await DATA_PRIMED.again(scope, 'SELECT COUNT(*) AS n FROM data__values')).query,
    delta: {
      'store.rows.decoded.persistent': 11,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.served': 1,
      'rowSet.storeServed': 1,
      'rowSet.rows.decoded': 1,
      'hydration.writes': 1,
      'hydration.rows.written': 1,
      'hydration.rows.copied': 2,
      'git.calls': 3,
      'git.snapshots': 1,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
  },
  'hydration.writes': HYDRATION_SEED,
  'hydration.rows.written': HYDRATION_SEED,
  // A served query naming `blob_references`: the hit decodes the extent and the blob tier with the
  // AST references only, and the run database copies every reference form from the store inside
  // SQLite. `extent.served` below decodes 13 rows over a tree of one document with no reference;
  // this tree's decoded rows hold its one AST reference and none of its lexical ones, which reach
  // the answer through `hydration.rows.copied` alone.
  'hydration.rows.copied': {
    prepare: async (scope) => {
      const query = queriedTree(scope, REFERENCING_TREE, 'SELECT COUNT(*) AS n FROM blob_references');
      await query();
      return query;
    },
    delta: {
      'store.rows.decoded.persistent': 19 + REFERENCING_ROWS.ast,
      'store.reads.extent': 1,
      'store.reads.blob': 1,
      'hydration.writes': 1,
      'hydration.rows.copied': REFERENCING_ROWS.ast + REFERENCING_ROWS.lexical,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'extent.served': 1,
      'git.calls': 3,
      'git.snapshots': 1,
      'fs.lstat': GIT_MARKER_LSTATS,
    },
    reported: (result) => Number(/"n":(\d+)/u.exec(result ?? '')?.[1] ?? Number.NaN),
  },
  'statement.explained': explainedSeed(),
  'git.calls': {
    prepare: () => () => {
      checkGitInstalled();
      return undefined;
    },
    delta: { 'git.calls': 1 },
  },
  // Two snapshot requests in one bracket: the memo miss takes the one snapshot
  // (one git call), and the hit takes none. The repository's root is found
  // before, unmeasured, so the act walks no chain.
  'git.snapshots': {
    prepare: (scope) => {
      const root = scope.dir();
      writeFileSync(safePath.join(root, 'a.md'), PLAIN_TREE['a.md'], 'utf8');
      commitTestFixture(root);
      gitTreeSnapshot({ cwd: root });
      return () => withGitSnapshotCache(() => {
        expect(gitTreeSnapshot({ cwd: root }).ok).toBe(true);
        expect(gitTreeSnapshot({ cwd: root }).ok).toBe(true);
        return undefined;
      });
    },
    delta: { 'git.calls': 1, 'git.snapshots': 1 },
  },
  // A warm run's listability check: one ignored-side listing, read for its
  // stderr alone (one git call). The source is built before, unmeasured.
  'git.listings': {
    prepare: (scope) => {
      const root = scope.dir();
      writeFileSync(safePath.join(root, 'a.md'), PLAIN_TREE['a.md'], 'utf8');
      commitTestFixture(root);
      const source = new GitCrawlSource(root, []);
      return () => {
        source.assertListable();
        return undefined;
      };
    },
    delta: { 'git.calls': 1, 'git.listings': 1 },
  },
  'map.modulesLoaded': MAPPED_SEED,
  'map.filesMapped': MAPPED_SEED,
  'reduce.modulesLoaded': MAPPED_SEED,
  'reduce.run': MAPPED_SEED,
  'skillText.storeMiss': skillTextScanSeed(true),
  'skillText.noStore': skillTextScanSeed(false),
  'skillText.storeUnopened': skillTextStoreUnopenedSeed(),
  'skillText.outsideRoot': skillTextOutsideRootSeed(),
  // The gate judging a hit whose one member's tier holds one `blobs` row (whose
  // section rows are missing, so it declines): one row read, and no store counter.
  'checks.gate.rows.read': {
    prepare: () => async () => {
      const gate = createChecksOverlapGate({
        debug: false,
        cores: () => 2,
        childHomeKey: HOME_KEY,
        routing: parseRoutingFor(undefined, ROOT, undefined),
        spawn: () => Promise.reject(new Error('the seed never spawns')),
      });
      gate.onHomeSettled(HOME_KEY, hit({ [`${ROOT}/a.md`]: keyedRealization(BLOB_KEY) }, () => Promise.resolve(blobFactsReader(oneBlobRow()))));
      expect(await gate.decision).toEqual({ mode: 'sequential', declinedBy: { condition: 'member', member: 'a.md', route: 'readRoute' } });
      return undefined;
    },
    delta: { 'checks.gate.rows.read': 1 },
  },
};

const ADMISSION_SEED = admissionSeed('admitted');

/** The registry's and its collections' claims. */
export const REGISTRY_SEEDS: Readonly<Record<RegistryCounter, Seed>> = {
  // The registry's stat of the file it admits: the admission seed counts it too.
  'fs.stat': ADMISSION_SEED,
  // The chain walk before that stat: the admission seed counts it too.
  'fs.lstat': ADMISSION_SEED,
  'registry.built': {
    prepare: () => () => {
      expect(new ResourceRegistry().size()).toBe(0);
      return undefined;
    },
    delta: { 'registry.built': 1 },
  },
  'registry.admitted': ADMISSION_SEED,
  // A MIME resolver over two declaring collections, asked about three paths:
  // each collection's patterns compiled once when the resolver is built, none per path.
  'collection.matchers.compiled': {
    prepare: () => () => {
      const resolver = createCollectionMimeResolver({
        prose: { include: ['docs'], mimeType: 'text/markdown' },
        data: { include: ['data'], mimeType: 'application/json' },
      }, undefined);
      for (const name of ['a', 'b', 'c']) {
        expect(resolver.mimeFor(`${ROOT}/docs/${name}.md`, `docs/${name}.md`)).toBe('text/markdown');
      }
      return undefined;
    },
    delta: { 'collection.matchers.compiled': 2 },
  },
  // A crawl of two data files one collection claims: each admitted by its claim alone, counted
  // once. The collection's matcher is compiled for the population's narrowing, the registry's
  // filter, data routing, and the registry's one claim decider, which decides each data file's
  // collection membership and later its validation.
  'dataSchema.claimed': claimingSeed({ label: 'claimed-seed', dataFiles: ['data/a.json', 'data/b.json'], collections: { data: claimingCollection('data') }, validate: false, matchersCompiled: 4 }),
  // The same tree validated: each of the two claimed files extracted once and checked once. The
  // validation asks the registry's claim decider the crawl already built: no matcher compiles again.
  'dataSchema.extracted': VALIDATED_SEED,
  // One data file two collections claim under one schema, validated: extracted once however many
  // claims ask, and one verdict computed for the one (row set, schema set) pair. Each of the two
  // collections' matchers compiles as above.
  'dataSchema.validated': claimingSeed({
    label: 'validated-seed',
    dataFiles: ['data/a.json'],
    collections: { first: claimingCollection('data'), second: claimingCollection('data') },
    validate: true,
    matchersCompiled: 2 * 4,
    verdicts: { 'dataSchema.extracted': 1, 'dataSchema.validated': 2, 'dataSchema.verdicts.computed': 1 },
  }),
  // The same act: with no store, every claim's verdict computed.
  'dataSchema.verdicts.computed': VALIDATED_SEED,
  // The same act: validating reads the one schema file the collections declare, once per run.
  'schema.files.read': VALIDATED_SEED,
  // The same tree in a run holding a store, cold: each verdict computed and filed.
  'dataSchema.verdicts.written': claimingSeed({
    label: 'written-seed',
    dataFiles: ['data/a.json', 'data/b.json'],
    collections: { data: claimingCollection('data') },
    validate: true,
    matchersCompiled: 4,
    // The store-holding crawl derives the extent through the store: every member read and keyed
    // (`keyedByCrawl`); the extent and the verdicts written; git asked once for the tree; one
    // claim-decider build fewer than the store-off crawl.
    store: {
      warm: false,
      population: {
        'collection.matchers.compiled': 3,
        'fs.lstat': 19,
        'git.calls': 1,
        'store.reads.blob': 1,
        'store.reads.extent': 2,
        'store.writes.persistent': 2,
        'store.rows.written.persistent': 27,
      },
    },
    verdicts: { 'dataSchema.extracted': 2, 'dataSchema.validated': 2, 'dataSchema.verdicts.computed': 2, 'dataSchema.verdicts.written': 2 },
  }),
  // Again, after a run filed both: each verdict served, no file extracted.
  'dataSchema.verdicts.served': claimingSeed({
    label: 'served-seed',
    dataFiles: ['data/a.json', 'data/b.json'],
    collections: { data: claimingCollection('data') },
    validate: true,
    matchersCompiled: 4,
    // The extent served whole: no file read, keyed (`keyedByCrawl`) or extracted; the claimed files
    // statted for their realization; git asked once for the tree.
    store: {
      warm: true,
      population: {
        'collection.matchers.compiled': 3,
        'extent.derived': 0,
        'extent.served': 1,
        'fs.lstat': 6,
        'fs.stat': 4,
        'git.calls': 1,
        'store.reads.blob': 1,
        'store.reads.extent': 1,
        'store.rows.decoded.persistent': 11,
      },
    },
    verdicts: { 'dataSchema.validated': 2, 'dataSchema.verdicts.served': 2 },
  }),
  // A schema whose error carries a number JSON cannot hold (`1e400` reads as Infinity), in a run
  // holding a store: the verdict is computed and never filed. The crawl moves what the written
  // seed's does, for one data file and this schema.
  'dataSchema.verdicts.unstorable': claimingSeed({
    label: 'unstorable-seed',
    dataFiles: ['data/a.json'],
    collections: { data: claimingCollection('data') },
    validate: true,
    matchersCompiled: 4,
    schema: { text: '{"const": 1e400}\n', findingsPerFile: 1 },
    store: {
      warm: false,
      population: {
        'collection.matchers.compiled': 3,
        'fs.lstat': 14,
        'git.calls': 1,
        'store.reads.blob': 1,
        'store.reads.extent': 2,
        'store.writes.persistent': 2,
        'store.rows.written.persistent': 22,
      },
    },
    verdicts: { 'dataSchema.extracted': 1, 'dataSchema.validated': 1, 'dataSchema.verdicts.computed': 1, 'dataSchema.verdicts.unstorable': 1 },
  }),
};

/**
 * The served seed with `b.ts`, the file the root file imports, edited between the runs: what the
 * resolve subject recorded about the file moved, so it is recomputed, reason `changed`. The config's
 * text and listing did not move, so the tsconfig subject is served. The edited file is a new pair,
 * extracted.
 *
 * @returns The seed
 */
function changedResolveSeed(): Seed {
  return {
    prepare: async (scope) => {
      const { root, query } = await DIST_PRIMED.again(scope);
      writeFileSync(safePath.join(root, 'b.ts'), "import { c } from './c';\nexport const b = c;\n", 'utf8');
      return query;
    },
    delta: {
      ...RECOMPUTED_AFTER_EDIT,
      'store.rows.decoded.persistent': 3,
      'store.writes.persistent': 4,
      'store.rows.written.persistent': 12,
      'blob.storeServed': 3,
      // Its facts, then its rows: a git member is read again, never held.
      'content.gitRead': 2,
      'content.gitSized': 1,
      'fs.stat': 4,
      'rowSet.extracted': 1,
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.entriesListed': 4,
      'resolve.ts.configs': 1,
      'resolve.ts.files': 2,
      'resolve.ts.references': 2,
      'resolve.ts.hosts': 1,
      'resolve.ts.modeStandIns': 2,
      'rowSet.storeServed': 3,
      'rowSet.rows.decoded': 10,
      // The config and its listing did not move: the tsconfig subject is served. What the resolve
      // subject recorded about `b.ts` did: it is recomputed as changed, six of its questions put.
      'reduce.tsconfig.subjectsServed': 1,
      'reduce.tsconfig.callsValidated': 9,
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.changed': 1,
      'reduce.tsResolve.callsValidated': 6,
    },
  };
}

/**
 * The same query with a store-off environment on its one run: no reader, so every subject of both
 * steps is computed, reason `storeOff`.
 *
 * @returns The seed
 */
function storeOffReduceSeed(): Seed {
  return {
    prepare: (scope) => {
      const query = queriedTree(scope, tsResolveTree('dist'), TS_RESOLVE_STATEMENT);
      vi.stubEnv(PROJECTION_STORE_ENV, PROJECTION_STORE_OFF);
      return query;
    },
    delta: {
      // The run's one population, from nothing: the extent derived, every file read and hashed off
      // the disk (no store to hold its key), and every pair extracted in memory.
      'extent.derived': 1,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'content.read': TS_TREE_PAIRS,
      'content.hashed': TS_TREE_PAIRS,
      'content.hashedBytes': Object.values(tsResolveTree('dist')).reduce((total, text) => total + Buffer.byteLength(text), 0),
      'rowSet.extracted': TS_TREE_PAIRS,
      // A population that writes nothing: four git calls fewer than one that writes (measured).
      'git.calls': POPULATION_GIT_CALLS - 4,
      'git.snapshots': 1,
      'fs.lstat': 2 * GIT_MARKER_LSTATS + FIRST_POPULATION_LSTATS,
      ...TREE_WALK,
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 4,
      // No reader: nothing could be served, and nothing was asked of a store.
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.storeOff': 1,
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.storeOff': 1,
    },
  };
}

/**
 * The served seed's tree with a second config, listed from the start but demanded only by an edit
 * to the manifest's build script between the runs: the second config's subjects were never stored,
 * so both steps compute them, reason `absent`, while the first config's subjects are served.
 *
 * @returns The seed
 */
function absentReduceSeed(): Seed {
  return {
    prepare: async (scope) => {
      const { root, query } = queriedTreeAt(scope, { ...tsResolveTree('dist'), 'tsconfig.extra.json': '{"compilerOptions": {"outDir": "dist-extra"}, "files": ["b.ts"]}\n' }, TS_RESOLVE_STATEMENT);
      await query();
      writeFileSync(safePath.join(root, 'package.json'), '{"name": "ts-resolve-seed", "scripts": {"build": "tsc -p tsconfig.json && tsc -p tsconfig.extra.json"}}\n', 'utf8');
      return query;
    },
    delta: {
      ...RECOMPUTED_AFTER_EDIT,
      'store.rows.decoded.persistent': 4,
      'store.writes.persistent': 4,
      'store.rows.written.persistent': 10,
      'blob.storeServed': 4,
      // Its facts, then its rows: a git member is read again, never held.
      'content.gitRead': 2,
      'content.gitSized': 1,
      'fs.stat': 5,
      'rowSet.extracted': 1,
      'resolve.tsconfig.configs': 2,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 5,
      'resolve.ts.configs': 2,
      'resolve.ts.files': 1,
      'resolve.ts.hosts': 1,
      'resolve.ts.outputMapBuilds': 1,
      'resolve.ts.outputMapEntries': 1,
      'resolve.ts.modeStandIns': 1,
      'rowSet.storeServed': 4,
      'rowSet.rows.decoded': 14,
      // The first config's subjects are served; the second config's, which no run demanded before,
      // are computed and stored.
      'reduce.tsconfig.subjectsServed': 1,
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.absent': 1,
      'reduce.tsconfig.callsValidated': 9,
      'reduce.tsResolve.subjectsServed': 1,
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.absent': 1,
      'reduce.tsResolve.callsValidated': 13,
    },
  };
}

/**
 * A tsconfig-only query over a config whose `include` leaves the root: the inputs phase lists a
 * directory outside it, so the config's subject depends on the root's place, reason
 * `outside-question`. The relation is refused (`TSCONFIG_INPUTS_OUTSIDE_ROOT`) on both runs, and the
 * run files that answer anyway; `ts_import_targets` would refuse the same way, so the resolve step
 * does not run.
 *
 * @returns The seed
 */
function outsideQuestionTsconfigSeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = refusedQuery(queriedTree(scope, { ...tsResolveTree('dist'), 'tsconfig.json': '{"compilerOptions": {"outDir": "dist"}, "include": ["../shared/*.ts"]}\n' }, 'SELECT COUNT(*) AS n FROM tsconfig_files'));
      await query();
      return query;
    },
    delta: {
      ...SERVED_RUN,
      // The refused relation is still explained once, with no gated call to run.
      'statement.explained': explained({ handles: 1, gatedCalls: 0 }),
      'fs.lstat': 2 * GIT_MARKER_LSTATS,
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 4,
      // The parse job builds the config's output map, though its answer is a refusal.
      'resolve.ts.outputMapBuilds': 1,
      'rowSet.storeServed': 2,
      'rowSet.rows.decoded': 11,
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.rootDependent': 1,
      'reduce.tsconfig.rootDependent.outsideQuestion': 1,
    },
  };
}

/**
 * The served seed with an import whose specifier ends in the real root's own spelling after a space
 * (`./gone <root>`): the module is not found inside the root, so the host is asked nothing outside
 * it, but the write scan finds the root's place in the resolve subject's rows (the specifier column)
 * and refuses to store them, reason `absolute-in-write`. The tsconfig subject is served.
 *
 * @returns The seed
 */
function absoluteInWriteResolveSeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = queriedTreeAt(scope, (root) => ({ ...tsResolveTree('dist'), 'a.ts': `import { b } from './b';\nimport { g } from './gone ${toForwardSlash(root)}';\nexport const a = b + g;\n` }), TS_RESOLVE_STATEMENT).query;
      await query();
      return query;
    },
    delta: {
      ...SERVED_RUN,
      ...RESOLVE_ONLY_RECOMPUTED,
      'reduce.tsResolve.recomputed.rootDependent': 1,
      'reduce.tsResolve.rootDependent.absoluteInWrite': 1,
    },
  };
}

/**
 * The served seed over a config whose `paths` names a file under the real root by its absolute
 * spelling: the write scan finds the root's place in the config's document and refuses to store it,
 * reason `absolute-in-write`. The resolve subject over it is root-dependent too, as `output`: a
 * document that depends on the root makes every resolve subject over it so.
 *
 * @returns The seed
 */
function absoluteInWriteTsconfigSeed(): Seed {
  return {
    prepare: async (scope) => {
      const query = queriedTreeAt(scope, (root) => ({
        ...tsResolveTree('dist'),
        'tsconfig.json': `{"compilerOptions": {"outDir": "dist", "baseUrl": ".", "paths": {"@b": ["${toForwardSlash(root)}/b.ts"]}}, "files": ["a.ts"]}\n`,
      }), TS_RESOLVE_STATEMENT).query;
      await query();
      return query;
    },
    delta: {
      ...SERVED_RUN,
      ...TREE_WALK,
      'statement.explained': explained({ handles: 1, gatedCalls: 1 }),
      'fs.lstat': 3 * GIT_MARKER_LSTATS,
      'resolve.tsconfig.configs': 1,
      'resolve.tsconfig.waves': 1,
      'resolve.tsconfig.entriesListed': 4,
      'rowSet.storeServed': 4,
      'rowSet.rows.decoded': 18,
      'reduce.tsconfig.subjectsRecomputed': 1,
      'reduce.tsconfig.recomputed.rootDependent': 1,
      'reduce.tsconfig.rootDependent.absoluteInWrite': 1,
      // The resolve subject over a document that depends on the root depends on it too, as output.
      'reduce.tsResolve.subjectsRecomputed': 1,
      'reduce.tsResolve.recomputed.rootDependent': 1,
      'reduce.tsResolve.rootDependent.output': 1,
    },
  };
}

const TSCONFIG_QUERY_SEED = tsconfigQuerySeed();

/** The tsconfig step's counters over a config computed each run. */
const TSCONFIG_COMPUTED_SEEDS = {
  'resolve.tsconfig.configs': TSCONFIG_QUERY_SEED,
  'resolve.tsconfig.waves': TSCONFIG_QUERY_SEED,
  'resolve.tsconfig.entriesListed': TSCONFIG_QUERY_SEED,
  'resolve.tsconfig.reachesOutsideGit': TSCONFIG_QUERY_SEED,
} as const satisfies Partial<Record<ResolveCounter, Seed>>;

/** The tsconfig step's counter over a declared config, served whole. */
const TSCONFIG_SERVED_SEEDS = { 'resolve.tsconfig.declared': declaredTsconfigSeed() } as const satisfies Partial<Record<ResolveCounter, Seed>>;

/** The resolve step's counters: run beside the reduce counters the same one seed moves. */
const TS_RESOLVE_SEEDS = {
  'resolve.ts.configs': TS_RESOLVE_SEED,
  'resolve.ts.files': TS_RESOLVE_SEED,
  'resolve.ts.references': TS_RESOLVE_SEED,
  'resolve.ts.hosts': TS_RESOLVE_SEED,
  'resolve.ts.outputMapBuilds': TS_RESOLVE_SEED,
  'resolve.ts.outputMapEntries': TS_RESOLVE_SEED,
  'resolve.ts.modeStandIns': TS_RESOLVE_SEED,
} as const satisfies Partial<Record<ResolveCounter, Seed>>;

/** Every resolve counter's seed: the compiler rejects a counter neither step seeds. */
export const RESOLVE_SEEDS: Readonly<Record<ResolveCounter, Seed>> = { ...TSCONFIG_COMPUTED_SEEDS, ...TSCONFIG_SERVED_SEEDS, ...TS_RESOLVE_SEEDS };

const SERVED_REDUCE_SEED = servedReduceSeed();
const RESTAMP_FAILED_REDUCE_SEED = servedReduceSeed(true);
const CHANGED_TSCONFIG_SEED = changedTsconfigSeed();
const CHANGED_RESOLVE_SEED = changedResolveSeed();
const STORE_OFF_REDUCE_SEED = storeOffReduceSeed();
const ABSENT_REDUCE_SEED = absentReduceSeed();
const OUTSIDE_QUESTION_TSCONFIG_SEED = outsideQuestionTsconfigSeed();
const ABSOLUTE_IN_WRITE_TSCONFIG_SEED = absoluteInWriteTsconfigSeed();
const ABSOLUTE_IN_WRITE_RESOLVE_SEED = absoluteInWriteResolveSeed();

/** The reduce counters the primed root-independent tree moves: served whole, or recomputed after an edit. */
const REDUCE_STORED_SEEDS = {
  'reduce.tsconfig.subjectsServed': SERVED_REDUCE_SEED,
  'reduce.tsconfig.callsValidated': SERVED_REDUCE_SEED,
  'reduce.tsResolve.subjectsServed': SERVED_REDUCE_SEED,
  'reduce.tsResolve.callsValidated': SERVED_REDUCE_SEED,
  'reduce.restampFailed': RESTAMP_FAILED_REDUCE_SEED,
  'reduce.tsconfig.recomputed.changed': CHANGED_TSCONFIG_SEED,
  'reduce.tsResolve.recomputed.changed': CHANGED_RESOLVE_SEED,
} as const satisfies Partial<Record<ReduceCounter, Seed>>;

/** The reduce counters a run moves for a subject it computes: its output or a question it asked leaves the root, no run demanded it before, or there is no store. */
const REDUCE_COMPUTED_SEEDS = {
  'reduce.tsconfig.subjectsRecomputed': TS_RESOLVE_SEED,
  'reduce.tsconfig.recomputed.rootDependent': TS_RESOLVE_SEED,
  'reduce.tsconfig.rootDependent.output': TS_RESOLVE_SEED,
  'reduce.tsResolve.subjectsRecomputed': TS_RESOLVE_SEED,
  'reduce.tsResolve.recomputed.rootDependent': TS_RESOLVE_SEED,
  'reduce.tsResolve.rootDependent.output': TS_RESOLVE_SEED,
  'reduce.tsconfig.rootDependent.outsideQuestion': OUTSIDE_QUESTION_TSCONFIG_SEED,
  'reduce.tsconfig.recomputed.absent': ABSENT_REDUCE_SEED,
  'reduce.tsResolve.recomputed.absent': ABSENT_REDUCE_SEED,
  'reduce.tsconfig.recomputed.storeOff': STORE_OFF_REDUCE_SEED,
  'reduce.tsResolve.recomputed.storeOff': STORE_OFF_REDUCE_SEED,
} as const satisfies Partial<Record<ReduceCounter, Seed>>;

/** The reduce counters a run moves for a subject whose rows would hold the root's own spelling. */
const REDUCE_ROOT_SEEDS = {
  'reduce.tsconfig.rootDependent.absoluteInWrite': ABSOLUTE_IN_WRITE_TSCONFIG_SEED,
  'reduce.tsResolve.rootDependent.absoluteInWrite': ABSOLUTE_IN_WRITE_RESOLVE_SEED,
} as const satisfies Partial<Record<ReduceCounter, Seed>>;

/** Every reduce counter's seed: the compiler rejects a counter no family seeds. */
export const REDUCE_SEEDS: Readonly<Record<ReduceCounter, Seed>> = { ...REDUCE_STORED_SEEDS, ...REDUCE_COMPUTED_SEEDS, ...REDUCE_ROOT_SEEDS };

/**
 * The seeds that load TypeScript, as the integration files run them. A cold `vat` run is most of a
 * seed's cost, so seeds that share one run together: those over {@link DIST_PRIMED}, and the counters
 * of {@link TS_RESOLVE_SEED}. `work-counters-typescript-root` also holds that these groups together seed
 * exactly {@link REDUCE_SEEDS} and {@link RESOLVE_SEEDS}, so a family in no file cannot go unrun.
 */
export const TYPESCRIPT_FILE_SEEDS = {
  stored: { ...REDUCE_STORED_SEEDS, ...TSCONFIG_SERVED_SEEDS },
  computed: { ...REDUCE_COMPUTED_SEEDS, ...TS_RESOLVE_SEEDS },
  root: { ...REDUCE_ROOT_SEEDS, ...TSCONFIG_COMPUTED_SEEDS },
} as const satisfies Record<string, Partial<Record<ReduceCounter | ResolveCounter, Seed>>>;

/**
 * A run's stored-document question about a file outside its root, asked twice:
 * answered nothing once per file per run, opening nothing (its store would
 * refuse), and reading, keying or listing nothing to say so.
 */
function skillTextOutsideRootSeed(): Seed {
  return {
    prepare: (scope) => {
      const root = safePath.join(scope.dir(), 'home');
      const outside = safePath.join(scope.dir(), 'elsewhere', 'SKILL.md');
      return () => withRunPopulation({
        root,
        outputs: [],
        membersOf: NO_GIT_MEMBERS,
        gitTracker: new GitTracker(root),
        cacheOf: () => Promise.reject(new Error('the run never opens its store for this')),
        questionCacheOf: () => Promise.reject(new Error('the question never opens its store for this')),
        holdsStore: true,
        collectionsFor: () => Promise.resolve(undefined),
        onHomeSettled: IGNORE_HOME_SETTLEMENT,
      }, async (population) => {
        await population.source.storedDocument(testDecision(outside, 'markdown'));
        await population.source.storedDocument(testDecision(outside, 'markdown'));
        return undefined;
      });
    },
    // Whether the file is inside the root walks its chain, and the root's, from the filesystem
    // root, since neither is beneath the other: the file and its absent directory (each the temp
    // directory, the seed directory and `elsewhere`), the seed directory, and the absent root's
    // parent (each the temp directory and the seed directory). Set by the temp directory's depth.
    delta: { 'skillText.outsideRoot': 1, 'fs.lstat': 2 * (TMP_DEPTH + 2) + 2 * (TMP_DEPTH + 1) },
  };
}

/**
 * A run's stored-document questions meeting a store that will not open (here,
 * another process's lock): two questions, one failed opening counted, and
 * nothing read, keyed or listed to answer either.
 */
function skillTextStoreUnopenedSeed(): Seed {
  return {
    prepare: (scope) => {
      const root = scope.dir();
      return () => withRunPopulation({
        root,
        outputs: [],
        membersOf: NO_GIT_MEMBERS,
        gitTracker: new GitTracker(root),
        cacheOf: () => Promise.resolve(undefined),
        questionCacheOf: () => Promise.reject(new StoreQuestionUnavailableError(new Error('database is locked'))),
        holdsStore: true,
        collectionsFor: () => Promise.resolve(undefined),
        onHomeSettled: IGNORE_HOME_SETTLEMENT,
      }, async (population) => {
        await population.source.storedDocument(testDecision(safePath.join(root, 'SKILL.md'), 'markdown'));
        await population.source.storedDocument(testDecision(safePath.join(root, 'guide.md'), 'markdown'));
        return undefined;
      });
    },
    // Whether each file is inside the root walks it below the root: one component each.
    delta: { 'skillText.storeUnopened': 1, 'fs.lstat': 2 },
  };
}

/**
 * The skills lane reading a SKILL.md no store serves, twice in one run: the
 * file is read, keyed and parsed once through the run's one content reader (the
 * second read is served from the run, not the parse cache), and counted as
 * scanned from its text once per run: a store miss when the run has a store
 * that does not serve it, `noStore` when the run has none.
 *
 * @param holdsStore - Whether the run has a store to ask
 * @returns The seed
 */
function skillTextScanSeed(holdsStore: boolean): Seed {
  const content = `---\nname: seed\n---\n${uniqueDocument('skill text')}`;
  return {
    prepare: (scope) => {
      const skillPath = safePath.join(scope.dir(), 'SKILL.md');
      writeFileSync(skillPath, content);
      const run: SkillTextRun = {
        source: { storedDocument: () => Promise.resolve(undefined), holdsStore },
        // A run's dispatcher, carrying the run's one content reader as a production run's does.
        dispatcher: dispatcherOf(scope, { content: new RunContentCache(NO_GIT_MEMBERS) }),
        crawlOnce: (_key, crawl) => crawl(),
      };
      return async () => {
        await readSkillDocument(skillPath, run, 'source');
        await readSkillDocument(skillPath, run, 'source');
        return undefined;
      };
    },
    delta: {
      [holdsStore ? 'skillText.storeMiss' : 'skillText.noStore']: 1,
      // Where the file really lies, asked once for both reads: whether it is on the credentials list.
      'fs.lstat': 1,
      'parse.dispatched': 1,
      'parse.cache.written': 1,
      'content.read': 1,
      'content.hashed': 1,
      'content.hashedBytes': Buffer.byteLength(content, 'utf8'),
    },
  };
}

/**
 * Every seeded counter's movement between two reads (the io family is not seeded).
 *
 * @param before - The earlier read
 * @param after - The later read
 * @returns Every seeded counter, zeros included
 */
function deltaOf(
  before: Readonly<Record<WorkCounter, number>>,
  after: Readonly<Record<WorkCounter, number>>,
): Record<SeededCounter, number> {
  return Object.fromEntries(SEEDED_COUNTER_NAMES.map((name) => [name, after[name] - before[name]])) as Record<
    SeededCounter,
    number
  >;
}
/**
 * A counter's second counting site: `PARSE_SEEDS` files one seed per counter,
 * so a counter counted in two places gets its other place here.
 */
export const PARSE_SITE_SEEDS: ReadonlyArray<readonly [label: string, counter: ParseCounter, seed: Seed]> = [
  [
    'parse.refused.keyDetermined on a cache hit',
    'parse.refused.keyDetermined',
    {
      // A run under no output cap files the entry; a run under a one-row cap
      // then hits it and refuses it, with no dispatch.
      prepare: async (scope: SeedScope) => {
        const cacheDir = scope.dir();
        const filer = new ParseDispatcher(new ParseCache({ cacheDir, enabled: true }), {});
        scope.defer(() => filer.shutdown());
        await parseOnce(THREE_LINKS, filer);
        const capped = new ParseDispatcher(new ParseCache({ cacheDir, enabled: true }), { limits: { outputRows: 1 } });
        scope.defer(() => capped.shutdown());
        return () => parseOnce(THREE_LINKS, capped);
      },
      delta: { ...keyed(THREE_LINKS), 'parse.cache.hit': 1, 'parse.refused.keyDetermined': 1 },
    },
  ],
  [
    'parse.cache.written at a worker\'s stored reply',
    'parse.cache.written',
    // Cache as transport: the worker files the entry, the parent counts its
    // stored reply and reads the entry back, with no write of its own.
    contentSeed(uniqueDocument('written by a worker'), { transport: 'cache' }, {
      'parse.dispatched': 1,
      'parse.cache.written': 1,
    }),
  ],
];

/** Every counter at zero, overlaid with a seed's named movements. */
function expectedDelta(moves: Partial<Record<SeededCounter, number>>): Record<SeededCounter, number> {
  return { ...deltaOf(readWorkCounters(), readWorkCounters()), ...moves };
}

/**
 * A scope for one suite's seeds, everything it made disposed after each test.
 * Call it inside the suite's `describe`, before its tests.
 *
 * @returns The scope
 */
export function seedScope(): SeedScope {
  const disposers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    // Newest first, one at a time: a store closes before its directory goes.
    await disposers
      .splice(0)
      .reverse()
      .reduce<Promise<void>>((previous, dispose) => previous.then(dispose), Promise.resolve());
  });
  // Made before any seed's private temp directory, which goes with its seed.
  let kept = '';
  beforeAll(() => { kept = createTempDir('vat-work-seed-kept-'); });
  afterAll(() => removeTempDir(kept));
  return {
    dir: () => {
      const dir = createTempDir('vat-work-seed-');
      disposers.push(() => removeTempDir(dir));
      return dir;
    },
    suiteDir: () => mkdtempSync(safePath.join(kept, 'dir-')),
    defer: (dispose) => {
      disposers.push(dispose);
    },
  };
}

/**
 * One family's seeds, as `it.each` rows.
 *
 * @param seeds - The family's table
 * @returns Counter and seed pairs
 */
export function seedCases<K extends SeededCounter>(seeds: Readonly<Record<K, Seed>>): Array<[K, Seed]> {
  return Object.entries(seeds) as Array<[K, Seed]>;
}

/** One seed's measured act: what it returned and how the counters moved. */
interface Measured {
  readonly result: ActResult;
  readonly delta: Partial<Record<SeededCounter, number>>;
  /** The unchanged rows this run's root put in a group with a changed one, so its write inserts them too. */
  readonly refiled: number;
}

/** Each seed's measurement, once: a seed filed under several counters runs its act once. */
const measured = new WeakMap<Seed, Promise<Measured>>();

/** @returns The seed's act, run once between two reads of the counters */
function measure(scope: SeedScope, seed: Seed): Promise<Measured> {
  const held = measured.get(seed);
  if (held !== undefined) return held;
  const running = (async (): Promise<Measured> => {
    const act = await seed.prepare(scope);
    const cacheDir = process.env[VAT_CACHE_DIR_ENV];
    const groups = storedGroups(cacheDir);
    const before = readWorkCounters();
    const result = await act();
    const delta = deltaOf(before, readWorkCounters());
    return { result, delta, refiled: unchangedRowsRefiled(groups, storedGroups(cacheDir)) };
  })();
  measured.set(seed, running);
  return running;
}

/**
 * Run one seed's act between two reads of the counters (once per seed, however many counters it is
 * filed under) and assert the movement of every counter.
 *
 * @param scope - The suite's scope
 * @param counter - The counter the seed is filed under
 * @param seed - The seed
 */
export async function runSeed(scope: SeedScope, counter: SeededCounter, seed: Seed): Promise<void> {
  const { result, delta, refiled } = await measure(scope, seed);

  if (seed.delta === 'moved') {
    expect(delta[counter]).toBeGreaterThan(0);
    return;
  }
  // The seed moves the counter it is filed under; a seed that moved nothing
  // of its own would pin every other counter and prove nothing about this one.
  expect(seed.delta[counter] ?? 0).toBeGreaterThan(0);
  const changedRows = seed.delta['store.rows.written.persistent'] ?? 0;
  expect(delta).toStrictEqual(expectedDelta({ ...seed.delta, 'store.rows.written.persistent': changedRows + refiled }));
  if (seed.reported !== undefined) expect(seed.reported(result)).toBe(delta[counter]);
}
