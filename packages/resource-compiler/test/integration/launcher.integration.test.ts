/**
 * `vat-compile-resources` on an install that lost a module ends with 2, an error, never with Node's 1, findings.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

const PACKAGE = safePath.resolve(import.meta.dirname, '../..');
const capability = symlinkCapability();
const scratch = tempDirTracker('compiler-launcher-');
afterEach(() => scratch.cleanupAll());

describe('the vat-compile-resources launcher', () => {
  it('ends with 2 and names the module the install lost', ({ skip }) => {
    if (capability === null) return skip();
    // The launcher and the one package it needs before anything else; its own built code is what is missing.
    const install = scratch.create();
    for (const directory of ['bin', 'node_modules/@vibe-agent-toolkit']) mkdirSyncReal(safePath.join(install, directory), { recursive: true });
    for (const file of ['package.json', 'bin/vat-compile-resources']) copyFileSync(safePath.join(PACKAGE, file), safePath.join(install, file));
    const schema = '@vibe-agent-toolkit/schema';
    createSymlink(capability, safePath.join(PACKAGE, 'node_modules', schema), safePath.join(install, 'node_modules', schema), 'junction');

    const result = spawnSync(NODE_EXECUTABLE, [safePath.join(install, 'bin/vat-compile-resources'), '--version'], { encoding: 'utf-8', cwd: install });

    expect(result.stderr).toContain('ERR_MODULE_NOT_FOUND');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(2);
  });
});
