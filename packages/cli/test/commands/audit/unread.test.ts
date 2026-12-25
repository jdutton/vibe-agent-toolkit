/** The record of what an audit could not read, and the one step from all it found to the report. */
import { describeIssues, materializeIssue, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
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
    unread, projectRoot: root, exclude: excludedBy(patterns, [root], root),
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
    const rows = unread.rowsBeside([resultOf('agent-skill', 'one')], () => false);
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
    const [row, ...others] = unread.rowsBeside([], () => false);
    expect(others).toEqual([]);
    expect(row?.issues.map(({ location, message }) => [location, /open '([^']*)'/.exec(message)?.[1]])).toEqual([['plug', 'plug/x.json'], ['plug', 'plug/y.json'], ['plug', '../out/z.json']]);
  });

  it.each([
    ['the refusal of the same path by a skill', refusal('locked')],
    ['the check of another step at the same path', notChecked('locked')],
    ['a link to it', linkTo('one', '../locked')],
  ])('is said beside %s', (_what, issue) => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error('EACCES'));
    expect(reported(unread, [resultOf('agent-skill', 'one/SKILL.md', [issue])]).map(([path, ...said]) => [path, said.length])).toEqual([['locked', 1], ['one/SKILL.md', 1]]);
  });

  it('is left out where --exclude names it, inside the scanned directory and outside it', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('dist/locked'), new Error('EACCES'));
    unread.refuse(at('../out/locked'), new Error('EACCES'));
    const { code, severity, message } = refusal('../out/gen');
    const skill = resultOf('agent-skill', 'one/SKILL.md', [refusal('dist/gen'), notChecked('dist/x.json'), linkTo('one', '../dist/x.md'), { code, severity, message, link: '../out/gen' }]);
    expect(reported(unread, [skill], ['dist', 'dist/**', 'out/**'])).toEqual([['one/SKILL.md']]);
    expect(reported(unread, [skill], ['docs/**']).flat()).toHaveLength(9);
  });

  it.skipIf(LINKS === null)('is not said of a part that --exclude names, by the spelling the audit goes by', () => {
    mkdirSyncReal(at('store/.claude-plugin'), { recursive: true });
    if (LINKS !== null) createSymlink(LINKS, at('store'), at('held'), 'dir');
    const unread = new UnreadPaths(root);
    unread.refuse(at('held'), denialOf(at('store/.claude-plugin/plugin.json')));
    expect(reported(unread, [], ['store/**'])).toEqual([['held', `${REFUSED} held`]]);
    expect(reported(unread, [], ['held/.claude-plugin'])).toEqual([]);
  });

  it('gives its row up when the project ignores it', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error('EACCES'));
    expect(reported(unread, [], [], { [REFUSED]: 'ignore' })).toEqual([]);
  });
});

describe('a finding', () => {
  const said = (...results: ValidationResult[]): string[][] => reported(new UnreadPaths(root), results);

  it('is said once of one subject, however often it is found, and at the most severe', () => {
    const once = notChecked('p/x.json');
    const merged = mergeResults([resultOf('claude-plugin', 'p', [{ ...once, severity: 'info' }, once]), resultOf('claude-plugin', 'p', [once])], {
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root], root), validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({}) },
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
      unread: new UnreadPaths(root), projectRoot: root, exclude: excludedBy([], [root], root), validation: { resources: {}, skillDefaults: {}, ofSkill: () => ({}) },
    });
    expect(merged.map(({ status, issues }) => [status, issues])).toEqual([['findings', [vague]]]);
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
