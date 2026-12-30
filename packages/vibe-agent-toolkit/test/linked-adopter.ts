/** A repository outside this workspace that links this package, as an adopter's does, and what it imports to test its maps. */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, resolveFromImportMeta, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll } from 'vitest';

import type * as Testing from '../src/testing.js';

export const PACKAGE = resolveFromImportMeta(import.meta.url, '..');
const linking = symlinkCapability();
/** Whether this machine lets a test make a link. */
export const CAN_LINK = linking !== null;

interface Adopter {
  /** What `vibe-agent-toolkit/testing` gives the adopter, from the build. */
  readonly testing: typeof Testing;
  readonly urlOf: (path: string) => URL;
  readonly remove: () => void;
}

/** @param files - By path */
async function link(files: Readonly<Record<string, string>>): Promise<Adopter> {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-testing-'));
  mkdirSyncReal(safePath.join(root, 'node_modules'));
  for (const [name, text] of Object.entries({ '.gitignore': 'node_modules\n', ...files })) {
    const path = safePath.join(root, name);
    mkdirSyncReal(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  spawnSync(gitExecutable(), ['init', '-q', root], { stdio: 'ignore' });
  if (linking === null) throw new Error('This machine makes no links: skip the suite by `CAN_LINK`');
  createSymlink(linking, PACKAGE, safePath.join(root, 'node_modules/vibe-agent-toolkit'), 'junction');
  const require = createRequire(safePath.join(root, 'package.json'));
  return {
    testing: await import(pathToFileURL(require.resolve('vibe-agent-toolkit/testing')).href) as typeof Testing,
    urlOf: (path) => pathToFileURL(safePath.join(root, path)),
    remove: () => { rmSync(root, { recursive: true, force: true }); },
  };
}

/**
 * One adopter for the tests of a file, made before them and removed after.
 *
 * @returns What gives it, in a test of a suite that `CAN_LINK` does not skip
 */
export function linkedAdopter(files: Readonly<Record<string, string>>): () => Adopter {
  let adopter: Adopter | undefined;
  beforeAll(async () => { if (CAN_LINK) adopter = await link(files); });
  afterAll(() => { adopter?.remove(); });
  return () => {
    if (adopter === undefined) throw new Error('This machine makes no links: skip the suite by `CAN_LINK`');
    return adopter;
  };
}
