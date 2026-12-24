/**
 * The five corpus enumerations VAT actually performs.
 *
 * Each lane names the **real, exported builder** its production path calls —
 * never a copy of it. A lane also restates the crawl it performs declaratively,
 * so the pre-deduplication ordered list is observable; that restatement is a
 * copy and therefore a drift risk, which is why every snapshot reconciles the
 * two and reports disagreement as {@link EnumerationSnapshot.restatementDrift}
 * rather than trusting either.
 *
 * The divergences between these lanes are the point, not an accident to be
 * smoothed over here. `resources` is the only lane with the full markdown+HTML
 * include set that also applies the project's `include`/`exclude`; `audit` is
 * memoized per root; `inventory` is the only one that asks git for untracked
 * files.
 *
 * What is NO LONGER a divergence, and must not become one again: **whether a
 * lane sees the project's config.** All five do. A collection's declared
 * `mimeType` decides which parser runs, so a config-less lane reaches a
 * different verdict about whether a file is prose than the projection that
 * enumerated it — inside one command. `test/collection-mime-lane-agreement.test.ts`
 * holds every lane to the projection's verdict.
 */

import { crawlSkillLinkRegistry } from '@vibe-agent-toolkit/claude-marketplace';
import { dataClaimsFor, DEFAULT_RESOURCE_EXCLUDE, DEFAULT_RESOURCE_INCLUDE, type ResourceRegistry } from '@vibe-agent-toolkit/resources';
import type { CrawlOptions, UnreadablePolicy } from '@vibe-agent-toolkit/utils/crawl';

import { withAuditRun } from '../commands/audit.js';
import { skillsValidateRegistries } from '../commands/skills/validate.js';
import { loadConfig } from '../utils/config-loader.js';
import { createLogger } from '../utils/logger.js';
import { loadResourcesWithConfig, NO_HOME_SETTLED_LISTENER, withRunContext } from '../utils/resource-loader.js';
import { runSkillRegistries } from '../utils/skill-registries.js';

import type { LaneId } from './types.js';

/** Markdown-only, the include set three of the five lanes hardcode. */
const MARKDOWN_ONLY: readonly string[] = ['**/*.md'];

/** Markdown + HTML, the set the two config-agnostic wide lanes use. */
const MARKDOWN_AND_HTML: readonly string[] = ['**/*.md', '**/*.html', '**/*.htm'];

/** The claim restatement of a lane that never admits a claimed file: the skill registries and inventory do not. */
const ADMITS_NO_CLAIM = (): undefined => undefined;

/** One enumerating lane: how it crawls, and who really does it. */
export interface LaneDefinition {
  id: LaneId;
  /** One line naming the command(s) this lane serves. */
  description: string;
  /**
   * Restatement of the crawl this lane performs. Used to observe the ordered,
   * pre-deduplication path list, which the registry does not retain. Reconciled
   * against {@link build} on every snapshot.
   *
   * Without the `unreadable` policy: what a refused listing means to an ORACLE
   * is the oracle's decision, not the lane's — the production lane may degrade
   * where a measurement must refuse — so each capture supplies its own.
   */
  crawlOptions: (projectRoot: string) => Omit<CrawlOptions, 'unreadable'>;
  /**
   * Restatement of the files this lane admits by a collection's `validation.dataSchema` claim
   * beside {@link crawlOptions}' globs: whether a corpus-relative path is claimed, or `undefined`
   * when the lane admits no claim over this corpus ({@link ADMITS_NO_CLAIM} for a lane that never
   * admits one). Required, so a lane that starts admitting claims cannot leave its restatement out.
   */
  claimedBy: (projectRoot: string) => ((rootRelativePath: string) => boolean) | undefined;
  /**
   * The production builder. Called as-is; never reimplemented. Each call is one
   * run of its own (`withRunContext` rooted at the project), as the verb it
   * mirrors opens one: the registry it returns is data once the run closes.
   */
  build: (projectRoot: string) => Promise<ResourceRegistry>;
}

/**
 * The `unreadable` policy every oracle capture states: refuse. A measurement
 * over a population the walk could not fully enumerate is a measurement that
 * did not run, and the harness records the throw as the capture's failure
 * rather than as a shorter list that happens to look complete.
 *
 * @param corpusRoot - The corpus the refused directory is expressed against
 * @returns The refuse policy, with a remedy that names the oracle's knob
 */
export function oracleRefuses(corpusRoot: string): UnreadablePolicy {
  return {
    refuse: {
      root: corpusRoot,
      remedy: 'Fix the permissions on that directory, or exclude it from the corpus: an oracle cannot measure a population it could not enumerate.',
      side: 'source',
    },
  };
}

/**
 * All five lanes, in a stable order.
 *
 * @returns The lane definitions, frozen
 */
export const LANES: readonly LaneDefinition[] = Object.freeze([
  {
    id: 'resources',
    description: '`vat resources scan` / `validate` — config-aware, md+html+htm',
    crawlOptions: (projectRoot) => {
      const config = loadConfig(projectRoot, 'source');
      return {
        baseDir: projectRoot,
        // Every oracle lane only reads the corpus.
        outputs: [],
        include: config?.resources?.include ?? [...DEFAULT_RESOURCE_INCLUDE],
        // ResourceRegistry.crawl's own default when config supplies none.
        // The registry's own default, imported: a hand copy here once kept the pre-worktree list.
        exclude: config?.resources?.exclude ?? [...DEFAULT_RESOURCE_EXCLUDE],
        absolute: true,
        filesOnly: true,
      };
    },
    // The verbs crawl the whole project with `dataClaims: 'project'`: the project's own claims.
    claimedBy: (projectRoot) => {
      const claims = dataClaimsFor(loadConfig(projectRoot, 'source')?.resources);
      if (claims.declared.length === 0) return undefined;
      return (path) => claims.claimsOf(path).length > 0;
    },
    build: async (projectRoot) => {
      const loaded = await withRunContext({ verb: 'resources scan', projectionStore: 'on-demand', root: projectRoot, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, (run) => loadResourcesWithConfig(undefined, run, 'admit', createLogger()));
      return loaded.registry;
    },
  },
  {
    id: 'audit',
    description: '`vat audit` and post-build validation — config-aware per root, memoized per root',
    crawlOptions: (projectRoot) => ({
      baseDir: projectRoot,
      outputs: [],
      include: [...MARKDOWN_AND_HTML],
      exclude: [...DEFAULT_RESOURCE_EXCLUDE],
      absolute: true,
      filesOnly: true,
    }),
    // The run `vat audit` opens, by its own opener (`withAuditRun`): no store, so every file keys
    // from disk and none is read from git. Only the crawl's ruling differs from the verb's, which
    // degrades: an oracle arm is a complete population or nothing, so it refuses.
    claimedBy: ADMITS_NO_CLAIM,
    build: (projectRoot) => withAuditRun(projectRoot, (run) =>
      runSkillRegistries(run).forRoot(projectRoot, { outputs: [], unreadable: 'refuse' }),
    ),
  },
  {
    id: 'skills-build',
    description: '`vat skills build` via the packaging registry — config-aware but markdown-only',
    crawlOptions: (projectRoot) => ({
      baseDir: projectRoot,
      outputs: [],
      include: [...MARKDOWN_ONLY],
      exclude: [...DEFAULT_RESOURCE_EXCLUDE],
      absolute: true,
      filesOnly: true,
    }),
    claimedBy: ADMITS_NO_CLAIM,
    build: (projectRoot) => withRunContext({ verb: 'skills build', projectionStore: 'on-demand', root: projectRoot, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, (run) =>
      runSkillRegistries(run).packagingRegistry(projectRoot, []),
    ),
  },
  {
    id: 'inventory',
    description: '`vat inventory` — markdown-only, the only lane that includes untracked files',
    crawlOptions: (projectRoot) => ({
      baseDir: projectRoot,
      outputs: [],
      include: [...MARKDOWN_ONLY],
      absolute: true,
      filesOnly: true,
      includeUntracked: true,
    }),
    claimedBy: ADMITS_NO_CLAIM,
    build: (projectRoot) => crawlSkillLinkRegistry(projectRoot),
  },
  {
    id: 'skills-validate',
    description: '`vat skills validate` — batch-scoped shared registry, markdown-only, config-aware',
    crawlOptions: (projectRoot) => ({
      baseDir: projectRoot,
      outputs: [],
      include: [...MARKDOWN_ONLY],
      exclude: [...DEFAULT_RESOURCE_EXCLUDE],
      absolute: true,
      filesOnly: true,
    }),
    // The REAL builder, like every other lane. It used to be restated inline
    // here because `commands/skills/validate.ts` built its registry inline too,
    // and this file recorded that as "the one lane with no reusable builder to
    // point at". The restatement then quietly outlived its subject: the command
    // learned to route parsing through the project's declared collection
    // `mimeType`s and this copy did not, so the oracle described a lane nobody
    // runs. Naming the builder is what makes that class of drift impossible.
    claimedBy: ADMITS_NO_CLAIM,
    build: (projectRoot) => withRunContext({ verb: 'skills validate', projectionStore: 'on-demand', root: projectRoot, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, (run) =>
      skillsValidateRegistries(run, projectRoot, loadConfig(projectRoot, 'source'))
        .forRoot(projectRoot, { unreadable: 'refuse', outputs: [] }),
    ),
  },
]);

/**
 * Look a lane up by id.
 *
 * @param id - Lane identifier
 * @returns The lane definition
 * @throws Error when the id is not one of the five
 */
export function laneById(id: LaneId): LaneDefinition {
  const lane = LANES.find((candidate) => candidate.id === id);
  if (lane === undefined) {
    throw new Error(`Unknown lane: ${id}`);
  }
  return lane;
}
