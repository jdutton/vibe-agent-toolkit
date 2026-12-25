/**
 * What `validateSkill` says about the markdown files nothing in a skill links to: which files, in what
 * words and order, and what it says when a directory of the skill cannot be listed.
 */
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { type InjectedErrno, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import type { SkillValidationSharedContext } from '../../src/validators/packaging-validator.js';
import type { ValidationResult } from '../../src/validators/types.js';
import { createSkillContent, setupTempDir, validateForPackagingInRun, validateSkillWithUnreferencedFileCheck } from '../test-helpers.js';

const UNREFERENCED = 'Markdown file not referenced from SKILL.md link graph: ';
const UNREADABLE_CODE = 'SCAN_PATH_UNREADABLE';
const LOCKED_NOTE = 'locked/hidden.md';

/** A skill in `root` whose SKILL.md says `body`, with one-line markdown at each of `files`. */
function plant(root: string, body: string, files: readonly string[]): string {
  for (const file of files) {
    const path = safePath.join(root, file);
    mkdirSyncReal(dirname(path), { recursive: true });
    writeFileSync(path, '# A note\n');
  }
  const skillPath = safePath.join(root, 'SKILL.md');
  writeFileSync(skillPath, createSkillContent({ name: 'notes', description: 'Reads notes. Use when a test needs notes.' }, body));
  return skillPath;
}

function validated(skillPath: string, unreadable?: 'refuse' | 'report'): Promise<ValidationResult> {
  return validateSkillWithUnreferencedFileCheck(skillPath, dirname(skillPath), unreadable);
}

/** The result while listing each of `directories` is refused with `errno`. */
async function validatedWhileRefused(skillPath: string, directories: readonly string[], errno: InjectedErrno, unreadable?: 'refuse' | 'report'): Promise<ValidationResult> {
  const session = installFaultFs({
    within: dirname(skillPath),
    // One fault per directory: a fault answers one call.
    faults: directories.map((directory) => ({ family: 'list', op: 'readdir', path: (path) => path === directory, errno })),
  });
  try {
    return await validated(skillPath, unreadable);
  } finally {
    session.restore();
  }
}

const messagesOf = (result: ValidationResult): string[] => result.issues.map((issue) => issue.message);

describe('markdown files nothing in the skill links to', () => {
  const { getTempDir } = setupTempDir('unreferenced-files-');

  it('names each one with forward slashes, in path order, leaving out what starts with a dot and what is installed', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n\nSee [linked](a/linked.md), and `m/a/z.md`.\n', [
      'z.md', 'B.md', 'a.md', 'a/x.md', 'a/b.md', 'a/b/c.md', 'a/linked.md', 'a-b/q.md', 'm/n.md', 'm/a/z.md',
      'README.md', 'node_modules/p/r.md', '.dot.md', '.d/x.md', 'm/.hid/x.md',
    ]);

    expect(messagesOf(await validated(skillPath))).toEqual([
      ...['B.md', 'a-b/q.md', 'a.md', 'a/b.md', 'a/b/c.md', 'a/x.md'].map((name) => `${UNREFERENCED}${name}`),
      'File implicitly referenced (not via markdown link) in SKILL.md: (a/linked.md), and `m/a/z.md`.',
      ...['m/n.md', 'z.md'].map((name) => `${UNREFERENCED}${name}`),
    ]);
  });

  it('does not take a directory named like a markdown file for one, and still names the files in it', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', ['guide.md/inside.md']);

    expect(messagesOf(await validated(skillPath))).toEqual([`${UNREFERENCED}guide.md/inside.md`]);
  });

  it('reports each directory it cannot list as one finding there, and still names the files it can see', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n\nSee [gone](gone.md).\n', ['a.md', LOCKED_NOTE, 'shut/hidden.md']);
    const skillDir = dirname(skillPath);

    const result = await validatedWhileRefused(skillPath, [safePath.join(skillDir, 'shut'), safePath.join(skillDir, 'locked')], 'EACCES');

    expect(result.issues.map(({ code, location, severity }) => ({ code, location, severity }))).toEqual([
      { code: 'LINK_INTEGRITY_BROKEN', location: 'SKILL.md', severity: 'error' },
      { code: UNREADABLE_CODE, location: 'locked', severity: 'warning' },
      { code: UNREADABLE_CODE, location: 'shut', severity: 'warning' },
      { code: 'SKILL_UNREFERENCED_FILE', location: 'a.md', severity: 'info' },
    ]);
    expect(result.issues[1]?.message).toContain('locked: listing refused with EACCES; an unreferenced file beneath it is not reported');
    expect(result.issues[1]?.message).not.toContain(dirname(skillPath));
    expect(result.metadata?.name).toBe('notes');
  });

  // The root of every location is not itself one: the message names it instead.
  it('gives the finding no location when it is the skill directory that cannot be listed', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', ['a.md']);

    const result = await validatedWhileRefused(skillPath, [dirname(skillPath)], 'EACCES');

    expect(result.issues.map(({ code, location }) => ({ code, location }))).toEqual([{ code: UNREADABLE_CODE, location: undefined }]);
    expect(messagesOf(result)[0]).toContain('.: listing refused with EACCES');
  });

  it('throws the refusal for a caller that must see the whole skill', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', [LOCKED_NOTE]);

    await expect(validatedWhileRefused(skillPath, [safePath.join(dirname(skillPath), 'locked')], 'EACCES', 'refuse')).rejects.toThrow('EACCES');
  });

  it('throws when the machine ran out: that says nothing about the skill', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', [LOCKED_NOTE]);

    await expect(validatedWhileRefused(skillPath, [safePath.join(dirname(skillPath), 'locked')], 'EMFILE'))
      .rejects.toThrow(expect.objectContaining({ code: 'FS_FAULT', errno: 'EMFILE', side: 'source' }));
  });
});

/** Every unreferenced-file finding and refusal of the skill at `skillPath`, checked as a declared one. */
async function declared(skillPath: string, config: Parameters<typeof validateForPackagingInRun>[2], shared: Partial<Omit<SkillValidationSharedContext, 'registries'>>): Promise<string[]> {
  const { allErrors } = await validateForPackagingInRun(skillPath, {}, config, 'source', { locationRoot: dirname(skillPath), ...shared });
  return allErrors
    .filter(({ code }) => ['SKILL_UNREFERENCED_FILE', 'SKILL_IMPLICIT_REFERENCE', UNREADABLE_CODE].includes(code))
    .map(({ code, location }) => `${code} ${location ?? ''}`);
}

/** Asked of a skill whose config declares no other. */
const ASKED = { isDeclaredSkill: () => false };

// The lane of a skill a config declares: how deep its links are followed, and what is left out of its bundle,
// say nothing about whether a file is linked.
describe('markdown files nothing in a declared skill links to', () => {
  const { getTempDir } = setupTempDir('unreferenced-declared-');

  it('names each one, and none that is linked past the depth, left out of the bundle, shipped by files: or test input', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n\nSee [one](one.md), [out](out.md) and `named.md`.\n', ['two.md', 'out.md', 'named.md', 'loose.md', 'evals/case.md', 'given.md', 'more/a.md']);
    writeFileSync(safePath.join(dirname(skillPath), 'one.md'), '# One\n\nSee [two](two.md).\n');
    writeFileSync(safePath.join(dirname(skillPath), 'evals', 'evals.json'), '{}');
    const config = {
      linkFollowDepth: 0,
      excludeReferencesFromBundle: { rules: [{ patterns: ['**/out.md'] }] },
      files: [{ source: 'given.md', dest: 'given.md' }, { source: 'more/*.md', dest: 'more/' }],
    } as const;

    expect(await declared(skillPath, config as never, { checkUnreferencedFiles: ASKED })).toEqual(['SKILL_UNREFERENCED_FILE loose.md', 'SKILL_IMPLICIT_REFERENCE named.md']);
    expect(await declared(skillPath, config as never, { checkUnreferencedFiles: false })).toEqual([]);
  });

  it('names no file that the config declares as a skill of its own', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', ['loose.md', 'sibling.md']);
    const isDeclaredSkill = (path: string): boolean => path === safePath.join(dirname(skillPath), 'sibling.md');

    expect(await declared(skillPath, undefined, { checkUnreferencedFiles: { isDeclaredSkill } })).toEqual(['SKILL_UNREFERENCED_FILE loose.md']);
  });

  it('reports a directory it cannot list, and still names the files it can see', async () => {
    const skillPath = plant(getTempDir(), '\n# Notes\n', ['loose.md', LOCKED_NOTE]);
    const locked = safePath.join(dirname(skillPath), 'locked');
    // One fault answers one call, and the crawl of the project lists it before this check does.
    const refusal = { family: 'list', op: 'readdir', path: (path: string) => path === locked, errno: 'EACCES' } as const;
    const session = installFaultFs({ within: dirname(skillPath), faults: [refusal, { ...refusal }] });
    try {
      expect(await declared(skillPath, undefined, { checkUnreferencedFiles: ASKED, unreadable: { degrade: () => {} } })).toEqual([`${UNREADABLE_CODE} locked`, 'SKILL_UNREFERENCED_FILE loose.md']);
    } finally {
      session.restore();
    }
  });
});
