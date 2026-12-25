/** The record of what an audit could not read, and the one step from it to the report. */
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
const SKILL_FILE = 'p/s/SKILL.md';
const DOCUMENT = 'shared/notes.md';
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
/** A finding, with the place that it says was not read; none, when it says something else. */
type Found = readonly [issue: ValidationIssue, notRead?: string, refused?: boolean];
const resultOf = (type: ValidationResult['type'], path: string, found: readonly Found[] = []): ValidationResult => {
  const issues = found.map(([issue]) => issue);
  return { path: at(path), type, ...describeIssues(issues, type), issues, unread: found.flatMap(([issue, notRead, refused = true]) => (notRead === undefined ? [] : { path: at(notRead), refused, issue })) };
};
const refusedAt = (location: string): Found => [refusal(location), location];
/** A link in the SKILL.md of `skill` to a document that was not read. */
const linkTo = (skill: string, document: string, line = 1): Found =>
  [{ code: UNREAD_TARGET, severity: 'error', message: 'x', location: `${skill}/SKILL.md`, link: document, line }, document];

/** The report of `results` and `unread`, a row for each result: its place, and its findings as `code place`. */
function reported(unread: UnreadPaths, results: readonly ValidationResult[], patterns: readonly string[] = [], severity: Record<string, 'ignore' | 'info' | 'error'> = {}): string[][] {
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
    const rows = unread.filedWith([resultOf('agent-skill', 'one')]).map(({ result }) => result);
    expect(rows.map(({ type }) => type)).toEqual(['unknown', 'unknown', 'agent-skill']);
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

  it('is never lost with the result it is about', () => {
    const unread = new UnreadPaths(root);
    const plugin = resultOf('claude-plugin', 'plug');
    unread.recordUnchecked(plugin, at('plug/x.json'), notChecked('plug/x.json'));
    expect(() => reported(unread, [{ ...plugin }])).toThrow('has no result for it');
  });

  it.each([
    ['its own validator, of the file', [refusedAt('a/x.json')], 0],
    ['its own validator, of a directory above it', [refusedAt('a')], 0],
    ['its own validator, of another matter in the file', [[{ ...notChecked('a/x.json'), code: 'SKILL_DESCRIPTION_TOO_LONG' }]], 1],
    ['its own validator, of a refusal elsewhere', [refusedAt('b/x.json')], 1],
  ] as const)('is not said again beside what is said by %s', (_what, found, count) => {
    const unread = new UnreadPaths(root);
    const plugin = resultOf('claude-plugin', 'a', found);
    unread.recordUnchecked(plugin, at('a/x.json'), notChecked('a/x.json'));
    expect(reported(unread, [plugin]).flat().filter((said) => said.startsWith(NOT_CHECKED))).toHaveLength(count);
  });

  it('is said of a skill, though the finding of another skill that links it is ignored', () => {
    const recordOf = (): UnreadPaths => {
      const unread = new UnreadPaths(root);
      unread.refuse(at('b/SKILL.md'), new Error('EACCES'));
      return unread;
    };
    const linking = resultOf('agent-skill', 'a/SKILL.md', [linkTo('a', 'b/SKILL.md')]);
    expect(reported(recordOf(), [linking])).toEqual([['a/SKILL.md', `${UNREAD_TARGET} a/SKILL.md`]]);
    for (const severity of ['ignore', 'info'] as const) {
      expect(reported(recordOf(), [linking], [], { [UNREAD_TARGET]: severity })[0]).toEqual(['b/SKILL.md', `${REFUSED} b/SKILL.md`]);
    }
    expect(reported(recordOf(), [linking], ['a/**'])).toEqual([['b/SKILL.md', `${REFUSED} b/SKILL.md`]]);
  });

  it('is said beside another fault of the same file, by whichever step', () => {
    const unread = new UnreadPaths(root);
    const plugin = resultOf('claude-plugin', 'p');
    const skill = resultOf('agent-skill', 'p/s/SKILL.md', [[{ code: 'LINK_INTEGRITY_BROKEN', severity: 'error', message: 'x', location: SKILL_FILE, link: 'gone.md' }]]);
    unread.recordInventory(plugin, [{ path: at(SKILL_FILE), message: 'link walk failed: x' }]);
    unread.recordUnchecked(plugin, at(SKILL_FILE), notChecked(SKILL_FILE));
    // Both steps of the plugin say that the file was not used: the inventory speaks for the check.
    expect(reported(unread, [plugin, skill])).toEqual([['p', `PLUGIN_INVALID_JSON ${SKILL_FILE}`], [SKILL_FILE, `LINK_INTEGRITY_BROKEN ${SKILL_FILE}`]]);
  });

  it('is said of each link to it, and of each skill that needs it', () => {
    const skills = [resultOf('agent-skill', 'a/SKILL.md', [linkTo('a', DOCUMENT, 1), linkTo('a', DOCUMENT, 2)]), resultOf('agent-skill', 'b/SKILL.md', [linkTo('b', DOCUMENT)])];
    expect(reported(new UnreadPaths(root), skills).flat().filter((said) => said.startsWith(UNREAD_TARGET))).toHaveLength(3);
  });

  it('is all that one inventory says of one file, and what that of an outer plugin says of it is not', () => {
    const unread = new UnreadPaths(root);
    const [outer, inner] = [resultOf('claude-plugin', '.'), resultOf('claude-plugin', 'in')];
    const path = at('in/hooks/hooks.json');
    for (const message of ['no comma', 'no brace']) unread.recordInventory(inner, [{ path, message }]);
    unread.recordInventory(outer, [{ path, message: 'no comma' }]);
    expect(reported(unread, [outer, inner])).toEqual([[''], ['in', 'PLUGIN_INVALID_JSON in/hooks/hooks.json', 'PLUGIN_INVALID_JSON in/hooks/hooks.json']]);
  });

  it('is said by the subject that has it, and not by one that only met it', () => {
    const unread = new UnreadPaths(root);
    const [shop, plugin] = [resultOf('marketplace', '.', [refusedAt('.claude-plugin/marketplace.json')]), resultOf('claude-plugin', 'plug')];
    unread.recordUnchecked(plugin, at('.claude-plugin/marketplace.json'), notChecked('plug'));
    expect(reported(unread, [shop, plugin])).toEqual([['', `${REFUSED} .claude-plugin/marketplace.json`], ['plug']]);
  });

  it('is left out where --exclude names it, inside the scanned directory and outside it', () => {
    const recordOf = (plugin: ValidationResult): UnreadPaths => {
      const unread = new UnreadPaths(root);
      unread.refuse(at('dist/locked'), new Error('EACCES'));
      unread.refuse(at('../out/locked'), new Error('EACCES'));
      unread.recordUnchecked(plugin, at('dist/x.json'), notChecked('dist/x.json'));
      return unread;
    };
    const plugin = resultOf('claude-plugin', 'plug');
    const { code, severity, message } = refusal('../out/gen');
    const skill = resultOf('agent-skill', 'one', [refusedAt('dist/gen'), [{ code, severity, message, link: '../out/gen' }, '../out/gen']]);
    expect(reported(recordOf(plugin), [plugin, skill], ['dist', 'dist/**', 'out/**'])).toEqual([['plug'], ['one']]);
    expect(reported(recordOf(plugin), [plugin, skill], ['docs/**']).flat()).toHaveLength(9);
  });

  it('gives its row up when the project ignores it, and to a result that says it as severely', () => {
    const recordOf = (): UnreadPaths => {
      const unread = new UnreadPaths(root);
      unread.refuse(at('locked'), new Error('EACCES'));
      return unread;
    };
    expect(reported(recordOf(), [], [], { [REFUSED]: 'ignore' })).toEqual([]);
    expect(reported(recordOf(), [resultOf('agent-skill', 'one', [refusedAt('locked')])])).toEqual([['one', `${REFUSED} locked`]]);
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

  withLinks('has no row when what it leads to was read, whatever was wrong in it, and has one when that was refused', () => {
    const path = linked('l1/SKILL.md', 'x1/shared.md');
    const plugin = resultOf('claude-plugin', 'p');
    const askedOf = (unreadable: boolean): string[][] => {
      const unread = new UnreadPaths(root);
      unread.recordUnfollowed([{ path, subject: path }]);
      unread.recordInventory(plugin, [{ path: at('x1/shared.md'), message: 'no frontmatter', ...(unreadable && { unreadable }) }]);
      return reported(unread, [plugin]);
    };
    expect(askedOf(false).map(([place]) => place)).toEqual(['p']);
    expect(askedOf(true).flat()).toContain(`${REFUSED} l1/SKILL.md`);
  });

  withLinks('has a row when nothing shows that its skill was read, and none when it leads to no subject', () => {
    const path = linked('l2/SKILL.md', 'x2/shared.md');
    const unread = new UnreadPaths(root);
    unread.recordUnfollowed([{ path, subject: path }, { path: linked('l2/notes.md', 'x2/notes.md'), subject: undefined }]);
    expect(reported(unread, [])).toEqual([['l2/SKILL.md', `${REFUSED} l2/SKILL.md`]]);
  });
});
