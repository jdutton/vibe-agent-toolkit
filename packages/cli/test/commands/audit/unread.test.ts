/** The record of what an audit could not read, and the one step from all it found to the report. */
import { chmodSync } from 'node:fs';

import { describeIssues, materializeIssue, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest, CANNOT_DENY_READS, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { mergeResults } from '../../../src/commands/audit/merge.js';
import { excludedBy } from '../../../src/commands/audit/scan-population.js';
import { UnreadPaths } from '../../../src/commands/audit/unread.js';

const REFUSED = 'SCAN_PATH_UNREADABLE';
const NOT_CHECKED = 'COMPAT_NOT_CHECKED';
const UNREAD_TARGET = 'LINK_TARGET_UNREADABLE';
const LINKS = symlinkCapability();
const scratch = tempDirTracker('audit-unread-');
let root: string;
beforeAll(() => {
  root = safePath.join(scratch.create(), 'project');
  mkdirSyncReal(root);
});
afterAll(() => {
  scratch.cleanupAll();
});

const at = (path: string): string => safePath.resolve(root, path);
const refusal = (location: string): ValidationIssue => materializeIssue(REFUSED, { location, detail: location });
const notChecked = (location: string): ValidationIssue => ({ code: NOT_CHECKED, severity: 'warning', message: 'not checked', location });
const resultOf = (type: ValidationResult['type'], path: string, issues: readonly ValidationIssue[] = []): ValidationResult =>
  ({ path: at(path), type, ...describeIssues(issues, type), issues: [...issues] });
/** A link in the SKILL.md of `skill` to a document that was not read. */
const linkTo = (skill: string, document: string, line = 1): ValidationIssue =>
  ({ code: UNREAD_TARGET, severity: 'error', message: 'x', location: `${skill}/SKILL.md`, link: document, line });

/** The report of `results` and `unread`, a row for each result: its place, and its findings as `code place`. */
function reported(unread: UnreadPaths, results: readonly ValidationResult[], patterns: readonly string[] = [], severity: Record<string, 'ignore' | 'info' | 'error'> = {}): string[][] {
  const merged = mergeResults(results, {
    unread, projectRoot: root, exclude: excludedBy(patterns, [root]),
    validation: { resources: {}, skillDefaults: { severity }, ofSkill: () => ({}) },
  });
  return merged.map(({ path, issues }) => [safePath.relative(root, path), ...issues.map(({ code, location, link }) => `${code} ${location ?? link ?? '?'}`)]);
}

/** What the system says when it may not open `path`. */
const denialOf = (path: string): Error => Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES', path });

describe('what an audit could not read', () => {
  it('is a row of its own, once, before the others', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error(`EACCES: permission denied, scandir '${at('locked')}'`));
    unread.refuse(at('locked'), new Error('again'));
    unread.refuse(root, 'no error, but a word');
    const rows = unread.rowsBeside([resultOf('agent-skill', 'one')]);
    expect(rows.map(({ type, path }) => [type, path])).toEqual([['unknown', at('locked')], ['unknown', root]]);
    expect(rows[0]?.issues[0]?.message).toContain("scandir 'locked'");
    expect(JSON.stringify(rows[0]?.issues)).not.toContain(root);
  });

  it('is warned of the first time that a caller who warns meets it, though the scan met it before', () => {
    const unread = new UnreadPaths(root);
    const warn = vi.fn();
    unread.refuse(at('locked'), new Error('EACCES'));
    unread.refuseAndWarn(at('locked'), new Error('EACCES'), warn);
    unread.refuseAndWarn(at('locked'), new Error('EACCES'), warn);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('has one row for a path, with a finding for each part of it that the system named', () => {
    const unread = new UnreadPaths(root);
    for (const part of ['plug/x.json', 'plug/x.json', 'plug/y.json', '../out/z.json']) unread.refuse(at('plug'), denialOf(at(part)));
    const [row, ...others] = unread.rowsBeside([]);
    expect(others).toEqual([]);
    expect(row?.issues.map(({ location, message }) => [location, /open '([^']*)'/.exec(message)?.[1]])).toEqual([['plug', 'plug/x.json'], ['plug', 'plug/y.json'], ['plug', '../out/z.json']]);
  });

  it('is left out where --exclude names it, inside the scanned directory and outside it', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('dist/locked'), new Error('EACCES'));
    unread.refuse(at('../out/locked'), new Error('EACCES'));
    const { code, severity, message } = refusal('../out/gen');
    const skill = resultOf('agent-skill', 'one/SKILL.md', [refusal('dist/gen'), notChecked('dist/x.json'), linkTo('one', '../dist/x.md'), { code, severity, message, link: '../out/gen' }]);
    expect(reported(unread, [skill], ['dist', 'dist/**', '../out/**'])).toEqual([['one/SKILL.md']]);
    expect(reported(unread, [skill], ['dist', 'dist/**', 'out/**']).flat()).toHaveLength(4);
    expect(reported(unread, [skill], ['docs/**']).flat()).toHaveLength(9);
  });

  it('stays when --exclude names only the part of it that was refused', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('plug'), denialOf(at('plug/dist/x.md')));
    expect(reported(unread, [], ['plug/dist/**'])).toEqual([['plug', `${REFUSED} plug`]]);
    expect(reported(unread, [], ['plug'])).toEqual([]);
  });

  it('gives its row up when the project ignores it', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error('EACCES'));
    expect(reported(unread, [], [], { [REFUSED]: 'ignore' })).toEqual([]);
  });
});

describe('a path that a skill or plugin says was refused', () => {
  /** The report when the run could not read `locked` either: the paths whose rows are left. */
  const rowsLeft = (results: readonly ValidationResult[], ...more: [patterns?: string[], severity?: Parameters<typeof reported>[3]]): string[] => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error('EACCES'));
    return reported(unread, results, ...more).filter(([, ...said]) => said.length > 0).map(([path]) => path ?? '');
  };
  const skillSaying = (issue: ValidationIssue): ValidationResult => resultOf('agent-skill', 'one/SKILL.md', [issue]);
  const named = (issue: ValidationIssue, severity: 'ignore' | 'info'): ValidationResult[] => [{ ...skillSaying(issue), metadata: { name: severity } }];

  it.each(['agent-skill', 'claude-plugin'] as const)('has no second row, when the one that says so is of type %s', (type) => {
    expect(rowsLeft([resultOf(type, 'one', [refusal('locked')])])).toEqual(['one']);
  });

  it.skipIf(CANNOT_DENY_READS)('has no second row for what it holds, when only the directory keeps each part of it from being read', () => {
    plantFiles(root, { 'held/x.json': '{}' });
    chmodSync(at('held'), 0o000);
    try {
      const unread = new UnreadPaths(root);
      for (const part of ['held/SKILL.md', 'held/x.json']) unread.refuse(at('held'), denialOf(at(part)));
      expect(reported(unread, [])).toEqual([['held', `${REFUSED} held`]]);
      expect(reported(unread, [skillSaying(refusal('held'))]).map(([path]) => path)).toEqual(['one/SKILL.md']);
      const ofPart = new UnreadPaths(root);
      ofPart.refuse(at('held/x.json'), denialOf(at('held/x.json')));
      expect(reported(ofPart, [skillSaying(refusal('held/x.json'))]).map(([path]) => path)).toEqual(['one/SKILL.md']);
    } finally {
      chmodSync(at('held'), 0o755);
    }
  });

  it.each([
    ['another code', notChecked('locked')], ['a link to it', linkTo('one', '../locked')],
    ['a path above it', refusal('.')], ['a path below it', refusal('locked/one')],
    ['a finding that does not say which path', { ...refusal('locked'), location: undefined } as unknown as ValidationIssue],
  ])('has its row beside %s', (_what, issue) => {
    expect(rowsLeft([skillSaying(issue)])).toEqual(['locked', 'one/SKILL.md']);
  });

  it('has its row beside one of a marketplace', () => {
    expect(rowsLeft([resultOf('marketplace', 'shop', [refusal('locked')])])).toEqual(['locked', 'shop']);
  });

  it('has its row when a part of it was refused, for that is another path', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), denialOf(at('locked/x.json')));
    expect(reported(unread, [skillSaying(refusal('locked'))]).map(([path]) => path)).toEqual(['locked', 'one/SKILL.md']);
  });

  it('is said by each skill and plugin that says it', () => {
    expect(rowsLeft([resultOf('agent-skill', 'one', [refusal('locked')]), resultOf('claude-plugin', 'plug', [refusal('locked')])])).toEqual(['one', 'plug']);
  });

  it('has a row for a link to nothing, unless a skill has a result for the link itself', () => {
    const rowsOf = (results: readonly ValidationResult[]): string[] => {
      const unread = new UnreadPaths(root);
      unread.recordUnfollowed([{ path: at('lost/SKILL.md'), subject: at('lost/SKILL.md') }]);
      return reported(unread, results).map(([path = '']) => path);
    };
    const results = [resultOf('agent-skill', 'other/SKILL.md'), resultOf('agent-skill', 'lost/SKILL.md')];
    expect(rowsOf(results)).toEqual(['other/SKILL.md', 'lost/SKILL.md']);
    expect(rowsOf(results.slice(0, 1))).toEqual(['lost/SKILL.md', 'other/SKILL.md']);
  });

  it.skipIf(LINKS === null)('has a row for a link that is not followed when --exclude leaves out the result of what it leads to', () => {
    mkdirSyncReal(at('far'), { recursive: true });
    if (LINKS !== null) createSymlink(LINKS, at('far'), at('near'), 'dir');
    const rowsOf = (patterns: string[]): string[] => {
      const unread = new UnreadPaths(root);
      unread.recordUnfollowed([{ path: at('near'), subject: at('near') }]);
      return reported(unread, [resultOf('claude-plugin', 'far')], patterns).map(([path = '']) => path);
    };
    expect(rowsOf([])).toEqual(['far']);
    expect(rowsOf(['far'])).toEqual(['near']);
  });

  // The order of the steps: what --exclude and the severities take out answers for nothing.
  it('has its row when --exclude leaves out the skill that says so', () => {
    expect(rowsLeft([skillSaying(refusal('locked'))], ['one/**'])).toEqual(['locked']);
  });

  it.each(['ignore', 'info'] as const)('has its row when the config of the skill that says so sets it to %s', (severity) => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error('EACCES'));
    const merged = mergeResults(named(refusal('locked'), severity), {
      unread, projectRoot: root, exclude: excludedBy([], [root]),
      validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({ severity: { [REFUSED]: severity } }) },
    });
    expect(merged[0]).toMatchObject({ type: 'unknown', path: at('locked') });
  });

  it('is said once by one of them, in the words of the most severe', () => {
    const issue = refusal('locked');
    const worse = { ...issue, severity: 'error' as const, message: 'worse' };
    const other = refusal('other');
    const unplaced = [1, 2].map((n) => ({ code: REFUSED, severity: 'warning', message: `at ${n}` }) as ValidationIssue);
    const merged = mergeResults([skillSaying(issue), resultOf('claude-plugin', 'plug', [issue, other, worse, ...unplaced])], {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root]), validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({}) },
    });
    expect(merged.map(({ issues }) => issues)).toEqual([[issue], [other, worse, ...unplaced]]);
  });
});

describe('the severity of a finding', () => {
  const vague: ValidationIssue = { code: 'DESCRIPTION_TOO_VAGUE', severity: 'warning', message: 'x', location: 'p/SKILL.md' };

  // Two findings that differ in nothing but a severity that the config takes away are one: it is given before they are compared.
  it('is given before one of two identical findings goes', () => {
    const merged = mergeResults([resultOf('claude-plugin', 'p', [{ ...vague, severity: 'error' }, vague])], {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root]),
      validation: { resources: {}, skillDefaults: { severity: { DESCRIPTION_TOO_VAGUE: 'info' } }, ofSkill: () => ({}) },
    });
    expect(merged.map(({ issues, summary }) => [issues.map(({ severity }) => severity), summary.info])).toEqual([[['info'], 1]]);
  });

  it.skipIf(LINKS === null)('of one skill under two names of it: the row that is ignored, or left out, does not take the other with it', () => {
    mkdirSyncReal(at('s1'), { recursive: true });
    if (LINKS !== null) createSymlink(LINKS, at('s1'), at('s2'), 'dir');
    const rows = ['s1', 's2'].map((dir) => ({ ...resultOf('agent-skill', `${dir}/SKILL.md`, [vague]), metadata: { name: dir } }));
    const reportOf = (patterns: string[], ofSkill: (name: string) => object): string[] => mergeResults(rows, {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy(patterns, [root]), validation: { resources: {}, skillDefaults: {}, ofSkill },
    }).filter(({ issues }) => issues.length > 0).map(({ path }) => safePath.relative(root, path));
    expect(reportOf([], () => ({}))).toEqual(['s1/SKILL.md']);
    expect(reportOf([], (name) => (name === 's1' ? { severity: { DESCRIPTION_TOO_VAGUE: 'ignore' } } : {}))).toEqual(['s2/SKILL.md']);
    expect(reportOf(['s1/**'], () => ({}))).toEqual(['s2/SKILL.md']);
  });
});

describe('a finding', () => {
  const said = (...results: ValidationResult[]): string[][] => reported(new UnreadPaths(root), results);

  it('is said once of one subject, however often it is found, and at the most severe', () => {
    const once = notChecked('p/x.json');
    const merged = mergeResults([resultOf('claude-plugin', 'p', [{ ...once, severity: 'info' }, once]), resultOf('claude-plugin', 'p', [once])], {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root]), validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({}) },
    });
    expect(merged.map(({ issues, summary }) => [issues, summary.warnings])).toEqual([[[once], 1]]);
  });

  it.each([
    ['message', { message: 'other' }], ['line', { line: 2 }], ['link', { link: 'other.md' }], ['field', { field: 'name' }],
    ['code', { code: UNREAD_TARGET }], ['place', { location: 'p/y.json' }],
  ])('is not the same with another %s', (_what, other) => {
    const one = notChecked('p/x.json');
    expect(said(resultOf('claude-plugin', 'p', [one, { ...one, ...other } as ValidationIssue]))[0]).toHaveLength(3);
  });

  it('keeps the severity that the config of its own skill gave it, where the audited project says nothing', () => {
    const vague: ValidationIssue = { code: 'DESCRIPTION_TOO_VAGUE', severity: 'error', message: 'x', location: 'm/one/SKILL.md' };
    const merged = mergeResults([resultOf('agent-skill', 'm/one/SKILL.md', [vague])], {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root]), validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({}) },
    });
    expect(merged.map(({ status, issues }) => [status, issues])).toEqual([['findings', [vague]]]);
  });

  it('has the disk asked where it is only when the same is said at another spelling', () => {
    const askedFor = (...issues: ValidationIssue[]): number => {
      __resetWorkCountersForTest();
      said(resultOf('claude-plugin', 'p', issues));
      return readWorkCounters()['io.fs.realpath'];
    };
    const one = notChecked('p/x.json');
    const alone = askedFor();
    expect(askedFor(one, one, { ...one, message: 'other', location: 'p/y.json' })).toBe(alone);
    expect(askedFor(one, { ...one, location: 'p/y.json' })).toBeGreaterThan(alone);
  });

  it('is said of each subject that has it', () => {
    const one = notChecked('p/x.json');
    expect(said(resultOf('claude-plugin', '.', [one]), resultOf('claude-plugin', 'p', [one]), resultOf('marketplace', 'p', [one])).map((row) => row.length)).toEqual([2, 2, 2]);
  });

  it.skipIf(LINKS === null)('is said once of one subject under two spellings of its directory, whose second row goes only when it says no more', () => {
    mkdirSyncReal(at('real'), { recursive: true });
    if (LINKS !== null) createSymlink(LINKS, at('real'), at('alias'), 'dir');
    const more = { ...notChecked('alias/y.json'), message: 'more' };
    const real = resultOf('claude-plugin', 'real', [notChecked('real/x.json')]);
    expect(said(real, resultOf('claude-plugin', 'alias', [notChecked('alias/x.json')]))).toEqual([['real', `${NOT_CHECKED} real/x.json`]]);
    expect(said(real, resultOf('claude-plugin', 'alias', [notChecked('alias/x.json'), more]))[1]).toEqual(['alias', `${NOT_CHECKED} alias/y.json`]);
  });

  it('is kept of the manifest of the very directory that was named, whatever --exclude names, unless it is that it was refused', () => {
    const broken: ValidationIssue = { code: 'PLUGIN_INVALID_JSON', severity: 'error', message: 'x', location: '.claude-plugin/plugin.json' };
    const plugin = resultOf('claude-plugin', '.', [broken, refusal('.claude-plugin/plugin.json'), { ...broken, location: 'hooks/hooks.json' }]);
    expect(reported(new UnreadPaths(root), [plugin], ['**'])).toEqual([['', 'PLUGIN_INVALID_JSON .claude-plugin/plugin.json']]);
  });
});

describe('a link that a scan did not follow', () => {
  const withLinks = it.skipIf(LINKS === null);
  const linked = (from: string, to: string): string => {
    plantFiles(root, { [to]: 'x' });
    mkdirSyncReal(safePath.resolve(at(from), '..'), { recursive: true });
    if (LINKS !== null) createSymlink(LINKS, at(to), at(from), 'file');
    return at(from);
  };

  withLinks('has no row when what it leads to has a result', () => {
    const path = linked('l1/SKILL.md', 'x1/shared.md');
    const unread = new UnreadPaths(root);
    unread.recordUnfollowed([{ path, subject: path }]);
    expect(reported(unread, [resultOf('agent-skill', 'x1/shared.md')])).toEqual([['x1/shared.md']]);
  });

  withLinks('has a row when nothing shows that its skill was read, and none when it leads to no subject', () => {
    const path = linked('l2/SKILL.md', 'x2/shared.md');
    const unread = new UnreadPaths(root);
    unread.recordUnfollowed([{ path, subject: path }, { path: linked('l2/notes.md', 'x2/notes.md'), subject: undefined }]);
    expect(reported(unread, [])).toEqual([['l2/SKILL.md', `${REFUSED} l2/SKILL.md`]]);
  });
});
