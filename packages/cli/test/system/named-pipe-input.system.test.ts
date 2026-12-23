/**
 * A named pipe where a command finds a file by itself is a file it cannot read: refused by name as the
 * input's, never waited on, and never taken for a valid or an absent one. A file the operator NAMES on
 * the command line may be a pipe (a shell's `<(...)` is one), and is read to its end.
 *
 * Each case runs the built command as a process of its own: a synchronous read blocked on a pipe
 * blocks its whole thread, so nothing inside a test worker could end it.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, openSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { commitAllAndPushMain, executeCliAndParseYaml, fakeHomeEnv, getBinPath, initGitRepoWithRemote, writeFileTree } from './test-common.js';

const binPath = getBinPath(import.meta.url);
const scratch = useScratchTmpdir('vat-named-pipe-input-');

/** How long a run may wait on its pipe before it is let go, to fail on what it reports. */
const RELEASE_AFTER_MS = 10_000;

const BUILD = ['claude', 'plugin', 'build'];
const PUBLISH = ['claude', 'marketplace', 'publish', '--dry-run'];
const PACKAGE_JSON = 'package.json';

/** A one-plugin marketplace project, committed and pushed to a remote of its own, with what publish reads. */
function writeProject(): string {
  const root = safePath.join(scratch(), 'project');
  const remote = safePath.join(scratch(), 'remote.git');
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
  execFileSync(resolveExecutable('git'), ['init', '-q', '--bare', '-b', 'main', remote]);
  initGitRepoWithRemote(root, remote);
  commitAllAndPushMain(root);
  return root;
}

/** Run `args` in `root` with `pipe` made a named pipe `written` is written to once, or nobody writes to, and return its exit code and document. */
async function runWithPipeAt(root: string, pipe: string, args: string[], written?: string): Promise<{ status: number | null; parsed: Record<string, unknown> }> {
  execFileSync(resolveExecutable('mkfifo'), [pipe]);
  // Opening it read-write never blocks and counts as a writer, so a run that waits on it is let go.
  const release = setTimeout(() => closeSync(openSync(pipe, 'r+')), RELEASE_AFTER_MS);
  // Waits for the run to open the pipe. A run that never reads it leaves the write to fail once released.
  const writer = written === undefined ? undefined : writeFile(pipe, written).catch(() => undefined);
  try {
    const { result, parsed } = await executeCliAndParseYaml(binPath, args, { cwd: root, env: fakeHomeEnv(scratch()) });
    return { status: result.status, parsed };
  } finally {
    await writer;
    clearTimeout(release);
  }
}

// mkfifo is POSIX-only.
describe.skipIf(process.platform === 'win32')('a named pipe where a command reads a file', () => {
  it.each<[command: string, file: string, args: string[]]>([
    ['plugin build', 'plugins/p/hooks/hooks.json', BUILD],
    ['plugin build', 'plugins/p/.mcp.json', BUILD],
    ['plugin build', 'plugins/p/.claude-plugin/plugin.json', BUILD],
    ['plugin build', PACKAGE_JSON, BUILD],
    ['marketplace publish', 'README.md', PUBLISH],
    ['marketplace publish', 'CHANGELOG.md', PUBLISH],
    ['marketplace publish', 'LICENSE', PUBLISH],
  ])('%s refuses %s', async (_command, file, args) => {
    const root = writeProject();
    const pipe = safePath.join(root, file);
    rmSync(pipe, { force: true });
    // The publish cases each need the files read before theirs.
    writeFileTree(root, Object.fromEntries(['README.md', 'CHANGELOG.md', 'LICENSE'].filter((name) => name !== file).map((name) => [name, '# Text\n\n## [Unreleased]\n\n- A change\n'])));

    const { status, parsed } = await runWithPipeAt(root, pipe, args);

    expect(status).toBe(2);
    expect(parsed).toMatchObject({ status: 'error', error: { code: 'INPUT_UNREADABLE', message: expect.stringContaining('EFTYPE') as string } });
    expect((parsed['error'] as { message: string }).message).toContain(file);
  });

  it('audit --settings reads one to its end, once, and checks the plugin against it', async () => {
    const root = safePath.join(scratch(), 'plugin');
    writeFileTree(root, {
      '.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0","description":"A plugin with one skill that needs Bash"}',
      'skills/run/SKILL.md': '---\nname: run\ndescription: Runs a build script when the user asks for a build\nallowed-tools: Bash\n---\n\n# Run\n',
    });
    const pipe = safePath.join(scratch(), 'settings');

    const { parsed } = await runWithPipeAt(root, pipe, ['audit', root, '--compat', '--settings', pipe], '{"permissions":{"deny":["Bash"]}}');

    const { files } = parsed['data'] as { files: Array<{ settings?: { conflicts: Array<{ detail: string }> } }> };
    expect(files.flatMap((file) => file.settings?.conflicts ?? []).map(({ detail }) => detail)).toEqual([expect.stringContaining('Tool "Bash"')]);
  });

  it('corpus scan reads one to its end and scans what it names', async () => {
    const root = safePath.join(scratch(), 'corpus');
    writeFileTree(root, { 'plugin/.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0","description":"A plugin with only a manifest"}' });
    const seed = JSON.stringify({ plugins: [{ source: safePath.join(root, 'plugin'), name: 'from-the-pipe', bucket: 'community', confidence: 'listed', maturity: 'example' }] });

    const { status, parsed } = await runWithPipeAt(root, safePath.join(root, 'seed'), ['corpus', 'scan', 'seed', '--out', 'runs'], seed);

    expect(status).toBe(0);
    expect(JSON.stringify(parsed)).toContain('from-the-pipe');
  });

  it('plugin install refuses the package.json of a directory, installing nothing', async () => {
    const dir = safePath.join(scratch(), 'package');
    writeFileTree(dir, { 'README.md': '# A package\n' });

    const { status, parsed } = await runWithPipeAt(dir, safePath.join(dir, PACKAGE_JSON), ['claude', 'plugin', 'install', dir]);

    expect(status).toBe(2);
    expect(parsed).toMatchObject({ status: 'error', error: { code: 'INPUT_UNREADABLE', message: expect.stringContaining('EFTYPE') as string } });
  });
});
