/**
 * `runCheckOnFiles`: one check over a few files, from the config of a project that holds none of them. What needs the
 * import graph or `vat resources check` beside it is in `run-check-on-files-beside-the-verb.integration.test.ts`, and
 * what needs no run in `few-files.test.ts` and `check-result.test.ts`. Integration tier: each run is over a real repository.
 */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { describe, expect, it, vi } from 'vitest';

import { CONFIG, NOTES, README, suiteProject, TOKEN } from '../helpers/check-on-files-project.js';

const { path, run } = suiteProject();

describe('a check over a few files', () => {
  it('passes while the search finds the option at its home, and fails once it is renamed', async () => {
    const snapshots = (): number => readWorkCounters()['git.snapshots'] ?? 0;
    const before = snapshots();
    // With these settings of the machine's, git refuses to add a file whose lines end as these do.
    vi.stubEnv('GIT_CONFIG_GLOBAL', path('tools/gitconfig'));
    // Every file counts, one `.gitignore` names too. An `include` and the `unmapped` glob of config meet none of them, and no finding says so.
    expect(await run('option-name-home', { ...NOTES, '.gitignore': '*.log\n', 'a.log': 'one\n' })).toEqual({ outcome: 'passed', rows: [], findings: [], examined: 5, printed: [] });
    // The project the config is in is not listed: its search is no file.
    expect(snapshots() - before).toBe(1);
    const renamed = await run('option-name-home', { ...NOTES, [README]: 'Set my-notes.\n' });
    expect(renamed).toEqual({ outcome: 'failed', rows: [{ path: README, finding_line: null, problem: 'the search no longer finds the option' }], findings: [], examined: 3, printed: [] });
  });

  it('is broken by no file at all, whatever its SQL selects', async () => {
    expect(await run('anything', {})).toMatchObject({ outcome: 'broken', findings: [{ code: 'RESOURCE_CHECK_BROKEN' }] });
  });

  describe('over files that `extractors.data` or `extractors.ts` may be for', () => {
    const MISSPELT = { 'setings/a.json': '{}', 'src/a.tss': 'export {};\n' };

    it('is broken where a reduce reads a declared block that is for none of them: a path misspelt is no answer', async () => {
      expect(await run('imports-reduced', MISSPELT, 'declared.yaml')).toMatchObject({ outcome: 'broken', findings: [{ code: 'CONFIG_INVALID', message: expect.stringContaining('resources.extractors.ts is declared, but it routed no file') }] });
    });

    it('says nothing of a declared block that the check does not read, nor of one config does not declare that has a file', async () => {
      expect(await run('import-paths', { ...MISSPELT, 'src/a.ts': 'export {};\n' }, 'data-declared.yaml')).toMatchObject({ outcome: 'passed', printed: [] });
    });

    it('prints which `include` globs of a block it reads meet none of them, whatever severity config gives that', async () => {
      expect(await run('data-paths', { ...MISSPELT, 'package.json': '{}' }, 'data-declared.yaml')).toMatchObject({ outcome: 'failed', rows: [{ path: 'package.json' }], findings: [], printed: [expect.stringContaining('include glob "settings/*.json" matches no')] });
    });

    it('prints that none of them has rows of `data`, where the check reads those and config declares no such block', async () => {
      expect(await run('data-paths', MISSPELT)).toMatchObject({ outcome: 'passed', printed: [expect.stringContaining('`data`')] });
    });
  });

  it('gives a check over a reduce its rows, what the reduce prints, and the files the map below it read as its count', async () => {
    const { printed, ...result } = await run('counted', { '.a': 'one', 'b.txt': 'two', 'c.md': 'three' });
    expect(result).toEqual({ outcome: 'failed', rows: [{ path: 'b.txt', n: 2 }], findings: [], examined: 2 });
    expect(printed.at(-1)).toBe('counting 2');
  });

  it('is broken by a map that cannot be used two reduces below, says the way to it, and gives what its module printed first', async () => {
    const message = expect.stringMatching(/above_count\.rows\.of: .*broken_count\.rows\.of: The map `raw_broken` cannot be used/) as string;
    expect(await run('above', { 'a.txt': 'one' })).toEqual({ outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message }], examined: null, printed: ['loading'] });
  });

  it('gives a map of data and a map of scripts their files by the kind a run gives them, a credential file and one that does not parse among them', async () => {
    const result = await run('names', {
      'tsconfig.json': '{ // a comment\n  "files": [], }', 'a.yml': 'one: 1\n---\ntwo: 2\n', 'package.json': '{}', 'b.yml': '[', '.yarnrc.yml': `npmAuthToken: ${TOKEN}\n`,
      'a.ts': "import type { A } from './a-type.js';", 'b.mjs': "import './b.js';", 'c.ts': "import './c.js'; const c = ;", 'd.d.ts': "import './d.js';", '.env': TOKEN,
    });
    expect(result.rows).toEqual([['a.ts', './a-type.js'], ['a.yml', 'one'], ['a.yml', 'two'], ['b.mjs', './b.js'], ['tsconfig.json', 'files']].map(([path, name]) => ({ path, name })));
    expect(new Set(result.findings.map(({ path }) => path))).toEqual(new Set(['.yarnrc.yml', 'b.yml', 'c.ts']));
    expect(result.findings.map(({ code }) => code)).toEqual(Array(3).fill('MAP_FILE_NO_ROWS'));
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('is broken by a mistake in config, and by a name config has no check by', async () => {
    for (const [check, config, says] of [['toString', CONFIG, 'toString'], ['everything', 'tools/bad.yaml', 'patterns'], ['everything', 'tools/none.yaml', 'none.yaml']] as const) {
      const result = await run(check, NOTES, config);
      expect(result).toEqual({ outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: expect.stringContaining(says) }], examined: null, printed: [] });
    }
  });

  it('throws for a path no repository on every machine has', async () => {
    await expect(run('no-home-paths', { 'a/../b': 'x' })).rejects.toThrow('"a/../b"');
  });
});
