/**
 * Discovery admits the files a collection's `dataSchema` claims, through the ONE membership filter
 * both population narrowings use, with no second walk: a listing (store off) and a stored whole-tree
 * population (store on) admit the same files, count each claimed admission once, and a crawl that
 * says `dataClaims: 'none'` sees none of them. A project declaring no `dataSchema` pays nothing.
 *
 * The project sits at `<tmp>/src/proj`, under a directory named like the `anchored` collection's
 * glob segment: a claim matches the path inside the project, so nothing claims `a.json` at its root.
 * A plain directory, not a repository: both lanes enumerate with no git members.
 *
 * Measured wall time: 1.1 s for the file, 0.2 s of it in the tests.
 */

import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';

import { readWorkCounters, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { GitTracker } from '@vibe-agent-toolkit/utils/git';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { NO_GIT_MEMBERS } from '../../src/projection/content-cache.js';
import type { PopulationCache } from '../../src/projection/merge.js';
import { IGNORE_HOME_SETTLEMENT, type RunPopulation, withRunPopulation } from '../../src/projection/run-population.js';
import { type CrawlDataClaims, ResourceRegistry } from '../../src/resource-registry.js';
import { type CollectionConfig, type ProjectConfig, ProjectConfigSchema } from '../../src/schemas/project-config.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
import { writeSchemaFiles } from '../test-helpers.js';

const TREE: Readonly<Record<string, string>> = {
  'docs/x.md': '# X\n',
  'config/a.json': '{"a": 1}\n',
  'config/b.yaml': 'b: 1\n',
  'other/c.json': '{"c": 1}\n',
  'a.json': '{"top": 1}\n',
};
const CLAIMING: Readonly<Record<string, CollectionConfig>> = {
  cfg: { include: ['config/**/*.{json,yaml}'], validation: { dataSchema: 'cfg.schema.json' } },
  anchored: { include: ['src/**/*.json'], validation: { dataSchema: 'anchored.schema.json' } },
};
/** The same collections with no `dataSchema`: the pay-for-use twin. */
const TWIN: Readonly<Record<string, CollectionConfig>> = {
  cfg: { include: ['config/**/*.{json,yaml}'] },
  anchored: { include: ['src/**/*.json'] },
};
const WHOLE: CrawlDataClaims = 'project';
const LANES = ['listing', 'stored'] as const;
type Lane = (typeof LANES)[number];
/**
 * Collection matcher compiles one claiming crawl adds per declaring collection: the listing's
 * narrowing (listing lane only), the registry's filter, and the registry's one claim decider, which
 * decides each data file's collection membership.
 */
const COMPILES_PER_COLLECTION: Readonly<Record<Lane, number>> = { listing: 3, stored: 2 };

let root = '';

beforeAll(() => {
  // A real read in both lanes: the on-disk parse cache would serve what an earlier build parsed.
  vi.stubEnv('VAT_CACHE', '0');
  root = toForwardSlash(safePath.join(mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-population-claims-')), 'src/proj'));
  mkdirSyncReal(root, { recursive: true });
  writeSchemaFiles(root, TREE);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(safePath.resolve(root, '..', '..'), { recursive: true, force: true });
});

/** A project config declaring `collections`. */
function configOf(collections: Readonly<Record<string, CollectionConfig>>): ProjectConfig {
  return ProjectConfigSchema.parse({ resources: { collections } });
}

/**
 * One run population homed at the tree: a listing with the store off, a whole-tree population
 * derived under a fresh store with it on.
 */
function inRun<T>(lane: Lane, collections: Readonly<Record<string, CollectionConfig>>, work: (population: RunPopulation) => Promise<T>): Promise<T> {
  const cache: PopulationCache = { store: new FakeFactStore(WIDE_STORE_BUDGETS), treeHash: 'population-claims', treeUnchanged: () => true };
  const cacheOf = (): Promise<PopulationCache | undefined> => Promise.resolve(lane === 'stored' ? cache : undefined);
  return withRunPopulation({
    root,
    outputs: [],
    membersOf: NO_GIT_MEMBERS,
    gitTracker: new GitTracker(root),
    cacheOf,
    questionCacheOf: cacheOf,
    holdsStore: lane === 'stored',
    collectionsFor: () => Promise.resolve(collections),
    onHomeSettled: IGNORE_HOME_SETTLEMENT,
  }, work);
}

/** What one crawl admitted, root-relative and sorted, with the work it counted. */
interface Crawled {
  readonly admitted: readonly string[];
  readonly claimed: number;
  readonly compiled: number;
}

/** Crawl the tree once, in a registry of its own on `population`, counting only this crawl's work. */
async function crawlOnce(population: RunPopulation, collections: Readonly<Record<string, CollectionConfig>>, dataClaims: CrawlDataClaims): Promise<Crawled> {
  const registry = ResourceRegistry.forRun(population, { baseDir: root, gitTracker: population.gitTracker, config: configOf(collections) });
  __resetWorkCountersForTest();
  const { resources } = await registry.crawl({ baseDir: root, outputs: [], unreadable: 'refuse', ignoredRefusals: 'record', populationSource: population.source, dataClaims });
  const counters = readWorkCounters();
  return {
    admitted: resources.map((resource) => toForwardSlash(safePath.relative(root, resource.filePath))).sort((left, right) => left.localeCompare(right)),
    claimed: counters['dataSchema.claimed'],
    compiled: counters['collection.matchers.compiled'],
  };
}

/** One crawl in a run of its own. */
function crawlInLane(lane: Lane, collections: Readonly<Record<string, CollectionConfig>>, dataClaims: CrawlDataClaims): Promise<Crawled> {
  return inRun(lane, collections, (population) => crawlOnce(population, collections, dataClaims));
}

describe.each(LANES)('discovery admits claimed files: %s lane', (lane) => {
  it('admits the claimed files within the whole tree, counting each once, and nothing above the root claims', async () => {
    const crawled = await crawlInLane(lane, CLAIMING, WHOLE);
    expect(crawled.admitted).toEqual(['config/a.json', 'config/b.yaml', 'docs/x.md']);
    expect(crawled.claimed).toBe(2);
  });

  it("admits no claimed file under dataClaims 'none'", async () => {
    const crawled = await crawlInLane(lane, CLAIMING, 'none');
    expect(crawled.admitted).toEqual(['docs/x.md']);
    expect(crawled.claimed).toBe(0);
  });

  it.each([
    ['claiming first', [WHOLE, 'none']],
    ['declining first', ['none', WHOLE]],
  ] as const)('keeps each crawl its own admitted list on one run, %s', async (_order, modes) => {
    const lists = await inRun(lane, CLAIMING, async (population) => {
      const byMode = new Map<string, readonly string[]>();
      for (const mode of modes) byMode.set(mode === 'none' ? 'none' : 'whole', (await crawlOnce(population, CLAIMING, mode)).admitted);
      return byMode;
    });
    expect(lists.get('whole')).toEqual(['config/a.json', 'config/b.yaml', 'docs/x.md']);
    expect(lists.get('none')).toEqual(['docs/x.md']);
  });

  it('pays nothing for a project declaring no dataSchema, and a fixed matcher cost per declaring collection otherwise', async () => {
    const twinClaiming = await crawlInLane(lane, TWIN, WHOLE);
    const twinDeclining = await crawlInLane(lane, TWIN, 'none');
    expect(twinClaiming.admitted).toEqual(twinDeclining.admitted);
    expect(twinClaiming.compiled).toBe(twinDeclining.compiled);
    expect(twinClaiming.claimed).toBe(0);

    const claiming = await crawlInLane(lane, CLAIMING, WHOLE);
    expect(claiming.compiled - twinClaiming.compiled).toBe(COMPILES_PER_COLLECTION[lane] * Object.keys(CLAIMING).length);
  });
});
