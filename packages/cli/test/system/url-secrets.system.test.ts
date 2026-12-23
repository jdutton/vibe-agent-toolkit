/**
 * A URL with a login or a signed query, given to the commands that take one and to those that do
 * not: the secret reaches git, and nothing a run prints, names or leaves behind.
 *
 * git's own `insteadOf` sends the URL to a repository on this disk, and matches it as git was given
 * it, so a clone or a push that works proves git had the login. Nothing leaves the machine.
 */

import { chmodSync, type Dirent, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { delimiter } from 'node:path';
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
  getWrapperPath,
  initGitRepoWithRemote,
  writeFileTree,
} from './test-common.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test, and every `vat`
// child it spawns inherits them, so neither the run nor a mutation of its cleanup can reach the real temp dir.
const scratch = useScratchTmpdir('vat-scratch-url-secrets-');
const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-url-secrets-');

const binPath = getBinPath(import.meta.url);
const SECRET = /s3cret|s3user|more@/;
const SHOWN = 'https://host.invalid/team/repo.git';
const WITH_LOGIN = 'https://s3user:s3cret@host.invalid/team/repo.git';
/** A URL git clones whose query holds a token, and as VAT shows it. */
const QUERIED = 'https://s3user:s3cret@host.invalid/get?token=s3cret&file=repo.git';
const QUERIED_SHOWN = 'https://host.invalid/get?***';
const SIGNED = 'https://s3user:s3cret@host.invalid/a.zip?sig=s3cret';
const RUN = ['skill', 'test', 'run', '--dry-run'];

const EVALS = JSON.stringify({ skill_name: 'repo', evals: [{ id: 1, prompt: 'Say hello.', expected_output: 'hello', expectations: ['Says hello.'] }] });

/**
 * A `claude` for the checks a dry run makes before it stops: a version, the flags a run passes, and
 * its login state. The machine may have none. A batch file on Windows, as npm installs it.
 */
const CLAUDE = `#!/usr/bin/env node
const asked = process.argv[2];
if (asked === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
else if (asked === '--help') console.log('--plugin-dir --setting-sources --output-format --permission-mode --max-budget-usd --no-session-persistence');
else console.log('2.0.0 (stand-in)');
`;

/** The bare repository {@link WITH_LOGIN} is sent to, and the directory each run works in. */
let bare: string;
let work: string;
/** A `PATH` whose `claude` is {@link CLAUDE}. */
let pathWithClaude: string;

beforeAll(() => {
  bare = createTempDir();
  const source = createTempDir();
  work = createTempDir();
  runGitOrThrow(['init', '-q', '--bare', '--initial-branch=main'], { cwd: bare });
  initGitRepoWithRemote(source, bare);
  writeFileTree(work, { 'x/SKILL.md': createSkillMarkdown('x'), 'x/evals/evals.json': EVALS });
  writeFileTree(source, { 'SKILL.md': createSkillMarkdown('repo'), 'evals/evals.json': EVALS });
  commitAllAndPushMain(source);
  const bin = createTempDir();
  writeFileTree(bin, { claude: CLAUDE, 'claude.cmd': '@node "%~dp0claude" %*\r\n' });
  chmodSync(safePath.join(bin, 'claude'), 0o755);
  pathWithClaude = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;
});
afterAll(cleanupTempDirs);

async function vat(args: readonly string[], cwd = work, { entry = binPath, env = {} }: { entry?: string; env?: Record<string, string> } = {}): Promise<{ status: number | null; stdout: string; stderr: string; said: string }> {
  const { status, stdout, stderr } = await executeCli(entry, [...args], {
    cwd,
    env: {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(bare).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: WITH_LOGIN,
      GIT_CONFIG_KEY_1: `url.${pathToFileURL(bare).href}.insteadOf`,
      GIT_CONFIG_VALUE_1: QUERIED,
      ...env,
    },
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
    const run = await vat([...RUN, '--keep', `url:${WITH_LOGIN}`], work, { env: { PATH: pathWithClaude } });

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

  it('vat audit --debug keeps a clone that holds neither its login nor its query', async () => {
    const run = await vat(['audit', '--debug', QUERIED]);

    expect(run.stderr).toContain('temp dir preserved');
    expect(run.said).not.toMatch(SECRET);
    expect(holdingSecret(scratch())).toEqual([]);
    const clone = readdirSync(scratch()).find((name) => name.startsWith('vat-audit-'));
    expect(readFileSync(safePath.join(scratch(), clone ?? '', '.git', 'config'), 'utf-8')).toContain(QUERIED_SHOWN);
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

    const dry = await vat(['claude', 'marketplace', 'publish', '--dry-run'], project);
    expect(dry.status, dry.said).toBe(0);
    expect(dry.said).toContain(`[dry-run] Would publish to ${SHOWN}/out`);
    expect(dry.said).not.toMatch(SECRET);

    const run = await vat(['claude', 'marketplace', 'publish'], project);

    expect(run.status, run.said).toBe(0);
    expect(run.said).toContain(`Pushed to ${SHOWN} branch out`);
    expect(run.said).not.toMatch(SECRET);
    const committed = runGitOrThrow(['log', '--format=%B', 'out'], { cwd: bare });
    expect(committed).toContain(`Source: ${SHOWN}`);
    expect(committed).not.toMatch(SECRET);
  });
});

// One run for each way a refusal leaves the process. What each spelling of a URL becomes is
// `hideTypedUrlSecrets`'s own test.
describe('a url with a login or a signature, where the argument is a mistake (system)', () => {
  const HASHED = 'https://s3user:s3cret#more@host.invalid/team/repo.git';
  const NOT_SHOWN = '(a url that may hold a login, so it is not shown)';

  it.each<[string, readonly string[], readonly string[]]>([
    [
      'the report, the debug log and the stack of --debug',
      ['resources', 'validate', SIGNED, '--debug'],
      ['[DEBUG] Path argument provided: https://host.invalid/a.zip?***', 'Path does not exist: ', 'CommandRefusalError: '],
    ],
    ['the refusal of a mistyped flag', ['skill', 'test', 'run', './x', `--wiht=dep=url:${SIGNED}`], ["unknown option '--wiht=dep=url:https://host.invalid/a.zip?***'"]],
    ['the refusal of a verb that prints prose', ['skill', 'review', SIGNED], ['Path does not exist: ']],
  ])('%s: it is not there', async (_what, args, said) => {
    const run = await vat(args);

    expect(run.status, run.said).toBe(2);
    for (const part of said) expect(run.said).toContain(part);
    expect(run.said).not.toMatch(SECRET);
    expect(holdingSecret(scratch())).toEqual([]);
  });

  it('the arguments VAT_DEBUG lists, and the path a url with a # in its password became: it is not there', async () => {
    const run = await vat([...RUN, `path:${HASHED}`], work, { entry: getWrapperPath(import.meta.url), env: { VAT_DEBUG: '1' } });

    expect(run.status, run.said).toBe(2);
    expect(run.stderr).toContain(`[vat debug] Args: ${RUN.join(' ')} path:${NOT_SHOWN}`);
    expect(refusalOf(run.stdout)).toMatch(/^Could not read the skill source at .*may hold a login/);
    expect(run.said).not.toMatch(SECRET);
  });
});
