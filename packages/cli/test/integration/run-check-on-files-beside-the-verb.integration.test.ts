/**
 * `runCheckOnFiles` beside `vat resources check`, and over files whose imports a run resolves. Integration tier: each run
 * is over a real repository.
 */

import { readdirSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { CheckResult } from '../../src/testing.js';
import { CHECKS, NOTES, PROJECT, suiteProject, TOKEN } from '../helpers/check-on-files-project.js';
import { checkRun } from '../helpers/query-lane-asks.js';

/** Each kind of credential file, with a made-up token. */
const CREDENTIALS = Object.fromEntries(['.npmrc', '.yarnrc.yml', '.yarnrc.yaml', '.env.example'].map((path) => [path, `key: ${TOKEN}\n`]));

const { dirs, run } = suiteProject();

it('warns that no config compiles the files, where the reduce of the check reads what imports lead to', async () => {
  const source = { 'a.ts': "import './b.js';\n", 'b.ts': 'export {};\n', 'tsconfig.json': '{ "include": ["*.ts"] }', '.env.ts': `import './${TOKEN}.js';\n` };
  const compiled = { ...source, 'package.json': '{ "scripts": { "build": "tsc -p ." } }' };
  const warning = expect.stringContaining('`ts_import_targets`') as unknown;
  const unread = expect.objectContaining({ severity: 'warning', code: 'TS_CREDENTIAL_FILE_NOT_ROUTED', path: '.env.ts' }) as unknown;
  const reduced = await run('targets-reduced', source);
  expect(reduced).toEqual({ outcome: 'passed', rows: [], findings: [unread], examined: null, printed: ['counting 0', warning] });
  expect(JSON.stringify(reduced)).not.toContain(TOKEN);
  expect(await run('targets', compiled)).toMatchObject({ outcome: 'failed', rows: [{ path: 'a.ts' }], printed: [] });
  // The refusal says more than the warning would.
  const refused = await run('targets', { ...compiled, 'tsconfig.json': '{' });
  expect([refused.outcome, refused.printed.join('').includes('ts_import_targets')]).toEqual(['broken', false]);
});

describe('the same check from `vat resources check`', () => {
  const FILES = { ...NOTES, ...CREDENTIALS, 'vendor/v.txt': 'made-up', 'home.md': '/home/a\n' };
  let helped: CheckResult;
  let ran: Awaited<ReturnType<typeof checkRun>>;
  let left: { readonly cached: readonly string[]; readonly temporary: readonly string[] };

  beforeAll(async () => {
    const root = dirs.plantTree({ ...PROJECT, ...FILES }, 'project');
    const temporary = safePath.join(root, '../temporary');
    mkdirSyncReal(temporary);
    const cache = dirs.freshCache();
    const usual = normalizedTmpdir();
    const useTemporary = (folder: string): void => { for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, folder); };
    useTemporary(temporary);
    helped = await run('everything', FILES);
    left = { cached: readdirSync(cache), temporary: readdirSync(temporary) };
    useTemporary(usual);
    ran = await checkRun(root, CHECKS, [], ['everything']);
    expect(readdirSync(cache), 'a run that keeps what it makes').not.toEqual([]);
  });

  it('is a run that keeps nothing: no cache of VAT\'s, and no temporary folder', () => {
    expect(left).toEqual({ cached: [], temporary: [] });
  });

  it('selects the same rows and finds the same beside them, but for the globs that match nothing', () => {
    const isOwn = ({ code }: { readonly code: string }): boolean => code === 'CUSTOM:everything';
    const isGlob = ({ code }: { readonly code: string }): boolean => code === 'MAP_GLOB_INERT';
    expect(ran.issues.filter(isGlob).map(({ message }) => message)).toEqual([expect.stringContaining('raw_throws')]);
    expect(helped.rows.map(({ path, finding_line: line }) => [path, line ?? undefined])).toEqual(ran.issues.filter(isOwn).map(({ location, line }) => [location, line]));
    expect(helped.findings).toEqual(ran.issues.filter((issue) => !isOwn(issue) && !isGlob(issue)).map(({ severity, code, location, message }) => ({ severity, code, path: location ?? null, message })));
    expect([helped.rows.length, helped.findings.length, helped.examined, helped.outcome]).toEqual([7, 10, ran.costs[0]?.examined, 'failed']);
  });

  it('withholds the same: a search reads credential files, and nothing a module keeps, prints or throws of one is told', () => {
    const paths = Object.keys(CREDENTIALS).toSorted((a, b) => a.localeCompare(b));
    const findingsWith = (words: string): unknown[] => helped.findings.filter(({ message }) => message.includes(words)).map(({ path }) => path);
    expect(helped.rows.map(({ path }) => String(path)).filter((path) => path in CREDENTIALS).toSorted((a, b) => a.localeCompare(b))).toEqual(paths);
    expect([findingsWith('MAP_CREDENTIAL_FILE'), findingsWith('(withheld')]).toEqual([paths, paths]);
    expect(helped.printed.filter((line) => line.includes('(withheld'))).toHaveLength(1);
    // The reduce's own print, over rows of a map that has some of one.
    expect(helped.printed.join()).not.toContain('counting');
    expect(JSON.stringify([helped, ran])).not.toContain(TOKEN);
  });

  it('gives what the modules print, and the warning of a column that nearly has a name VAT reads', () => {
    expect(helped.printed).toEqual(expect.arrayContaining([expect.stringContaining('read 4 one'), expect.stringMatching(/^one/u), expect.stringContaining('"line" (reserved: "finding_line")')]));
  });
});
