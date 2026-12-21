/**
 * `gitLinksCheckedOutAsFiles` against a real index: every spelling git reads as
 * a false `core.symlinks` turns the read on, and the index is read under the
 * listed root alone. A link is staged with `update-index --cacheinfo`, so the
 * suite needs no symlink support and runs on Windows too.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { gitLinksCheckedOutAsFiles } from '../../src/io/git/git-index-links.js';
import { safePath } from '../../src/path-core.js';

import { git } from './git-test-kit.js';

describe('gitLinksCheckedOutAsFiles over a real index', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-index-links-'));
    git(dir, 'init', '-q');
    mkdirSyncReal(safePath.join(dir, 'docs'));
    writeFileSync(safePath.join(dir, 'target.md'), '# Target\n');
    const oid = git(dir, 'hash-object', '-w', 'target.md');
    // A link inside the listed root and one outside it, both written as plain files.
    git(dir, 'update-index', '--add', '--cacheinfo', `120000,${oid},docs/link.md`);
    git(dir, 'update-index', '--add', '--cacheinfo', `120000,${oid},outside.md`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['false', 'no', 'off', '0'])('reads core.symlinks=%s as false', (value) => {
    git(dir, 'config', 'core.symlinks', value);
    expect(gitLinksCheckedOutAsFiles(safePath.join(dir, 'docs'))).toEqual(new Set([safePath.join(dir, 'docs', 'link.md')]));
  });

  it.each(['true', 'yes', '1'])('reads nothing for core.symlinks=%s', (value) => {
    git(dir, 'config', 'core.symlinks', value);
    expect(gitLinksCheckedOutAsFiles(safePath.join(dir, 'docs'))).toEqual(new Set());
  });
});
