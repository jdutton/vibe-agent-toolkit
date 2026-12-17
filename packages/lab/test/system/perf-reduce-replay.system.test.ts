/**
 * The commit-replay arm, run by the built candidate over a two-commit subject of two
 * TypeScript configs where the second commit edits one of them: the first commit
 * computes every subject, the second recomputes exactly the edited config's subjects in
 * both steps and serves the other, and each commit's answer equals the cold one (store on, empty cache directory).
 * The three-commit carry (an unchanged middle commit) is a unit case over a fake runner
 * in `perf-reduce-replay.test.ts`: a third commit here is two more `vat` runs against a
 * 12 s local ceiling.
 *
 * System-tier: real git, the built vat, two `vat` runs per commit and a prime.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { runReduceReplayArm } from '../../src/facets/perf/reduce-replay.js';
import { runGit } from '../../src/harness/git-state.js';
import { commitAll, writeFixtureFile } from '../git-fixtures.js';
import { cleanupVerdictFixtures, tempDir } from '../integration/verdict-fixtures.js';

import { CANDIDATE_VAT, candidateSubject } from './candidate-subject.js';

afterAll(cleanupVerdictFixtures);

/** Two configs, each invoked by a package script (which is what demands them) and each with its own source. */
const FILES: Readonly<Record<string, string>> = {
  'package.json': '{"name":"x","scripts":{"build":"tsc -p a/tsconfig.json && tsc -p b/tsconfig.json"}}\n',
  'a/tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}\n',
  'a/src/x.ts': "import { y } from './y.js';\nexport const x = y;\n",
  'a/src/y.ts': 'export const y = 1;\n',
  'b/tsconfig.json': '{"compilerOptions":{"strict":true},"include":["src"]}\n',
  'b/src/z.ts': 'export const z = 1;\n',
};

describe('perf reduce-replay: a carried store against a cold run', () => {
  it('recomputes exactly the edited config on the second commit, and equals cold on both', async () => {
    const subject = candidateSubject(FILES);
    writeFixtureFile(subject, 'a/tsconfig.json', '{"compilerOptions":{"strict":true,"noEmit":true},"include":["src"]}\n');
    commitAll(subject, 'edit a');

    const report = await runReduceReplayArm(subject, { alias: 'b', instrument: CANDIDATE_VAT }, { armsRoot: tempDir('lab-reduce-replay-'), commits: 2, compareEvery: 1, timeoutMs: undefined });

    const commits = runGit(['rev-list', '--first-parent', '-n', '2', '--reverse', 'HEAD'], subject).stdout.trim().split('\n');
    expect(report.failures).toEqual([]);
    expect(report.perCommit.map((row) => [row.commit, row.exitCode, row.equalsCold])).toEqual(commits.map((commit) => [commit, 0, true]));
    expect(report.perCommit.every((row) => row.storeBytes > 0 && row.coldWallMs !== null)).toBe(true);

    const [first, second] = report.perCommit;
    expect([first?.reduces.tsconfig.recomputed, first?.reduces.tsResolve.recomputed]).toEqual([2, 2]);
    expect(second?.reduces.tsconfig).toMatchObject({ served: 1, recomputed: 1 });
    expect(second?.reduces.tsResolve).toMatchObject({ served: 1, recomputed: 1 });

    expect(report.recomputing.map((each) => each.commit)).toEqual(commits);
    // A config's own edit gives its subject a new key, so it is `absent`; `changed` is a recorded call that moved (an imported file's edit).
    expect(report.recomputing[1]?.subjects.map((each) => [each.step, each.subject, each.outcome])).toEqual([
      ['tsconfig', 'a/tsconfig.json', 'absent'],
      ['tsResolve', 'a/tsconfig.json', 'absent'],
    ]);
  });
});
