/**
 * Whether the user asked npm for a package, read off where npm put it: made-up global prefixes laid out
 * as npm lays them out. A real `npm install -g` is `npm-global-install-hook.system.test.ts` in `cli`.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { isAskedOfNpm } from '../../src/install/npm-placement.js';

const { create, cleanupAll } = tempDirTracker('npm-placement-');
afterAll(cleanupAll);

const TOOLKIT_PLUGIN = '@vibe-agent-toolkit/vat-development-agents';

let prefix: string;
beforeEach(() => {
  prefix = create();
});

/** Make a directory at `parts` beneath the prefix. */
function directory(...parts: string[]): string {
  const dir = safePath.join(prefix, ...parts);
  mkdirSyncReal(dir, { recursive: true });
  return dir;
}

describe.each([['POSIX', ['lib', 'node_modules']], ['Windows', ['node_modules']]])('isAskedOfNpm, in the global folder of %s', (_host, modules) => {
  it.each([
    ['a package', '@acme/tools', ['tools'], true],
    ['a package in a scope', '@acme/tools', ['@acme', 'tools'], true],
    ['a package under an alias in a scope', '@acme/tools', ['@mine', 'other'], true],
    ['a dependency', '@acme/tools', ['other', 'node_modules', 'tools'], false],
    ['a dependency in a scope', '@acme/tools', ['other', 'node_modules', '@acme', 'tools'], false],
    ['the toolkit\'s own plugin, which the toolkit brings', TOOLKIT_PLUGIN, ['vibe-agent-toolkit', 'node_modules', TOOLKIT_PLUGIN], true],
    ['another package the toolkit brings', '@acme/tools', ['vibe-agent-toolkit', 'node_modules', '@acme', 'tools'], false],
    ['the toolkit\'s own plugin, which another package brings', TOOLKIT_PLUGIN, ['other', 'node_modules', TOOLKIT_PLUGIN], false],
  ])('%s: %s at %j is %s', (_what, name, place, asked) => {
    expect(isAskedOfNpm({ prefix, name, directory: directory(...modules, ...place) })).toBe(asked);
  });
});

describe('isAskedOfNpm, of a directory npm links into place', () => {
  const MODULES = ['lib', 'node_modules'] as const;
  const asked = (own: string): boolean => isAskedOfNpm({ prefix, name: '@acme/tools', directory: own });

  it.for([
    ['its own name', ['@acme', 'tools']],
    ['an alias', ['mine']],
    ['an alias in a scope', ['@mine', 'tools']],
  ] as const)('under %s is asked for', ([, place], { skip }) => {
    const cap = symlinkCapability() ?? skip();
    const own = directory('src', 'tools');
    directory(...MODULES, ...place.slice(0, -1));
    expect(asked(own)).toBe(false);

    createSymlink(cap, own, safePath.join(prefix, ...MODULES, ...place), 'dir');
    expect(asked(own)).toBe(true);
  });

  it('is found beside a link the system will not follow', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const own = directory('src', 'tools');
    directory(...MODULES);
    const loop = safePath.join(prefix, ...MODULES, 'a-loop');
    createSymlink(cap, loop, loop, 'dir');
    expect(asked(own)).toBe(false);

    createSymlink(cap, own, safePath.join(prefix, ...MODULES, 'mine'), 'dir');
    expect(asked(own)).toBe(true);
  });
});
