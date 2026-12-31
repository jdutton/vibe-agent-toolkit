/** How `runCheckOnFiles` reads a finished run of one check. */

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { describe, expect, it } from 'vitest';

import { brokenByConfig, checkResultOf } from '../../src/utils/check-result.js';
import { CommandRefusalError } from '../../src/utils/command-refusal.js';

type Finished = Parameters<typeof checkResultOf>[0];

const NAME = 'no-home-paths';
const issue = (code: string, severity: ValidationIssue['severity'] = 'error', over: object = {}): ValidationIssue => ({ code, severity, message: `about ${code}`, ...over }) as ValidationIssue;
const BROKEN = 'RESOURCE_CHECK_BROKEN';
const OWN = `CUSTOM:${NAME}`;
const COST = { name: NAME, durationMs: 1, rows: 0, examined: 2 };
const resultOf = (issues: readonly ValidationIssue[], cost: object = COST): ReturnType<typeof checkResultOf> =>
  checkResultOf({ issues, costs: [cost] } as unknown as Finished, NAME, { rows: [], printed: ['a line'] });

describe('the outcome of a check over a few files', () => {
  it.each<readonly [string, readonly ValidationIssue[], string]>([
    ['nothing is found', [], 'passed'],
    ['only warnings are', [issue(OWN, 'warning'), issue('DATA_CREDENTIAL_FILE_NOT_ROUTED', 'warning')], 'passed'],
    ['a glob that matches nothing is an error in config', [issue('MAP_GLOB_INERT')], 'passed'],
    ['a glob of `data` that matches nothing is one', [issue('DATA_INCLUDE_GLOB_INERT')], 'passed'],
    ['a row of its own is an error', [issue(OWN)], 'failed'],
    ['an error stands beside a warning', [issue('DATA_CREDENTIAL_FILE_NOT_ROUTED', 'warning'), issue('MAP_FILE_NO_ROWS')], 'failed'],
    ['no file reaches a map it names', [issue(BROKEN, 'error', { reason: { refusal: 'CONFIG_INVALID' } })], 'broken'],
    ['a file has no rows', [issue('MAP_FILE_NO_ROWS')], 'failed'],
    ['it examined nothing it may not', [issue('RESOURCE_CHECK_EXAMINED_NOTHING')], 'broken'],
    ['its statement could not run', [issue(BROKEN), issue('MAP_FILE_NO_ROWS')], 'broken'],
  ])('when %s', (_when, issues, outcome) => {
    expect(resultOf(issues).outcome).toBe(outcome);
  });

  it('is broken by what is said of the whole run, though the check itself ended well', () => {
    expect(resultOf([issue(BROKEN)], { ...COST, examined: 0 })).toMatchObject({ outcome: 'broken', examined: 0 });
  });

  it('is passed over no file when nothing says that is wrong, as when its maps may be empty', () => {
    expect(resultOf([], { ...COST, examined: 0 })).toMatchObject({ outcome: 'passed', findings: [], examined: 0 });
  });
});

describe('what is told of a check over a few files', () => {
  it('is each finding but its own rows and what a glob matches or is taken of, by the code a map was refused with', () => {
    const { findings } = resultOf([
      issue(OWN), issue('MAP_GLOB_INERT', 'warning', { field: 'resources.unmapped' }), issue('MAP_GLOB_INERT', 'info'),
      issue('MAP_GLOB_KIND_MISMATCH', 'warning', { field: 'resources.maps.repo_text.include' }),
      issue('MAP_GLOB_INERT', 'warning', { field: 'resources.maps.repo_text.include' }), issue('MAP_FILE_NO_ROWS', 'error', { location: 'a.txt' }),
      issue(BROKEN, 'error', { reason: { refusal: 'CONFIG_INVALID' } }),
    ]);
    expect(findings.map(({ severity, code, path }) => [severity, code, path])).toEqual([
      ['error', 'MAP_FILE_NO_ROWS', 'a.txt'], ['error', 'CONFIG_INVALID', null],
    ]);
  });

  it('is what the modules print, a glob of `data` that matches nothing, and a column that nearly has a name VAT reads', () => {
    expect(resultOf([]).printed).toEqual(['a line']);
    expect(resultOf([issue('DATA_INCLUDE_GLOB_INERT'), issue('MAP_GLOB_INERT')])).toMatchObject({ findings: [], printed: ['a line', 'about DATA_INCLUDE_GLOB_INERT'] });
    expect(resultOf([], { ...COST, nearMisses: ['line'] }).printed).toEqual(['a line', expect.stringContaining('"line" (reserved: "finding_line")')]);
  });
});

describe('a run that an error ended', () => {
  it('is a broken check when config is at fault, and throws any other', () => {
    expect(brokenByConfig(new CommandRefusalError('CONFIG_INVALID', 'no such check'), ['loading'])).toEqual({
      outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: 'no such check' }], examined: null, printed: ['loading'],
    });
    const other = new Error('git is gone');
    expect(() => brokenByConfig(other, [])).toThrow(other);
  });
});
