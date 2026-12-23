/**
 * Every plugin's name is checked against the directories of `plugins/`, and those are one fact of the
 * run: the build lists them once however many plugins and marketplaces it builds.
 */

import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { installFaultFs } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { runClaudePluginBuild } from '../../src/commands/claude/plugin/build.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';
import { silentLogger } from '../test-helpers.js';

const scratch = useScratchTmpdir('plugin-build-one-listing-');

/** A project of `names`, the first plugin in one marketplace and the rest in another, each in the directory `dirs` gives it, or its own name. Not a git repository. */
function writeProject(names: readonly [string, ...string[]], dirs: Readonly<Record<string, string>> = {}): string {
  const root = safePath.join(scratch(), 'project');
  const plugin = (name: string): string => `        - name: ${name}\n          description: A plugin with only a manifest\n          skills: []\n`;
  const marketplace = (name: string, plugins: readonly string[]): string =>
    `    ${name}:\n      owner:\n        name: Test Org\n      plugins:\n${plugins.map((each) => plugin(each)).join('')}`;
  mkdirSyncReal(root, { recursive: true });
  writeFileSync(safePath.join(root, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }));
  writeFileSync(
    safePath.join(root, 'vibe-agent-toolkit.config.yaml'),
    `claude:\n  marketplaces:\n${marketplace('one', names.slice(0, 1))}${marketplace('two', names.slice(1))}`,
  );
  for (const name of names) {
    const manifestDir = safePath.join(root, 'plugins', dirs[name] ?? name, '.claude-plugin');
    mkdirSyncReal(manifestDir, { recursive: true });
    writeFileSync(safePath.join(manifestDir, 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
  return root;
}

describe('claude plugin build: the listing of plugins/', () => {
  it('is made once for three plugins in two marketplaces', async () => {
    const root = writeProject(['a', 'b', 'c']);
    const session = installFaultFs({ within: safePath.join(root, 'plugins') });
    let built;
    try {
      built = await runClaudePluginBuild(root, { logger: silentLogger, runOutputs: [] });
      await session.settled();
    } finally {
      session.restore();
    }

    expect(built.flatMap(({ plugins }) => plugins.map(({ pluginName }) => pluginName))).toEqual(['a', 'b', 'c']);
    // By promise: the project's own crawl, which lists every directory, does so synchronously.
    const listings = session.calls.filter(({ op, api, path }) => op === 'readdir' && api === 'promise' && safePath.relative(safePath.join(root, 'plugins'), path) === '');
    expect(listings).toHaveLength(1);
  });

  // A disk that ignores case finds the directory all the same, and the build would ship what Linux could not.
  it('refuses a plugin whose directory is spelled in another case', async () => {
    const root = writeProject(['foo-bar', 'b'], { 'foo-bar': 'Foo-Bar' });
    await expect(runClaudePluginBuild(root, { logger: silentLogger, runOutputs: [] })).rejects.toMatchObject({ refusal: 'CONFIG_INVALID', message: expect.stringContaining('plugins/Foo-Bar/') as string });
  });
});
