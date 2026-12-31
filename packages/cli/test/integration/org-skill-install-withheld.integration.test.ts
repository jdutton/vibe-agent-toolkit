/**
 * `vat claude org skills install` parses a SKILL.md for its name before it sends anything: one under a path on the
 * credentials list is read for that name, and nothing of its text is kept in the parse cache.
 */

import { mkdtempSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { inspectZipArchive } from '../../src/commands/claude/org/skills.js';
import { piecesOf } from '../helpers/telling-text.js';
import { skillMdBytes, writeZipFixture } from '../helpers/zip-fixtures.js';

const LISTED = 'vat-org-listed-name';
const PLAIN = 'vat-org-plain-name';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-org-withheld-'));
  vi.stubEnv(VAT_CACHE_DIR_ENV, safePath.join(dir, 'cache'));
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('reads the name a listed SKILL.md of an archive declares, and keeps none of its text', async () => {
  const nameIn = async (folder: string, name: string): Promise<unknown> => {
    const inspected = await inspectZipArchive(writeZipFixture(dir, `${name}.zip`, [[`${folder}/SKILL.md`, skillMdBytes(name)]]));
    return 'archiveUnreadable' in inspected ? inspected : inspected.declaredName;
  };

  expect([await nameIn('.ssh', LISTED), await nameIn('demo', PLAIN)]).toEqual([LISTED, PLAIN]);

  const cache = safePath.join(dir, 'cache');
  expect(piecesOf(PLAIN, [cache], []), 'the control').not.toEqual([]);
  expect(piecesOf(LISTED, [cache], [])).toEqual([]);
});
