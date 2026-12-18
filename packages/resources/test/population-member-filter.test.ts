/**
 * The ONE membership filter both population narrowings ask: a path is `included` by the crawl's own
 * globs, else `claimed` when a collection's `dataSchema` claims it inside the crawl's claimed subtree
 * and outside its excludes, else not a member. Every claim question is asked of the path relative to
 * the project root, whatever directory the crawl enumerates. A crawl that claims nothing compiles
 * nothing extra.
 */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { dataClaimSpecFor } from '../src/projection/data-claims.js';
import {
  NO_POPULATION_CLAIMS,
  populationMemberFilter,
  type PopulationClaims,
  type PopulationMembers,
} from '../src/projection/population-members.js';
import { DEFAULT_RESOURCE_EXCLUDE, DEFAULT_RESOURCE_INCLUDE } from '../src/resource-defaults.js';
import { ProjectConfigSchema } from '../src/schemas/project-config.js';

const SPEC = dataClaimSpecFor(
  ProjectConfigSchema.parse({ resources: { collections: { cfg: { include: ['config/**/*.json'], validation: { dataSchema: 's.json' } } } } }).resources,
);

/** The default members, claiming under `claims`, with `extraExclude` added to the default excludes. */
function membersWith(claims: PopulationClaims, extraExclude: readonly string[] = []): PopulationMembers {
  return { include: [...DEFAULT_RESOURCE_INCLUDE], exclude: [...DEFAULT_RESOURCE_EXCLUDE, ...extraExclude], ignoredRefusals: 'record', claims };
}

describe('populationMemberFilter', () => {
  it.each([
    ['config/a.json', 'claimed'],
    ['other/a.json', undefined],
    ['docs/x.md', 'included'],
    ['node_modules/config/a.json', undefined],
  ] as const)('within the whole tree, %s is %s', (path, admission) => {
    expect(populationMemberFilter(membersWith({ spec: SPEC, crawlBase: '', subtree: '' }))(path)).toBe(admission);
  });

  it('drops a claimed path the crawl excludes', () => {
    expect(populationMemberFilter(membersWith({ spec: SPEC, crawlBase: '', subtree: '' }, ['config/**']))('config/a.json')).toBeUndefined();
  });

  it('drops a claimed path outside the claimed subtree', () => {
    expect(populationMemberFilter(membersWith({ spec: SPEC, crawlBase: '', subtree: 'docs' }))('config/a.json')).toBeUndefined();
    expect(populationMemberFilter(membersWith({ spec: SPEC, crawlBase: '', subtree: 'config' }))('config/a.json')).toBe('claimed');
  });

  it('asks the claim of the root-relative path when the crawl enumerates a directory below the root', () => {
    const admits = populationMemberFilter(membersWith({ spec: SPEC, crawlBase: 'config', subtree: '' }));
    expect(admits('a.json')).toBe('claimed');
    expect(populationMemberFilter(membersWith({ spec: SPEC, crawlBase: 'other', subtree: '' }))('a.json')).toBeUndefined();
  });

  it('claims nothing and compiles nothing extra under NO_POPULATION_CLAIMS', () => {
    __resetWorkCountersForTest();
    const admits = populationMemberFilter(membersWith(NO_POPULATION_CLAIMS));
    expect(admits('config/a.json')).toBeUndefined();
    expect(readWorkCounters()['collection.matchers.compiled']).toBe(0);
  });

  it('compiles the decider once per filter build, never per path', () => {
    __resetWorkCountersForTest();
    const admits = populationMemberFilter(membersWith({ spec: SPEC, crawlBase: '', subtree: '' }));
    for (const path of ['config/a.json', 'config/b.json', 'other/a.json', 'docs/x.md']) admits(path);
    expect(readWorkCounters()['collection.matchers.compiled']).toBe(1);
  });
});
