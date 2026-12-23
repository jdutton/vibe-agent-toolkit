/**
 * A URL with a login or a signed query, given to the commands that take one and to those that do
 * not: the secret reaches git, and nothing a run prints, names or leaves behind.
 *
 * git's own `insteadOf` sends the URL to a repository on this disk, and matches it as git was given
 * it, so a clone or a push that works proves git had the login. Nothing leaves the machine.
 */

import { type Dirent, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as yaml from 'yaml';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import {
  commitAllAndPushMain,
  createSkillMarkdown,
  createTempDirTracker,
  executeCli,
  getBinPath,
  initGitRepoWithRemote,
  writeFileTree,
} from './test-common.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test, and every `vat`
// child it spawns inherits them, so neither the run nor a mutation of its cleanup can reach the real temp dir.
const scratch = useScratchTmpdir('vat-scratch-url-secrets-');
const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-url-secrets-');

const binPath = getBinPath(import.meta.url);
const SECRET = /s3cret|s3user/;
const SHOWN = 'https://host.invalid/team/repo.git';
const WITH_LOGIN = 'https://s3user:s3cret@host.invalid/team/repo.git';
const SIGNED = 'https://s3user:s3cret@host.invalid/a.zip?sig=s3cret';
const RUN = ['skill', 'test', 'run', '--dry-run'];

const EVALS = JSON.stringify({ skill_name: 'repo', evals: [{ id: 1, prompt: 'Say hello.', expected_output: 'hello', expectations: ['Says hello.'] }] });

/** The bare repository {@link WITH_LOGIN} is sent to, and the directory each run works in. */
let bare: string;
let work: string;

beforeAll(() => {
  bare = createTempDir();
  const source = createTempDir();
  work = createTempDir();
  runGitOrThrow(['init', '-q', '--bare', '--initial-branch=main'], { cwd: bare });
  initGitRepoWithRemote(source, bare);
  writeFileTree(work, { 'x/SKILL.md': createSkillMarkdown('x'), 'x/evals/evals.json': EVALS });
  writeFileTree(source, { 'SKILL.md': createSkillMarkdown('repo'), 'evals/evals.json': EVALS });
  commitAllAndPushMain(source);
});
afterAll(cleanupTempDirs);

async function vat(args: readonly string[], cwd = work): Promise<{ status: number | null; stdout: string; stderr: string; said: string }> {
  const { status, stdout, stderr } = await executeCli(binPath, [...args], {
    cwd,
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${pathToFileURL(bare).href}.insteadOf`, GIT_CONFIG_VALUE_0: WITH_LOGIN },
  });
  return { status, stdout, stderr, said: stdout + stderr };
}

/** The published refusal's message. */
const refusalOf = (stdout: string): string => (yaml.parse(stdout) as { error: { message: string } }).error.message;

/** What an entry holds: a link's text, a file's bytes, nothing for a directory. */
function heldBy(entry: Dirent, path: string): string {
  if (entry.isSymbolicLink()) return readlinkSync(path);
  return entry.isFile() ? readFileSync(path, 'latin1') : '';
}

/** The entries under `root` whose name or content holds the secret. */
function holdingSecret(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = safePath.join(entry.parentPath, entry.name);
    return SECRET.test(entry.name) || SECRET.test(heldBy(entry, path)) ? [path] : [];
  });
}

describe('a url with a login, where a url is taken (system)', () => {
  it('vat skill test run names the skill, its harness directory and its records without it', async () => {
    const run = await vat([...RUN, '--keep', `url:${WITH_LOGIN}`]);

    expect(run.status, run.stderr).toBe(0);
    expect((yaml.parse(run.stdout) as { data: { skill: string } }).data.skill).toBe(`url:${SHOWN}`);
    expect(run.said).not.toMatch(SECRET);
    expect(readdirSync(safePath.join(scratch(), 'vat-skill-test'))).toHaveLength(1);
    expect(holdingSecret(scratch())).toEqual([]);

    // A second run finds the directory the first one kept, whatever the login.
    const again = await vat([...RUN, '--keep', `url:${SHOWN.replace('host', 'other@host')}`]);
    expect(again.said).toContain('Clone failed');
    expect(readdirSync(safePath.join(scratch(), 'vat-skill-test'))).toHaveLength(1);
  });

  it('vat audit records the url without it', async () => {
    const run = await vat(['audit', WITH_LOGIN]);

    expect(run.status, run.stderr).toBe(0);
    expect((yaml.parse(run.stdout) as { data: { provenance: { url: string } } }).data.provenance.url).toBe(SHOWN);
    expect(run.stderr).toContain(`Audited: ${SHOWN} @ HEAD`);
    expect(run.said).not.toMatch(SECRET);
  });

  it('vat audit --debug keeps a clone whose git config does not hold it', async () => {
    const run = await vat(['audit', '--debug', WITH_LOGIN]);

    expect(run.stderr).toContain('temp dir preserved');
    expect(run.said).not.toMatch(SECRET);
    expect(holdingSecret(scratch())).toEqual([]);
    const clone = readdirSync(scratch()).find((name) => name.startsWith('vat-audit-'));
    expect(readFileSync(safePath.join(scratch(), clone ?? '', '.git', 'config'), 'utf-8')).toContain(SHOWN);
  });

  it('vat corpus scan prints and writes each source without it', async () => {
    const meta = { bucket: 'official', confidence: 'first-party', maturity: 'production' };
    const plugins = [WITH_LOGIN, SIGNED.replace('https', 'HTTPS')].map((source, index) => ({ source, name: `p${index.toString()}`, ...meta }));
    writeFileTree(work, { 'seed.yaml': yaml.stringify({ plugins }), 'twice.yaml': yaml.stringify({ plugins: [plugins[1], { ...plugins[1], name: 'q' }] }) });
    const out = createTempDir();

    const run = await vat(['corpus', 'scan', 'seed.yaml', '--out', out]);
    expect(run.said).toContain(`[p0] auditing ${SHOWN}`);
    expect(run.said).toContain('[p0] audit=findings');
    expect(run.said).not.toMatch(SECRET);
    expect(holdingSecret(out)).toEqual([]);

    writeFileTree(work, { 'page.yaml': yaml.stringify({ plugins: [{ ...plugins[1], source: 'https://s3cret@host.invalid/page?sig=s3cret' }] }) });
    const page = await vat(['corpus', 'scan', 'page.yaml', '--out', out]);
    expect(refusalOf(page.stdout)).toContain('https://host.invalid/page?***');
    expect(page.said).not.toMatch(SECRET);

    const twice = await vat(['corpus', 'scan', 'twice.yaml', '--out', out]);
    expect(twice.said).toContain('duplicate source: HTTPS://host.invalid/a.zip?***');
    expect(twice.said).not.toMatch(SECRET);
  });

  it('vat claude marketplace publish pushes with it, and leaves it out of what it prints and commits', async () => {
    const project = createTempDir();
    writeFileTree(project, {
      'package.json': '{"name":"p","version":"1.0.0"}',
      'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n- One.\n',
      'README.md': '# M\n',
      'vibe-agent-toolkit.config.yaml': yaml.stringify({
        claude: { marketplaces: { mp: {
          owner: { name: 'O' },
          publish: { branch: 'out', remote: WITH_LOGIN, sourceRepo: WITH_LOGIN, changelog: 'CHANGELOG.md', readme: 'README.md', license: 'mit' },
          plugins: [{ name: 'pl', skills: '*' }],
        } } },
      }),
      'dist/.claude/plugins/marketplaces/mp/.claude-plugin/marketplace.json': '{"name":"mp","owner":{"name":"O"},"plugins":[{"name":"pl","source":"./plugins/pl"}]}',
      'dist/.claude/plugins/marketplaces/mp/plugins/pl/.claude-plugin/plugin.json': '{"name":"pl","version":"1.0.0"}',
    });

    const run = await vat(['claude', 'marketplace', 'publish'], project);

    expect(run.status, run.said).toBe(0);
    expect(run.said).toContain(`Pushed to ${SHOWN} branch out`);
    expect(run.said).not.toMatch(SECRET);
    const committed = runGitOrThrow(['log', '--format=%B', 'out'], { cwd: bare });
    expect(committed).toContain(`Source: ${SHOWN}`);
    expect(committed).not.toMatch(SECRET);
  });
});

describe('a url with a login or a signature, where the argument is a mistake (system)', () => {
  it.each([
    ['a --with that names no kind', [...RUN, './x', '--with', `dep=${SIGNED}`]],
    ['a --with that names no companion', [...RUN, './x', '--with', `url:${SIGNED}`]],
    ['a --with that names a url as a path', [...RUN, './x', '--with', `dep=path:${SIGNED}`]],
    ['a --with that names a url by its config spelling', [...RUN, './x', '--with', `dep=url=${SIGNED}`]],
    ['a skill that names no kind', [...RUN, SIGNED]],
    ['a skill that names a url as a path', [...RUN, `path:${SIGNED}`]],
    ['a skill whose archive has no digest', [...RUN, `url:${SIGNED}`]],
    ['a mistyped flag', ['skill', 'test', 'run', './x', `--wiht=dep=url:${SIGNED}`]],
    ['audit of a page', ['audit', SIGNED]],
    ['audit of a url whose scheme is in capitals', ['audit', SIGNED.replace('https', 'HTTPS')]],
    ['audit of a url whose login cannot be placed', ['audit', 'https://s3user:s3cret#more@host.invalid/team/repo.git']],
    ['corpus scan', ['corpus', 'scan', SIGNED, '--out', 'out']],
    ['skills list', ['skills', 'list', SIGNED]],
    ['skills install', ['skills', 'install', SIGNED]],
    ['skills validate', ['skills', 'validate', SIGNED]],
    ['skill review', ['skill', 'review', SIGNED]],
    ['resources validate', ['resources', 'validate', SIGNED]],
    ['inventory', ['inventory', SIGNED]],
    ['build', ['build', SIGNED]],
    ['claude plugin install', ['claude', 'plugin', 'install', SIGNED]],
    ['claude plugin uninstall', ['claude', 'plugin', 'uninstall', SIGNED]],
    ['claude org skills install', ['claude', 'org', 'skills', 'install', SIGNED]],
  ])('%s: the refusal does not hold it', async (_what, args) => {
    const run = await vat(args);

    expect(run.status, run.said).toBe(2);
    expect(run.said).not.toMatch(SECRET);
    expect(holdingSecret(scratch())).toEqual([]);
  });
});
