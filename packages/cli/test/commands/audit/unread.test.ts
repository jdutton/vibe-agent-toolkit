/** The record of what an audit could not read, and the one step from it to the report. */
import { describeIssues, materializeIssue, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { excludedBy, mergeResults } from '../../../src/commands/audit/merge.js';
import { UnreadPaths } from '../../../src/commands/audit/unread.js';

const REFUSED = 'SCAN_PATH_UNREADABLE';
const NOT_CHECKED = 'COMPAT_NOT_CHECKED';
const scratch = tempDirTracker('audit-unread-');
let root: string;
beforeAll(() => {
  root = safePath.join(scratch.create(), 'project');
});
afterAll(() => {
  scratch.cleanupAll();
});

const at = (path: string): string => safePath.resolve(root, path);
const refusal = (location: string, severity: ValidationIssue['severity'] = 'warning'): ValidationIssue => ({ ...materializeIssue(REFUSED, { location, detail: location }), severity });
const notChecked = (location: string): ValidationIssue => ({ code: NOT_CHECKED, severity: 'warning', message: 'not checked', location });
const resultOf = (type: ValidationResult['type'], path: string, issues: ValidationIssue[] = []): ValidationResult =>
  ({ path: at(path), type, ...describeIssues(issues, type), issues });

/** The report of `results` and `unread`, a row for each result: its place, and its findings as `code place`. */
function reported(unread: UnreadPaths, results: readonly ValidationResult[], patterns: readonly string[] = [], severity: Record<string, 'ignore' | 'error'> = {}): string[][] {
  const merged = mergeResults(results, {
    unread, projectRoot: root, exclude: excludedBy(patterns, [root], root),
    validation: { resources: {}, skillDefaults: { severity }, ofSkill: () => ({}) },
  });
  return merged.map(({ path, issues }) => [safePath.relative(root, path), ...issues.map(({ code, location, link }) => `${code} ${location ?? link ?? '?'}`)]);
}

describe('what an audit could not read', () => {
  it('is a row of its own, once, before the others', () => {
    const unread = new UnreadPaths(root);
    unread.refuse(at('locked'), new Error(`EACCES: permission denied, scandir '${at('locked')}'`));
    unread.refuse(at('locked'), new Error('again'));
    unread.refuse(root, 'no error, but a word');
    const merged = unread.filedWith([resultOf('agent-skill', 'one')], () => false);
    expect(merged.map(({ type }) => type)).toEqual(['unknown', 'unknown', 'agent-skill']);
    expect(merged[0]?.issues[0]?.message).toContain("scandir 'locked'");
    expect(JSON.stringify(merged[0]?.issues)).not.toContain(root);
  });

  it('is warned of the first time that a caller who warns meets it, though the scan met it before', () => {
    const unread = new UnreadPaths(root);
    const warn = vi.fn();
    unread.refuse(at('locked'), new Error('EACCES'));
    unread.refuseAndWarn(at('locked'), new Error('EACCES'), warn);
    unread.refuseAndWarn(at('locked'), new Error('EACCES'), warn);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a finding at the file that says it was not read', refusal('a/x.json'), 0],
    ['a finding at a directory above it that was refused', refusal('a'), 0],
    ['a link to it that says it was not read', { ...notChecked('SKILL.md'), code: 'LINK_TARGET_UNREADABLE', link: 'a/x.json' }, 0],
    ['another matter at the file', { ...notChecked('a/x.json'), code: 'SKILL_DESCRIPTION_TOO_LONG' }, 1],
    ['a refusal elsewhere', refusal('b/x.json'), 1],
    ['a link to an anchor that was not read', { ...notChecked('SKILL.md'), code: 'LINK_TARGET_UNREADABLE', link: '#part' }, 1],
  ] as const)('is not said again beside %s', (_what, issue, count) => {
    const unread = new UnreadPaths(root);
    const plugin = resultOf('claude-plugin', 'a');
    unread.recordUnchecked(plugin, at('a/x.json'), notChecked('a/x.json'));
    expect(reported(unread, [resultOf('agent-skill', 'SKILL.md', [issue]), plugin]).flat().filter((said) => said.startsWith(NOT_CHECKED))).toHaveLength(count);
  });

  it('is all that one inventory says of one file, and what a second says of it is not', () => {
    const unread = new UnreadPaths(root);
    const [outer, inner] = [resultOf('claude-plugin', '.'), resultOf('claude-plugin', 'in')];
    const path = at('in/hooks/hooks.json');
    for (const message of ['no comma', 'no brace']) unread.recordInventory(inner, [{ path, message }]);
    unread.recordInventory(outer, [{ path, message: 'no comma' }]);
    expect(reported(unread, [outer, inner])).toEqual([[''], ['in', 'PLUGIN_INVALID_JSON in/hooks/hooks.json', 'PLUGIN_INVALID_JSON in/hooks/hooks.json']]);
  });

  it('is left out where --exclude names it, inside the scanned directory and outside it', () => {
    const unread = new UnreadPaths(root);
    const plugin = resultOf('claude-plugin', 'plug');
    unread.refuse(at('dist/locked'), new Error('EACCES'));
    unread.refuse(at('../out/locked'), new Error('EACCES'));
    unread.recordUnchecked(plugin, at('dist/x.json'), notChecked('dist/x.json'));
    const skill = resultOf('agent-skill', 'one', [refusal('dist/gen'), { ...materializeIssue(REFUSED, { location: '../out/gen', detail: 'x' }), link: '../out/gen' }]);
    expect(reported(unread, [plugin, skill], ['dist', 'dist/**', 'out/**'])).toEqual([['plug'], ['one']]);
    expect(reported(unread, [plugin, skill], ['docs/**']).flat()).toHaveLength(9);
  });

  it('gives its row up when the project ignores it, and to a result that says it as severely', () => {
    const recordOf = (): UnreadPaths => {
      const unread = new UnreadPaths(root);
      unread.refuse(at('locked'), new Error('EACCES'));
      return unread;
    };
    expect(reported(recordOf(), [], [], { [REFUSED]: 'ignore' })).toEqual([]);
    expect(reported(recordOf(), [resultOf('agent-skill', 'one', [refusal('locked'), refusal('locked')])])).toEqual([['one', `${REFUSED} locked`]]);
    expect(reported(recordOf(), [resultOf('agent-skill', 'one', [refusal('locked', 'info')])])).toEqual([['locked', `${REFUSED} locked`], ['one', `${REFUSED} locked`]]);
  });
});
