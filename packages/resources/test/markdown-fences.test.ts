/** Which blocks of a Markdown file a map is given as fences, and where their text lies in the file. */

import { describe, expect, it } from 'vitest';

import { said } from './helpers/markdown-maps.js';

/** Each text holds no character twice, so that only the right place has it. */
const PLACED: readonly (readonly [string, string, readonly string[]])[] = [
  ['in a list, and in a list in it', '- x\n\n  ```\n  abc\n   def\n  ```\n  - y\n\n    ```\n    ghi\n    ```\n', ['abc\n def', 'ghi']],
  ['in a quote, with and without its space', '> ```\n> abc\n>def\n>\n> ghi\n> ```\n', ['abc\ndef\n\nghi']],
  ['in a list in a quote', '> 1. ```\n>    abc\n>\n>    def\n>    ```\n', ['abc\n\ndef']],
  ['set in itself, some lines less', '   ```\n   abc\n  def\n ghi\n     jkl\n   ```\n', ['abc\ndef\nghi\n  jkl']],
  ['in lines that end in CRLF', '- ```\r\n  abc\r\n\r\n  def\r\n  ```\r\n', ['abc\n\ndef']],
  ['in lines that end in CR', '- ```\r  abc\r  def\r  ```\r', ['abc\ndef']],
  ['in a footnote', '[^1]: x\n\n    ```\n    abc\n    def\n    ```\n\ny[^1]\n', ['abc\ndef']],
  ['never closed', '- ~~~\n  abc\n  def\n', ['abc\ndef']],
  ['after a second byte-order mark', '\uFEFFx\n\n- ```\n  abc\n  ```\n', ['abc']],
  ['that a second byte-order mark comes just before', '\uFEFF  ```\n  abc\n  ```\n', ['abc']],
  ['with U+2028, which ends no line', '- ```\n  ab\u2028c\n  def\n  ```\n', ['ab\u2028c\ndef']],
];
const linesOf = (text: string): readonly string[] => text.split(/\r\n|\r|\n/u);
interface Place { readonly line: number; readonly column: number }
interface Placed { readonly text: string; readonly at: readonly Place[] }
const PLACES = 'file.fences.map((fence) => ({ text: fence.text, at: Array.from({ length: fence.text.length + 1 }, (_, offset) => fence.positionAt(offset)) }))';

describe('where a fence\'s text lies in the file', () => {
  it.each(PLACED)('%s', async (_where, file, texts) => {
    const fences = await said(PLACES, file) as readonly Placed[];
    const lines = linesOf(file);
    expect(fences.map(({ text }) => text.replaceAll(/\r\n?/gu, '\n'))).toStrictEqual(texts);
    for (const { text, at } of fences) {
      const [first, last] = [at[0], at.at(-1)] as [Place, Place];
      const read = at.slice(0, -1).map(({ line, column }, offset) => (/[\r\n]/u.test(text.charAt(offset)) ? text.charAt(offset) : lines[line - 1]?.charAt(column - 1)));
      expect(read.join('')).toBe(text);
      // Its end is where its last line ends.
      expect(last).toStrictEqual({ line: first.line + linesOf(text).length - 1, column: String(lines[last.line - 1]).length + 1 });
    }
  });

  it('counting on from the line after the opening one finds none of those', () => {
    const naive = PLACED.map(([, file, [text = '']]) => {
      const opening = /(?:`{3}|~{3})(?:\r\n|\r|\n)/u.exec(file) as RegExpExecArray;
      return file.slice(opening.index + opening[0].length).startsWith(text);
    });
    expect(naive).toStrictEqual(PLACED.map(() => false));
  });

  it('a tab that a list takes a part of is the place of the spaces left of it', async () => {
    // The list takes two of the four columns of each tab.
    expect(await said(PLACES, '- ```\n\tab\n\t\tc\n  ```\n')).toStrictEqual([{
      text: '  ab\n  \tc',
      at: [[2, 1], [2, 1], [2, 2], [2, 3], [2, 4], [3, 1], [3, 1], [3, 2], [3, 3], [3, 4]].map(([line, column]) => ({ line, column })),
    }]);
  });

  it('a NUL, which the parser gives as U+FFFD, moves nothing', async () => {
    // Past where VAT looks for one to tell a file is no text.
    const file = `${'x'.repeat(10_000)}\n\n- \`\`\`\n  a\0b\n  \`\`\`\n`;
    expect(await said(PLACES, file)).toStrictEqual([{ text: 'a\uFFFDb', at: [3, 4, 5, 6].map((column) => ({ line: 4, column })) }]);
  });

  it('an empty one is at the end of its opening line', async () => {
    expect(await said(PLACES, 'x\n\n```json\n```\n\n~~~\n\n~~~\n')).toStrictEqual([{ text: '', at: [{ line: 3, column: 8 }] }, { text: '', at: [{ line: 6, column: 4 }] }]);
  });

  it('refuses an offset outside its text, by the map\'s own error', async () => {
    const asks = "[-1, 4, 0.5, '0', undefined].map((offset) => { try { file.fences[0].positionAt(offset); return 'placed'; } catch (error) { return error instanceof RangeError; } })";
    expect(await said(asks, '```\nabc\n```\n')).toStrictEqual([true, true, true, true, true]);
  });
});

describe('what is a fence', () => {
  it('has the words after its marks, or none', async () => {
    const file = '```\na\n```\n\n~~~ts   title="a b"  x\nb\n~~~\n\n```` js&amp;x\n```\n````\n';
    expect(await said('file.fences.map(({ info, text }) => [info, text])', file)).toStrictEqual([['', 'a'], ['ts title="a b"  x', 'b'], ['js&x', '```']]);
  });

  it('is no indented block, whatever it holds, and no frontmatter: those are in the tree', async () => {
    const file = '---\na: 1\n---\n\n    ```js\n    a\n    ```\n\n- x\n\n      ~~~\n';
    expect(await said('[file.fences.length, file.tree.children.map(({ type }) => type), file.tree.children[1].value]', file)).toStrictEqual([0, ['yaml', 'code', 'list'], '```js\na\n```']);
  });
});
