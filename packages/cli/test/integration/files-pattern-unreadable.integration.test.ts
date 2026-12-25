/**
 * A directory a skill's `files:` pattern must search and the OS will not list.
 *
 * A build must stop: the skill would ship without files nobody could name. `vat skills validate`
 * already stops at any directory it cannot list, so it stops here too. `vat audit` reads trees it
 * does not own, so there it is one finding on the skill that names the pattern, and every other
 * finding of the run stays.
 */

import fs from 'node:fs';
import { basename } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { executeCli } from '../system/test-helpers/cli-runner.js';
import { binPath, runAudit, runAuditCli, writerUnder } from '../test-helpers.js';

const UNREADABLE_CODE = 'SCAN_PATH_UNREADABLE';
/** Filed on `description: Short.` by the config-aware lane only. */
const OTHER_CODE = 'DESCRIPTION_TOO_VAGUE';
const SHIPPER = 'skills/shipper/SKILL.md';
const NEIGHBOUR = 'skills/neighbour/SKILL.md';

const skillMd = (name: string): string => `---\nname: ${name}\ndescription: Short.\n---\n\n# ${name}\n\nBody.\n`;

/**
 * A project where each of `shippers` has a pattern over `base`, whose `locked/` nobody may list.
 * `rated` is the severity a skill gives an unreadable path, `mode` what `locked/` has instead of none.
 */
function lockedProject(base: string, shippers: readonly string[], { rated = {}, mode = 0o000 }: { rated?: Readonly<Record<string, string>>; mode?: number } = {}): string {
  const root = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-files-unreadable-'));
  const files: Record<string, string> = {
    'vibe-agent-toolkit.config.yaml': [
      'skills:',
      '  include:',
      '    - "skills/*/SKILL.md"',
      '  config:',
      '    unused: {}',
      ...shippers.flatMap((name) => [`    ${name}:`, '      files:', `        - source: "${base}/**/*"`, '          dest: data',
        ...(rated[name] === undefined ? [] : ['      validation:', '        severity:', `          ${UNREADABLE_CODE}: ${rated[name]}`])]),
      '',
    ].join('\n'),
    [SHIPPER]: skillMd('shipper'),
    [NEIGHBOUR]: skillMd('neighbour'),
    [`${base}/seen.json`]: '{}\n',
    [`${base}/locked/unseen.json`]: '{}\n',
  };
  const write = writerUnder(root);
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  fs.chmodSync(safePath.join(root, base, 'locked'), mode);
  return root;
}

function removeProject(root: string, base: string): void {
  // The mode first: a directory nobody may list cannot be emptied.
  fs.chmodSync(safePath.join(root, base, 'locked'), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
}

const ON_THE_SKILL = { type: 'agent-skill', severity: 'warning' };

/** The exit code of `vat <args>` in `cwd`, and the code of its refusal. */
function refusalOf(args: readonly string[], cwd: string): { status: number | null; refusal: string | undefined } {
  const { status, stdout } = executeCli(binPath, [...args], { cwd });
  return { status, refusal: (parseYaml(stdout) as { error?: { code?: string } }).error?.code };
}

const STOPPED = { status: 2, refusal: 'INPUT_UNREADABLE' };

/** `vat <args>` in a project whose skill has a pattern over `base`. */
function inLockedProject<T>(base: string, run: (root: string) => T): T {
  const root = lockedProject(base, ['shipper']);
  try {
    return run(root);
  } finally {
    removeProject(root, base);
  }
}

// `dist/` is build output, which the link-graph crawl never enters, so for the skills verbs only the
// pattern meets it. `assets/` is project content, which that crawl lists as well.
describe.skipIf(CANNOT_DENY_READS).each(['dist/gen', 'assets/gen'])('vat audit, with an unreadable directory under a files: pattern over %s', (base) => {
  const lockedRel = `${base}/locked`;
  let projectDir: string;
  let results: Awaited<ReturnType<typeof runAudit>>;

  beforeAll(async () => {
    projectDir = lockedProject(base, ['shipper']);
    results = await runAudit(projectDir);
  });

  afterAll(() => {
    removeProject(projectDir, base);
  });

  it('files it once, on that directory, and keeps every other finding', () => {
    const issues = results.flatMap((result) => result.issues);
    expect(issues.filter(({ code }) => code === UNREADABLE_CODE).map(({ location, severity }) => ({ location, severity })))
      .toEqual([{ location: lockedRel, severity: 'warning' }]);
    expect(issues.filter(({ code }) => code === OTHER_CODE).map(({ location }) => location).sort((a, b) => String(a).localeCompare(String(b))))
      .toEqual([NEIGHBOUR, SHIPPER]);
  });

  it('files it on the skill whose pattern it is, naming the pattern and no absolute path', () => {
    const holder = results.find((result) => result.issues.some(({ code }) => code === UNREADABLE_CODE));
    expect(holder?.type).toBe('agent-skill');
    expect(holder?.path.endsWith(SHIPPER)).toBe(true);
    const message = holder?.issues.find(({ code }) => code === UNREADABLE_CODE)?.message ?? '';
    expect(message).toContain(`${base}/**/*`);
    expect(message).toContain('EACCES');
    expect(message).not.toContain(projectDir);
  });

  it.each([lockedRel, `${base}/**`])('says nothing of it under --exclude %s', async (pattern) => {
    const codes = (await runAudit(projectDir, { exclude: [pattern] })).flatMap((result) => result.issues.map(({ code }) => code));
    expect(codes).not.toContain(UNREADABLE_CODE);
    expect(codes).toContain(OTHER_CODE);
  });
});

/** Each finding on `<base>/locked`, refused to every listing, when the skill alone is audited: whose it is, and its severity. */
async function filed(projectDir: string, base: string, exclude: readonly string[]): Promise<Array<{ type: string; severity: string }>> {
  const locked = safePath.join(projectDir, base, 'locked');
  // One rule fails one call, so there is one for each listing the audit may make of it.
  const refusals = Array.from({ length: 4 }, () => ({ family: 'list' as const, path: (path: string) => path === locked, errno: 'EACCES' as const }));
  const session = installFaultFs({ within: projectDir, faults: refusals });
  try {
    return (await runAudit(safePath.join(projectDir, 'skills/shipper'), { exclude: [...exclude] }))
      .flatMap(({ type, issues }) => issues.filter(({ code }) => code === UNREADABLE_CODE).map(({ severity }) => ({ type, severity })));
  } finally {
    session.restore();
  }
}

// The directory lies outside what is audited, so its finding has no location to be recognised by. The
// refusal is injected, so these run on Windows, where a path outside is spelled another way too.
describe('vat audit of the skill alone, whose files: pattern needs an unreadable directory outside it', () => {
  // The pattern and the link graph both list it.
  const base = 'assets/gen';
  let projectDir: string;

  beforeAll(() => {
    projectDir = lockedProject(base, ['shipper'], { mode: 0o755 });
  });

  afterAll(() => {
    removeProject(projectDir, base);
  });

  it('files it once, on the skill', async () => {
    expect(await filed(projectDir, base, [])).toEqual([ON_THE_SKILL]);
  });

  it.each([`../../${base}/**`, `../../${base}/locked`, '../../**/locked'])('says nothing of it under --exclude %s', async (pattern) => {
    expect(await filed(projectDir, base, [pattern])).toEqual([]);
  });

  // A pattern is read from the directory that was named, and `**` does not climb out of it.
  it('still files it when a pattern matches it only from a directory that holds the scan', async () => {
    expect(await filed(projectDir, base, [`**/${basename(projectDir)}/**`, `${base}/**`, 'gen/**', '**/locked'])).toEqual([ON_THE_SKILL]);
  });

  // The skill's own, milder rating is no answer to the project's finding.
  it('files the project\'s warning too when the skill rates it info', async () => {
    const root = lockedProject(base, ['shipper'], { mode: 0o755, rated: { shipper: 'info' } });
    try {
      const found = await filed(root, base, []);
      expect(found).toHaveLength(2);
      expect(found).toEqual(expect.arrayContaining([{ type: 'agent-skill', severity: 'info' }, { type: 'unknown', severity: 'warning' }]));
    } finally {
      removeProject(root, base);
    }
  });
});

describe.skipIf(CANNOT_DENY_READS)('the verbs that need every file of the skill stop at an unreadable directory under its files: pattern', () => {
  const base = 'dist/gen';
  let projectDir: string;

  beforeAll(() => {
    projectDir = lockedProject(base, ['shipper']);
  });

  afterAll(() => {
    removeProject(projectDir, base);
  });

  it.each(['validate', 'build'])('vat skills %s', (verb) => {
    expect(refusalOf(['skills', verb], projectDir)).toEqual(STOPPED);
  });

  // This verb writes a document for a person, so its refusal is text on stderr.
  it('vat skill review, with no review', () => {
    const { status, stdout, stderr } = executeCli(binPath, ['skill', 'review', SHIPPER], { cwd: projectDir });
    expect({ status, stdout }).toEqual({ status: 2, stdout: '' });
    expect(stderr).toContain(`${base}/locked`);
  });

  it.each(['validate', 'verify'])('vat %s, unfinished', (verb) => {
    expect(refusalOf([verb], projectDir)).toEqual({ status: 2, refusal: 'RUN_INCOMPLETE' });
  });

  it('vat skills build, over project content too', () => {
    expect(inLockedProject('assets/gen', (root) => refusalOf(['skills', 'build'], root))).toEqual(STOPPED);
  });
});

describe.skipIf(CANNOT_DENY_READS)('an unreadable directory the skills of a project share', () => {
  const base = 'assets/gen';

  // The rule the pattern's case follows: this verb never judges a project it could not list.
  it('stops vat skills validate with no pattern over it', () => {
    const root = lockedProject(base, []);
    try {
      expect(refusalOf(['skills', 'validate'], root)).toEqual(STOPPED);
    } finally {
      removeProject(root, base);
    }
  });

  // Neither skill can be built, and each may rate it differently.
  it('is a vat audit finding of each skill that names it, at that skill\'s severity', () => {
    const root = lockedProject(base, ['shipper', 'neighbour'], { rated: { shipper: 'error' } });
    try {
      const { status, stdout } = runAuditCli(root);
      const report = parseYaml(stdout) as {
        findings: Array<{ code: string; severity: string; location?: string }>;
        data: { files: Array<{ path: string; summary: { errors: number; warnings: number } }> };
      };
      expect(report.findings.filter(({ code }) => code === UNREADABLE_CODE).map(({ severity, location }) => [severity, location]))
        .toEqual([['warning', `${base}/locked`], ['error', `${base}/locked`]]);
      expect(report.data.files.map(({ path, summary }) => [path, summary.errors])).toEqual([[NEIGHBOUR, 0], [SHIPPER, 1]]);
      expect(status).toBe(1);
    } finally {
      removeProject(root, base);
    }
  });
});
