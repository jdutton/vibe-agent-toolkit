/**
 * The repository arm of the compiler differential of the resolved import graph, both ways: over
 * this repository's git content, every reference of every demanded config's program, by kind and
 * count, and every program file, as the vendored compiler resolves them and as the built `vat
 * resources query` answers `ts_import_targets` and `ts_program_files`. The fixture corpus, the
 * kinds floor and the positive controls are `integration/ts-resolve-compiler-differential.integration.test.ts`.
 *
 * System tier, because its cost is the whole repository's: the query populates a fresh store of
 * this file's own (`vitest.setup.js` gives every test file its own `VAT_CACHE_DIR`, so it shares
 * none with `check-ports-repository.system.test.ts` and every run is cold), and the oracle builds
 * every demanded config's program. Its own file, so the oracle's programs
 * never share a fork with that file's lint. The oracle reads the outputs on disk as the build
 * (`inMemoryBuild: false`): every member a demanded program reaches is built before this suite by
 * turbo's `@vibe-agent-toolkit/cli#build` edge on `dev-tools#test:system`.
 *
 * A warm pass follows the cold one over the same store, with no edit between: the relation it serves
 * must equal the cold one's and agree with the compiler, and the outcomes dump (`VAT_REDUCE_OUTCOMES`)
 * must read every subject `served` or `rootDependent`. Edit classes are the stored-reduce differential's,
 * over its own fixture; this file asserts nothing about how many subjects depend on the root, and prints them.
 */

import { mkdtempSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, REDUCE_OUTCOMES_ENV } from '@vibe-agent-toolkit/utils/io';
import { removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { subjectsOf } from '../../../cli/test/helpers/stored-reduce-cli.js';
import { REPO_ROOT, repositoryCacheDir } from '../check-port-differential.js';
import { compareWithOracle, loadOracleTypeScript, oracleOf, relationOf, type Comparison, type RelationAnswer } from '../ts-resolve-oracle.js';

/** The dump variable of the stored-reduce outcomes, which the built `vat` reads from its environment. */
const OUTCOMES_ENV = REDUCE_OUTCOMES_ENV;

describe('the resolved import graph agrees with the compiler: this repository', () => {
  const subject: { comparison?: Comparison; warmComparison?: Comparison; cold?: RelationAnswer; warm?: RelationAnswer; memberUndeclaredRows?: number; dumps?: string } = {};
  const comparison = (): Comparison => {
    if (subject.comparison === undefined) throw new Error('the suite did not set up');
    return subject.comparison;
  };
  const warmComparison = (): Comparison => {
    if (subject.warmComparison === undefined) throw new Error('the suite did not run the warm pass');
    return subject.warmComparison;
  };

  beforeAll(async () => {
    const typescript = loadOracleTypeScript();
    const relation = await relationOf(REPO_ROOT, repositoryCacheDir());
    const oracle = oracleOf(typescript, { root: REPO_ROOT, inMemoryBuild: false }, relation.configs);
    subject.comparison = compareWithOracle(oracle, relation, REPO_ROOT);
    subject.cold = relation;
    // The warm pass: the same store, nothing edited, its outcomes dumped by the built `vat`.
    subject.dumps = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-ts-resolve-repository-outcomes-'));
    const before = process.env[OUTCOMES_ENV];
    process.env[OUTCOMES_ENV] = subject.dumps;
    try {
      subject.warm = await relationOf(REPO_ROOT, repositoryCacheDir());
    } finally {
      if (before === undefined) delete process.env[OUTCOMES_ENV];
      else process.env[OUTCOMES_ENV] = before;
    }
    subject.warmComparison = compareWithOracle(oracle, subject.warm, REPO_ROOT);
    subject.memberUndeclaredRows = relation.targets.filter((row) => row.targetKind === 'memberUndeclared').length;
  });

  afterAll(() => {
    if (subject.dumps !== undefined) removeTempDir(subject.dumps);
  });

  it('agrees both ways: references by kind and count, and program files', () => {
    const { onlyOracle, onlyRelation, disagree, programOnlyOracle, programOnlyRelation } = comparison();

    expect({ onlyOracle, onlyRelation, disagree, programOnlyOracle, programOnlyRelation }).toStrictEqual({
      onlyOracle: [], onlyRelation: [], disagree: [], programOnlyOracle: [], programOnlyRelation: [],
    });
    expect(comparison().compared).toBeGreaterThan(0);
  });

  it('compares the kinds this repository is written in (the full floor holds over the corpus)', () => {
    expect(comparison().kinds).toStrictEqual(expect.arrayContaining(['dynamic', 'export', 'import']));
  });

  it('counts each exclusion by name, and every undeclared member resolution lands in the member the row names', () => {
    const { excluded } = comparison();

    expect(excluded.implicit).toBe(0);
    expect(excluded.referenceLib.oracle).toBe(excluded.referenceLib.relation);
    // Every package config names `types`, so each program has automatic type directives.
    expect(excluded.automaticTypeDirectives).toBeGreaterThan(0);
    // bun links every member at the root `node_modules`: each `memberUndeclared` row the oracle
    // resolves is set aside, and only after `compareWithOracle` saw it land in the named member.
    expect(excluded.memberUndeclared).toBeLessThanOrEqual(subject.memberUndeclaredRows ?? 0);
    // `dev-tools` references `resources` and imports its sources: tsc reads their `.d.ts` outputs,
    // which reach `resources`' committed vendored typings, a file the relation never walks to.
    expect(excluded.pastReferenceOutput).toBeGreaterThan(0);
  });

  it('serves, warm, the relation the cold run computed, and it still agrees with the compiler both ways', () => {
    const { onlyOracle, onlyRelation, disagree, programOnlyOracle, programOnlyRelation } = warmComparison();

    expect(subject.warm).toStrictEqual(subject.cold);
    expect({ onlyOracle, onlyRelation, disagree, programOnlyOracle, programOnlyRelation }).toStrictEqual({
      onlyOracle: [], onlyRelation: [], disagree: [], programOnlyOracle: [], programOnlyRelation: [],
    });
  });

  it('reads every subject of the warm run served or rootDependent, and prints the ones that depend on the root', () => {
    const held = subjectsOf(subject.dumps ?? '');
    const dependent = (['tsconfig', 'tsResolve'] as const).flatMap((step) => held[step].filter((each) => each.outcome === 'rootDependent').map((each) => `${step} ${each.subject} (${each.rootDependence ?? 'no reason'})`));

    expect(held.tsconfig.length).toBeGreaterThan(0);
    expect(held.tsResolve.length).toBeGreaterThan(0);
    for (const step of ['tsconfig', 'tsResolve'] as const) {
      expect(held[step].filter((each) => each.outcome === 'served').length, `${step}: some subject is served warm, not only root dependent`).toBeGreaterThan(0);
      expect(held[step].filter((each) => each.outcome !== 'served' && each.outcome !== 'rootDependent').map((each) => `${each.subject}: ${each.outcome}`)).toStrictEqual([]);
    }
    // No count is asserted: which subjects depend on where the root lives is the stored-reduce differential's.
    console.info(`rootDependent subjects of this repository (${String(dependent.length)}):\n${dependent.join('\n')}`);
  });
});
