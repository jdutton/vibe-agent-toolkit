/** Maps of parsed Markdown in a run, over one committed tree: which files arrive as Markdown beside what `ts` reads, a credential file, and the front matter and fences each is given. */

import type { ResourceCheck } from '@vibe-agent-toolkit/resources';
import { describe, expect, it } from 'vitest';

import { askAll, checkRun, suiteTree } from '../helpers/query-lane-asks.js';

const TOKEN = 'made-up-token-61';
/** The parts of each file at its top level, and each fence with its line and whether it is JSON. */
const PARTS = `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['markdown'] },
  tables: { parts: { type: { type: 'text', max: 20 }, line: { type: 'integer' } }, fences: { line: { type: 'integer' }, json: { type: 'boolean' } } },
  map: ({ tree, fences, positionAt }) => ({
    parts: tree.children.map(({ type, position }) => ({ type, line: positionAt(position.start.offset).line })),
    fences: fences.map((fence) => ({ line: fence.positionAt(0).line, json: fence.parse('json') !== null })),
  }) });
`;
const MAPS = { md_parts: { module: './tools/parts.ts', include: ['docs/**', 'typed/**'] }, md_locked: { module: './tools/parts.ts', include: ['locked/**'] } };
const CHECKS: Readonly<Record<string, ResourceCheck>> = {
  json: { description: 'json', sql: 'SELECT path, line AS finding_line FROM md_parts__fences WHERE json = 0' },
  locked: { description: 'locked', sql: 'SELECT path FROM md_locked__parts WHERE line = 0' },
};
const TREE = {
  'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { collections: { typed: { include: ['typed/**'], mimeType: 'text/markdown' } }, maps: MAPS, checks: CHECKS, extractors: { ts: {} } } }),
  'tools/parts.ts': PARTS,
  'docs/a.md': '---\ntitle: A\n---\n\n# A\n\n- in a list\n\n  ```json\n  {"a": 1}\n  ```\n\n> ```json\n> {\n> ```\n',
  'docs/LICENSE': 'All of it.\n',
  'docs/note.txt': 'Text.\n',
  'docs/data.yaml': 'a: 1\n',
  // A heading and a word in Markdown, and `A === b` in TypeScript.
  'typed/a.ts': 'A\n===\n\nb\n',
  'locked/.env.md': `KEY=${TOKEN}\n`,
};

const { root } = suiteTree(TREE);

describe('a map of Markdown', () => {
  it('is given every file VAT reads as Markdown, by its name or by a collection, and `ts` keeps its rows of one', async () => {
    const { rows, findings } = await askAll(root(), ['SELECT path, variant FROM md_parts__routes ORDER BY path', 'SELECT path, type, line FROM md_parts__parts ORDER BY path, line', "SELECT path, variant FROM ts__routes WHERE path GLOB 'typed/*'"]);
    expect(findings).toEqual([]);
    expect(rows).toEqual([
      ['docs/LICENSE', 'docs/a.md', 'docs/note.txt', 'typed/a.ts'].map((path) => ({ path, variant: 'markdown' })),
      [
        ['docs/LICENSE', 'paragraph', 1], ['docs/a.md', 'yaml', 1], ['docs/a.md', 'heading', 5], ['docs/a.md', 'list', 7], ['docs/a.md', 'blockquote', 13], ['docs/note.txt', 'paragraph', 1],
        ['typed/a.ts', 'heading', 1], ['typed/a.ts', 'paragraph', 4],
      ].map(([path, type, line]) => ({ path, type, line })),
      [{ path: 'typed/a.ts', variant: 'ts' }],
    ]);
  });

  it('finds a broken example at its line in the file, and is refused a credential file, whose text no answer shows', async () => {
    const ran = await checkRun(root(), CHECKS, []);
    expect(ran.maps['md_parts']).toEqual({ files: 4, dropped: { '.yaml': 1 } });
    expect(ran.issues.filter(({ check }) => check === 'json').map(({ location, line }) => [location, line])).toEqual([['docs/a.md', 14]]);
    expect(ran.issues.filter(({ code }) => code === 'MAP_FILE_NO_ROWS')).toMatchObject([{ location: 'locked/.env.md', message: expect.stringContaining('MAP_CREDENTIAL_FILE') as unknown }]);
    expect(JSON.stringify(ran)).not.toContain(TOKEN);
  });
});
