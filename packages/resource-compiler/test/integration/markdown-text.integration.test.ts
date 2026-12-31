/**
 * What the frontmatter parser says of a document can quote it, so a document on the credentials list is only said not to parse.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { inspect } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { readMarkdownResource } from '../../src/compiler/markdown-text.js';

const MARKER = 'vatMadeUpToken09';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-markdown-text-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** All that is thrown over a document of `folder` whose frontmatter does not parse. */
function thrownFor(folder: string): string {
  mkdirSyncReal(safePath.join(dir, folder));
  const path = safePath.join(dir, folder, 'a.md');
  writeFileSync(path, `---\npw: "a\n${MARKER}: [\n---\n# A\n`);
  try {
    readMarkdownResource(path);
  } catch (error) {
    return inspect(error, { depth: null });
  }
  throw new Error('it parsed');
}

it('says of a listed document only that it does not parse, and quotes any other', () => {
  expect(thrownFor('docs')).toContain(MARKER);
  const said = thrownFor('.ssh');
  expect(said).toContain('does not parse');
  expect(said).not.toContain(MARKER);
});
