/**
 * A named pipe where a command finds a file by itself is a file it cannot read: refused by name as the
 * input's, never waited on, and never taken for a valid or an absent one. A file the operator NAMES on
 * the command line may be a pipe (a shell's `<(...)` is one), and is read to its end.
 *
 * Each case runs the built command as a process of its own: a synchronous read blocked on a pipe
 * blocks its whole thread, so nothing inside a test worker could end it.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, lstatSync, openSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { commitAllAndPushMain, executeCliAndParseYaml, fakeHomeEnv, getBinPath, initGitRepoWithRemote, writeFileTree } from './test-common.js';
import { parseYamlOutput } from './test-helpers/index.js';

const binPath = getBinPath(import.meta.url);
const scratch = useScratchTmpdir('vat-named-pipe-input-');

/** How long a run may wait on its pipe before it is let go, to fail on what it reports. */
const RELEASE_AFTER_MS = 10_000;

const BUILD = ['claude', 'plugin', 'build'];
const PUBLISH = ['claude', 'marketplace', 'publish', '--dry-run'];
const PACKAGE_JSON = 'package.json';

/** A one-plugin marketplace project. */
function writeProject(): string {
  const root = safePath.join(scratch(), 'project');
  const built = 'dist/.claude/plugins/marketplaces/mp/.claude-plugin/marketplace.json';
  writeFileTree(root, {
    [PACKAGE_JSON]: '{"name":"t","version":"1.0.0"}',
    'vibe-agent-toolkit.config.yaml': `claude:
  marketplaces:
    mp:
      owner:
        name: Test Org
      publish:
        changelog: CHANGELOG.md
        readme: README.md
        license: ./LICENSE
      plugins:
        - name: p
          description: A plugin with only a manifest
          skills: []
`,
    'plugins/p/.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0"}',
    'plugins/p/hooks/README.md': '# Hooks\n',
    [built]: '{"name":"mp","owner":{"name":"Test Org"},"plugins":[{"name":"p","source":"./plugins/p","version":"1.0.0"}]}',
  });
  return root;
}

/** Commit `root` and push it to a remote of its own, with what publish reads. */
function pushToRemote(root: string): void {
  const remote = safePath.join(scratch(), 'remote.git');
  execFileSync(resolveExecutable('git'), ['init', '-q', '--bare', '-b', 'main', remote]);
  initGitRepoWithRemote(root, remote);
  commitAllAndPushMain(root);
}

/** Run `args` in `root` with `pipe` made a named pipe `written` is written to once, or nobody writes to, and return its exit code and document. */
async function runWithPipeAt(root: string, pipe: string, args: string[], written?: string): Promise<{ status: number | null; parsed: Record<string, unknown> }> {
  execFileSync(resolveExecutable('mkfifo'), [pipe]);
  // Opening it read-write never blocks and counts as a writer, so a run that waits on it is let go.
  const release = written === undefined ? setTimeout(() => closeSync(openSync(pipe, 'r+')), RELEASE_AFTER_MS) : undefined;
  // Waits for the run to open the pipe.
  const writer = written === undefined ? undefined : writeFile(pipe, written).catch(() => undefined);
  try {
    const { result, parsed } = await executeCliAndParseYaml(binPath, args, { cwd: root, env: fakeHomeEnv(scratch()) });
    return { status: result.status, parsed };
  } finally {
    clearTimeout(release);
    if (writer !== undefined) {
      // A run that never opened it leaves the writer waiting for a reader: this is one, and it never blocks.
      const reader = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
      await writer;
      closeSync(reader);
    }
  }
}

/** A plugin with one skill that needs Bash, and settings that deny it. */
function writePluginNeedingBash(): string {
  const root = safePath.join(scratch(), 'plugin');
  writeFileTree(root, {
    '.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0","description":"A plugin with one skill that needs Bash"}',
    'skills/run/SKILL.md': '---\nname: run\ndescription: Runs a build script when the user asks for a build\nallowed-tools: Bash\n---\n\n# Run\n',
  });
  return root;
}
const DENY_BASH = '{"permissions":{"deny":["Bash"]}}';

/** Expect the settings check to have met {@link DENY_BASH} in the plugin of {@link writePluginNeedingBash}. */
function expectBashConflict(document: Record<string, unknown>): void {
  const { files } = document['data'] as { files: Array<{ settings?: { conflicts: Array<{ detail: string }> } }> };
  expect(files.flatMap((file) => file.settings?.conflicts ?? []).map(({ detail }) => detail)).toEqual([expect.stringContaining('Tool "Bash"')]);
}

/** Whether `/dev/fd` is a link, as on Linux, where `/dev/fd/N` leads to a name such as `pipe:[7]` that is no path. */
const DEV_FD_IS_A_LINK = lstatSync('/dev/fd', { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** Expect `run` to have refused its input, reading none of it, with `named` in the message. */
function expectRefusedUnread({ status, parsed }: { status: number | null; parsed: Record<string, unknown> }, named: string): void {
  expect(status).toBe(2);
  expect(parsed).toMatchObject({ status: 'error', error: { code: 'INPUT_UNREADABLE', message: expect.stringContaining('EFTYPE') as string } });
  expect((parsed['error'] as { message: string }).message).toContain(named);
}

// mkfifo is POSIX-only.
describe.skipIf(process.platform === 'win32')('a named pipe where a command reads a file', () => {
  it.each<[command: string, file: string, args: string[]]>([
    ['plugin build', 'plugins/p/hooks/hooks.json', BUILD],
    ['plugin build', 'plugins/p/.mcp.json', BUILD],
    ['plugin build', 'plugins/p/.claude-plugin/plugin.json', BUILD],
    ['plugin build', PACKAGE_JSON, BUILD],
  ])('%s refuses %s', async (_command, file, args) => {
    const root = writeProject();
    const pipe = safePath.join(root, file);
    rmSync(pipe, { force: true });
    expectRefusedUnread(await runWithPipeAt(root, pipe, args), file);
  });

  it.each(['README.md', 'CHANGELOG.md', 'LICENSE'])('marketplace publish refuses %s', async (file) => {
    const root = writeProject();
    pushToRemote(root);
    const pipe = safePath.join(root, file);
    rmSync(pipe, { force: true });
    // The publish cases each need the files read before theirs.
    writeFileTree(root, Object.fromEntries(['README.md', 'CHANGELOG.md', 'LICENSE'].filter((name) => name !== file).map((name) => [name, '# Text\n\n## [Unreleased]\n\n- A change\n'])));

    expectRefusedUnread(await runWithPipeAt(root, pipe, PUBLISH), file);
  });

  it('doctor says it cannot tell whether the build is current, and why', async () => {
    const root = safePath.join(scratch(), 'source-tree');
    writeFileTree(root, { 'vibe-agent-toolkit.config.yaml': 'version: 1\n', 'packages/cli/README.md': '# CLI\n' });
    const { parsed } = await runWithPipeAt(root, safePath.join(root, 'packages/cli', PACKAGE_JSON), ['doctor', '--verbose']);
    expect(JSON.stringify(parsed)).toContain('packages/cli/package.json is unreadable: EFTYPE');
  });

  it('inventory reads a SKILL.md the operator names to its end', async () => {
    const root = safePath.join(scratch(), 'skill');
    writeFileTree(root, { 'README.md': '# Skill\n' });
    const pipe = safePath.join(root, 'SKILL.md');
    const { status, parsed } = await runWithPipeAt(root, pipe, ['inventory', pipe], '---\nname: from-the-pipe\ndescription: Piped.\n---\n\n# Piped\n');
    expect(status).toBe(0);
    expect(JSON.stringify(parsed)).toContain('from-the-pipe');
  });

  it('audit --settings reads one to its end, once, and checks the plugin against it', async () => {
    const root = writePluginNeedingBash();
    const pipe = safePath.join(scratch(), 'settings');

    const { parsed } = await runWithPipeAt(root, pipe, ['audit', root, '--compat', '--settings', pipe], DENY_BASH);

    expectBashConflict(parsed);
  });

  it.skipIf(!DEV_FD_IS_A_LINK)('audit --settings reads what a shell gives it as <(...)', () => {
    const root = writePluginNeedingBash();
    const script = '"$0" "$1" audit "$2" --compat --settings <(printf %s "$3")';
    const { stdout } = spawnSync(resolveExecutable('bash'), ['-c', script, process.execPath, binPath, root, DENY_BASH], { cwd: root, encoding: 'utf-8', env: { ...process.env, ...fakeHomeEnv(scratch()) } });
    expectBashConflict(parseYamlOutput(stdout) as Record<string, unknown>);
  });

  it('inventory of a SKILL.md that links to a device says so once', async ({ skip }) => {
    const root = safePath.join(scratch(), 'linked-skill');
    writeFileTree(root, { 'README.md': '# Skill\n' });
    const skillMd = safePath.join(root, 'SKILL.md');
    createSymlink(symlinkCapability() ?? skip(), '/dev/null', skillMd, 'file');
    // Listed by git, the link is one more file the crawl reads.
    execFileSync(resolveExecutable('git'), ['init', '-q', root]);
    execFileSync(resolveExecutable('git'), ['-C', root, 'add', '-A']);

    const { parsed } = await executeCliAndParseYaml(binPath, ['inventory', skillMd], { cwd: root, env: fakeHomeEnv(scratch()) });

    const { inventory } = parsed['data'] as { inventory: { parseErrors: unknown[] } };
    expect(inventory.parseErrors).toEqual([{ path: skillMd, message: expect.stringContaining('EFTYPE') as string, unreadable: true }]);
  });

  it('corpus scan reads one to its end and scans what it names', async () => {
    const root = safePath.join(scratch(), 'corpus');
    writeFileTree(root, { 'plugin/.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0","description":"A plugin with only a manifest"}' });
    const seed = JSON.stringify({ plugins: [{ source: safePath.join(root, 'plugin'), name: 'from-the-pipe', bucket: 'community', confidence: 'listed', maturity: 'example' }] });

    const { status, parsed } = await runWithPipeAt(root, safePath.join(root, 'seed'), ['corpus', 'scan', 'seed', '--out', 'runs'], seed);

    expect(status).toBe(0);
    expect(JSON.stringify(parsed)).toContain('from-the-pipe');
  });

  it.for<[what: string, link: (pipe: string) => string | undefined]>([
    ['that is one', () => undefined],
    ['that links to one outside the package', (pipe) => pipe],
    ['that links to a device', () => '/dev/null'],
  ])('plugin install refuses the package.json of a directory %s, installing nothing', async ([, link], { skip }) => {
    const dir = safePath.join(scratch(), 'package');
    writeFileTree(dir, { 'README.md': '# A package\n' });
    const manifest = safePath.join(dir, PACKAGE_JSON);
    const outside = safePath.join(scratch(), 'outside');
    const target = link(outside);
    if (target !== undefined) createSymlink(symlinkCapability() ?? skip(), target, manifest, 'file');

    const run = await runWithPipeAt(dir, target === undefined ? manifest : outside, ['claude', 'plugin', 'install', dir]);

    expectRefusedUnread(run, PACKAGE_JSON);
  });
});
