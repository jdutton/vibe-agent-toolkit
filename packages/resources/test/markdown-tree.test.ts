/** What a map of a Markdown file is given: the tree VAT parses. */

import { describe, expect, it } from 'vitest';

import { createMarkdownProcessor } from '../src/markdown-processor.js';

import { answered, said, saidBy } from './helpers/markdown-maps.js';

/** Of most kinds of node the parser makes. */
const TEXT = `---
title: a
---
# One *two* **three** ~~four~~ \`five\`

Six[^1] <b>seven</b> www.example.com https://example.com [eight][r] ![nine](n.png "t")\\
ten

[r]: ./r.md 'title'
[^1]: Eleven

> - [x] twelve
>   1. thirteen

| a | b |
|:--|--:|
| c | d |

***

<div>
</div>

    indented

\`\`\`js one=1
fenced
\`\`\`
`;

describe('the tree', () => {
  it('is what VAT parses, frontmatter and positions with it', async () => {
    const parsed = createMarkdownProcessor().parse(TEXT);
    const given = await said('file.tree', TEXT);
    expect(given).toEqual(parsed);
    expect(new Set(JSON.stringify(given).match(/"type":"\w+"/gu)).size).toBeGreaterThan(20);
  });

  it('is frozen through, and so are the fences, whatever a map may reach', async () => {
    const loose = `(() => { const loose = []; const seen = new Set(); const visit = (at) => { if ((typeof at !== 'object' && typeof at !== 'function') || at === null || seen.has(at)) return; seen.add(at); if (!Object.isFrozen(at)) loose.push(String(Object.keys(at))); Object.values(at).forEach(visit); };
      visit(file); visit(file.fences[0].parse('yaml')); visit(file.fences[0].positionAt(0)); return [loose, seen.size > 50]; })()`;
    expect(await said(loose, TEXT)).toStrictEqual([[], true]);
  });

  it.each([
    ['a field of a node', 'file.tree.children[1].depth = 6'],
    ['the children of one', 'file.tree.children.pop()'],
    ['a place', 'file.tree.children[1].position.start.line = 9'],
    ['the fences', 'file.fences.pop()'],
    ['a fence', "file.fences[0].info = 'z'"],
  ])('%s: the write throws, and the next map says what it says alone', async (_what, write) => {
    const spells = 'JSON.stringify([file.tree.children.length, file.tree.children[1].depth, file.tree.children[1].position.start.line, file.fences.map(({ info }) => info)])';
    const [writer, after] = await answered([`(() => { try { ${write}; return 'written'; } catch (error) { return error.name; } })()`, spells], TEXT);
    expect(writer).toMatchObject({ rows: { answers: [{ value: 'TypeError' }] } });
    expect(saidBy(after)).toStrictEqual([11, 1, 4, ['js one=1']]);
  });
});

describe('what no map gets', () => {
  it('is a file nested deeper than VAT reads', async () => {
    const quotes = (levels: number): string => `${'>'.repeat(levels)}a`;
    expect(await answered(['1'], quotes(11), { limits: { outputDepth: 10 } })).toMatchObject([{ state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', message: 'The file is 11 levels deep or more, past what VAT reads' }]);
    expect(await answered(["'read'"], quotes(8), { limits: { outputDepth: 10 } })).toMatchObject([{ state: 'facts' }]);
  });

  it('is bytes that are no text', async () => {
    expect(await answered(['1'], 'a\0')).toMatchObject([{ state: 'defective', code: 'BLOB_NOT_TEXT' }]);
  });
});
