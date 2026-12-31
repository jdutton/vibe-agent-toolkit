/**
 * A record a run keeps holds none of the text it was cut from. V8 answers `text.slice()` with a view
 * that keeps the whole text in memory, so one short string in a row holds its whole file for as long
 * as the row lives, and no count of bytes held shows it: only the heap does. Each case makes the
 * records of texts of 1 MB, drops the texts, collects, and compares what the heap grew by with what
 * the texts weighed: a few kB against 24 MB, so no machine decides the answer.
 */

import { spawnSync } from 'node:child_process';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, inject, it } from 'vitest';

const PACKAGE_ROOT = safePath.resolve(import.meta.dirname, '..', '..');
const TEXTS = 24;
const TEXT_BYTES = 1_000_000;

/** Longer than the 12 characters V8 always copies, so a slice of it is a view of its text. */
const FOLDER = 'a-long-folder-name';
const DATED = 'as of September 2024';

/**
 * The bytes the heap of a child process grew by, holding the records `make` (source text) gives of
 * each text. Every record must carry each string of `cut`: a record without it proves nothing of it.
 */
function heldBytes(imports: string, make: string, cut: readonly string[]): number {
  const script = [
    imports,
    `const make = ${make};`,
    String.raw`const textOf = (index) => ('see ./docs/${FOLDER}/file-' + index + '.md\n# The ${FOLDER} page ' + index + '\nTrue ${DATED}.\n').padEnd(${String(TEXT_BYTES)}, 'plain words here\n');`,
    'const live = () => { gc(); gc(); return process.memoryUsage().heapUsed; };',
    'await make(textOf(-1));',
    'const before = live();',
    'const records = [];',
    `for (let index = 0; index < ${String(TEXTS)}; index += 1) records.push(await make(textOf(index)));`,
    'const grew = live() - before;',
    `const cut = ${JSON.stringify(cut)};`,
    "if (records.some((record) => cut.some((piece) => !JSON.stringify(record).includes(piece)))) throw new Error('a record lacks what it is held to');",
    'process.stdout.write(String(grew));',
  ].join('\n');
  const env = { ...process.env };
  delete env['NODE_OPTIONS'];
  // `spawnSync` blocks the loop the test's own timeout runs on, so a hung child is bounded here.
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', script], {
    cwd: PACKAGE_ROOT, env, encoding: 'utf-8', timeout: inject('tierTestTimeout'),
  });
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
  return Number(child.stdout);
}

describe('a record cut from a text, once the text is dropped', () => {
  it.each([
    [
      'a reference row of a file no parser reads',
      "import { blobReferencesFor, contentRoute, decidePath, keyContent } from '@vibe-agent-toolkit/resources';",
      "(text) => { const keyed = keyContent(text, decidePath('/a.ts')); return blobReferencesFor(keyed.key, contentRoute(keyed).facts); }",
      [FOLDER],
    ],
    [
      'the title and the matches of a file scanned on this thread',
      "import { SKILL_TEXT_DECLARATION, skillTextFactsOf } from '@vibe-agent-toolkit/resources';",
      '(text) => skillTextFactsOf(text, SKILL_TEXT_DECLARATION)',
      [FOLDER, DATED],
    ],
    [
      'a piece of evidence',
      "import { buildEvidence } from '@vibe-agent-toolkit/agent-skills';",
      String.raw`(text) => buildEvidence('PYTHON_IMPORT_THIRD_PARTY', 'a.py', process.cwd(), text.slice(0, text.indexOf('\n')))`,
      [FOLDER],
    ],
    [
      'a file named in a skill\'s text without a link',
      "import { extractImplicitReferences } from './dist/validators/skill-validator.js';",
      "(text) => extractImplicitReferences('.', ['a-long-folder-name'], new Set(['a.md']), { markdownFile: (path) => ({ path }), readWithBytes: () => Promise.resolve({ keyed: { content: text }, bytes: null }) })",
      [FOLDER],
    ],
  ])('%s holds none of it', (_what, imports, make, cut) => {
    expect(heldBytes(imports, make, cut)).toBeLessThan((TEXTS * TEXT_BYTES) / 10);
  });
});
