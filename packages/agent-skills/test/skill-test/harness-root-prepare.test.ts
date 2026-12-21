/**
 * Unit tests for `prepareHarnessRoot` — the step that tightens an existing
 * directory to 0700 before handing it to assertSafeHarnessRoot.
 *
 * Mode assertions are skipped on win32 (matching assertSafeHarnessRoot's own
 * platform guard).
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  HarnessLocationError,
  prepareHarnessRoot,
} from '../../src/skill-test/harness-location.js';
import { createSymlinkedDir } from '../test-helpers.js';

describe('prepareHarnessRoot', () => {
  let tmpBase: string;

  beforeEach(() => {
    tmpBase = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-prepare-test-'));
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  // A file where the harness root must be a directory is the operator's input
  // (USAGE_INVALID), named, and left as it is — not a write the OS refused.
  it('refuses a harness root that exists and is not a directory, leaving the file untouched', () => {
    const file = safePath.join(tmpBase, 'out-file');
    writeFileSync(file, 'precious');
    expect(() => prepareHarnessRoot(file, 'operator')).toThrow(HarnessLocationError);
    expect(() => prepareHarnessRoot(file, 'operator')).toThrow(/is not a directory/);
    expect(readFileSync(file, 'utf8')).toBe('precious');
  });

  it('does nothing when the path does not yet exist', () => {
    const dir = safePath.join(tmpBase, 'nonexistent');
    // Should not throw — caller will create it later.
    expect(() => prepareHarnessRoot(dir, 'vat')).not.toThrow();
  });

  it('does not throw when an existing directory is already 0700', () => {
    const dir = safePath.join(tmpBase, 'good');
    mkdirSyncReal(dir, { mode: 0o700 });
    expect(() => prepareHarnessRoot(dir, 'vat')).not.toThrow();
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it(
    'chmods an existing 0755 directory to 0700 without throwing',
    { skip: process.platform === 'win32' },
    () => {
      const dir = safePath.join(tmpBase, 'wide');
      mkdirSyncReal(dir, { mode: 0o755 });
      // Confirm starting mode
      expect(statSync(dir).mode & 0o777).toBe(0o755);

      expect(() => prepareHarnessRoot(dir, 'vat')).not.toThrow();

      expect(statSync(dir).mode & 0o777).toBe(0o700);
    },
  );

  it('still throws HarnessLocationError when the path is a symlink', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const { link } = createSymlinkedDir(tmpBase, cap);
    expect(() => prepareHarnessRoot(link, 'vat')).toThrow(HarnessLocationError);
  });

  // `--out` names a directory the OPERATOR owns. Re-moding it is never VAT's to do:
  // 0555 → 0700 ADDS owner write, which also defeated the unwritable-output refusal.
  it.each([{ mode: 0o555, label: '0555' }, { mode: 0o755, label: '0755' }])(
    'never changes the mode of an operator-supplied directory ($label)',
    { skip: process.platform === 'win32' },
    ({ mode }) => {
      const dir = safePath.join(tmpBase, `operator-${mode.toString(8)}`);
      mkdirSyncReal(dir, { mode: 0o755 });
      chmodSync(dir, mode);

      try {
        expect(() => prepareHarnessRoot(dir, 'operator')).not.toThrow();
        expect(statSync(dir).mode & 0o777).toBe(mode);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );

  it('still refuses an operator-supplied symlink', ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const { link } = createSymlinkedDir(tmpBase, cap);
    expect(() => prepareHarnessRoot(link, 'operator')).toThrow(HarnessLocationError);
  });

  it(
    'chmod from 0644 to 0700 (any non-0700 mode is tightened)',
    { skip: process.platform === 'win32' },
    () => {
      const dir = safePath.join(tmpBase, 'narrow');
      mkdirSyncReal(dir, { mode: 0o755 });
      // Force a different weird mode
      chmodSync(dir, 0o644);
      expect(statSync(dir).mode & 0o777).toBe(0o644);

      expect(() => prepareHarnessRoot(dir, 'vat')).not.toThrow();

      expect(statSync(dir).mode & 0o777).toBe(0o700);
    },
  );
});
