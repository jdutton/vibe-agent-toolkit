/**
 * The counters of `git_content` and the `tsconfig_*` family over the I0 corpus
 * (`../helpers/tsconfig-rows.ts`; spec 7.6 "Counters"):
 * - **no snapshot beyond the crawl's:** `git.snapshots` equal, per arm (store off, cold, warm),
 *   between the same run with and without a statement naming `git_content` and `tsconfig_*`
 *   relations, on the default git crawl source; 1 on store off, the crawl's;
 * - **one listing between them:** `git.listings` one higher on the warm arm that demands them (its
 *   one `assertListable`, which `git_content` and the tsconfig step share), equal elsewhere;
 * - **the step's own counters:** `resolve.tsconfig.configs` the demanded configs, `entriesListed`
 *   the git content handed to the parse, `reachesOutsideGit` the corpus's two such conditions;
 * - **the stored reduce, per arm:** every demanded config is one subject, and each arm settles every
 *   subject one way: store off recomputes all of them (`storeOff`); cold recomputes all of them
 *   (`absent`, or `rootDependent`); warm serves exactly the subjects cold stored and recomputes only
 *   the root-dependent ones. The resolve step is not demanded, so its counters are 0 throughout.
 */

import { WORK_COUNTER_NAMES, type WorkCounter } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { answeredRows, storeOffColdWarm, type StoreOffColdWarm } from '../helpers/data-rows.js';
import { writeTsconfigCorpus } from '../helpers/tsconfig-rows.js';

import { createSuiteContext } from './test-common.js';

const context = createSuiteContext('vat-tsconfig-counters-', import.meta.url);
let corpus = '';

beforeAll(() => {
  context.setup();
  corpus = context.createTempDir();
  writeTsconfigCorpus(corpus, (args) => runGitOrThrow(['-c', 'user.name=VAT Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: corpus }));
});
afterAll(() => context.cleanup());

/** The three arms of one question over the corpus. */
const askThreeArms = (sql: string): Promise<StoreOffColdWarm> => storeOffColdWarm(context, corpus, sql);

/** The same run's question without the family, and with `git_content` and three `tsconfig_*` relations. */
const WITHOUT_SQL = 'SELECT COUNT(*) AS n FROM resource_realizations';
const WITH_SQL = [
  'SELECT (SELECT COUNT(*) FROM resource_realizations) AS n,',
  '(SELECT COUNT(*) FROM git_content) AS content,',
  '(SELECT COUNT(*) FROM tsconfig_files) AS files,',
  '(SELECT COUNT(*) FROM tsconfig_configs) AS configs,',
  '(SELECT COUNT(*) FROM tsconfig_conditions WHERE code = \'TSCONFIG_REACHES_OUTSIDE_GIT\') AS reaches',
].join(' ');

const ARMS = ['storeOff', 'cold', 'warm'] as const;

/**
 * Red, seeded once and reverted: `gitContentListing` taking `freshGitTreeSnapshot` in place of the
 * memoized snapshot: "storeOff: no snapshot beyond the crawl's" failed, 2 against 1, 1 failure.
 */
describe('git_content and the tsconfig_* family spend no snapshot of their own (system test)', () => {
  it('git.snapshots equal with and without them per arm, git.listings one higher on the warm arm, and the step\'s counters', async () => {
    const withThem = await askThreeArms(WITH_SQL);
    const without = await askThreeArms(WITHOUT_SQL);
    expect((withThem.warm.document['data'] as Record<string, unknown>)['population'], 'premise: the warm run is served from the store').toBe('store');

    for (const arm of ARMS) {
      const [answer] = answeredRows(withThem[arm]);
      expect(withThem[arm].counters['git.snapshots'], `${arm}: no snapshot beyond the crawl's`).toBe(without[arm].counters['git.snapshots']);
      expect({
        configs: withThem[arm].counters['resolve.tsconfig.configs'],
        entriesListed: withThem[arm].counters['resolve.tsconfig.entriesListed'],
        reachesOutsideGit: withThem[arm].counters['resolve.tsconfig.reachesOutsideGit'],
      }, `${arm}: the step's counters`).toEqual({ configs: answer?.['configs'], entriesListed: answer?.['content'], reachesOutsideGit: answer?.['reaches'] });
      expect(answer?.['reaches'], `${arm}: premise: the corpus reaches outside git`).toBe(2);
    }
    expect(withThem.storeOff.counters['git.snapshots'], 'one per repository on a store-off run: the crawl\'s').toBe(1);
    // The warm demand's one listability check, shared by git_content and the tsconfig step.
    const listings = (runs: typeof withThem): number[] => ARMS.map((arm) => runs[arm].counters['git.listings']);
    expect({ with: listings(withThem), without: listings(without) }).toEqual({ with: [0, 0, 1], without: [0, 0, 0] });
  });
});

/** The tsconfig step's reduce counters, and the resolve step's, which a run naming no `ts_*` relation never moves. */
const RESOLVE_REDUCE_COUNTERS = WORK_COUNTER_NAMES.filter((name) => name.startsWith('reduce.tsResolve.') || name === 'resolve.ts.configsRecomputed');

/** One arm's tsconfig subjects, by how they were settled. */
function settlement(counters: Readonly<Record<WorkCounter, number>>): Record<string, number> {
  const count = (name: string): number => counters[`reduce.tsconfig.${name}` as WorkCounter];
  return {
    served: count('subjectsServed'),
    recomputed: count('subjectsRecomputed'),
    absent: count('recomputed.absent'),
    changed: count('recomputed.changed'),
    rootDependent: count('recomputed.rootDependent'),
    storeOff: count('recomputed.storeOff'),
    dependenceReasons: count('rootDependent.output') + count('rootDependent.outsideQuestion') + count('rootDependent.absoluteInWrite'),
  };
}

/**
 * The exact counts of one served subject are pinned by the seeds in `work-counters-reduce-*.integration.test.ts`
 * (which plant their reds); this proof holds the relations between the three arms over the real corpus.
 */
describe('the tsconfig step\'s stored reduce, counted (system test)', () => {
  it('store off recomputes every subject, cold recomputes every one, and warm serves what cold stored', async () => {
    const arms = await askThreeArms(WITH_SQL);
    const [off, cold, warm] = [settlement(arms.storeOff.counters), settlement(arms.cold.counters), settlement(arms.warm.counters)];
    const demanded = off['recomputed'] ?? 0;
    expect(demanded, 'premise: the corpus demands configs').toBeGreaterThan(0);

    // Store off: no reader, so every subject is `storeOff`, and nothing could depend on the root.
    expect(off).toEqual({ served: 0, recomputed: demanded, absent: 0, changed: 0, rootDependent: 0, storeOff: demanded, dependenceReasons: 0 });
    // Cold: a store with nothing in it, so every subject is `absent`, except a subject that depends on the root, which is never stored.
    expect({ served: cold['served'], changed: cold['changed'], storeOff: cold['storeOff'] }).toEqual({ served: 0, changed: 0, storeOff: 0 });
    expect({ recomputed: cold['recomputed'], settled: (cold['absent'] ?? 0) + (cold['rootDependent'] ?? 0) }).toEqual({ recomputed: demanded, settled: demanded });
    // Warm: the subjects cold stored are served, from the same demand; the others depend on the root and are computed again.
    expect(warm['served'], 'every subject cold stored is served').toBe(cold['absent']);
    expect({ absent: warm['absent'], changed: warm['changed'], storeOff: warm['storeOff'] }).toEqual({ absent: 0, changed: 0, storeOff: 0 });
    expect({ recomputed: warm['recomputed'], rootDependent: warm['rootDependent'] }).toEqual({ recomputed: cold['rootDependent'], rootDependent: cold['rootDependent'] });
    expect((warm['served'] ?? 0) + (warm['recomputed'] ?? 0), 'the same demand in every arm').toBe(demanded);
    // Each root-dependent subject is counted under exactly one reason, in every arm.
    for (const arm of [cold, warm]) expect(arm['dependenceReasons']).toBe(arm['rootDependent']);

    // Questions are put to a stored subject only when one is stored: none cold or off, some warm. The parse waves run only for what is computed.
    const calls = (arm: typeof arms.warm): number => arm.counters['reduce.tsconfig.callsValidated'];
    expect({ off: calls(arms.storeOff), cold: calls(arms.cold) }).toEqual({ off: 0, cold: 0 });
    expect(calls(arms.warm), 'warm puts the stored subjects\' questions').toBeGreaterThan(0);
    const waves = (arm: typeof arms.warm): number => arm.counters['resolve.tsconfig.waves'];
    expect({ off: waves(arms.storeOff) > 0, cold: waves(arms.cold) > 0, warm: waves(arms.warm) > 0 }).toEqual({ off: true, cold: true, warm: (warm['recomputed'] ?? 0) > 0 });

    // The resolve step is not demanded: none of its counters moves.
    for (const arm of ARMS) expect(Object.values(Object.fromEntries(RESOLVE_REDUCE_COUNTERS.map((name) => [name, arms[arm].counters[name]]))), `${arm}: resolve counters`).toEqual(RESOLVE_REDUCE_COUNTERS.map(() => 0));
  });
});
