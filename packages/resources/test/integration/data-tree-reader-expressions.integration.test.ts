/**
 * A map may have a fence read from deep in its own calls. An expression that had to be compiled there would end the
 * process on Node 22, and is a `SyntaxError` on later ones. The build reads each text at every level of a full stack,
 * in a plain `node`, once ordinary texts were read: until then a function overflows before an expression is reached.
 */

import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { expect, it } from 'vitest';

import { runNodeScript } from './vendored-typescript-probe.js';

const BUILT_LOADER = safePath.resolve(import.meta.dirname, '../../dist/parser-loader.js');

const READ_WHEN_FULL = String.raw`const { loadDataTreeReader } = await import(process.argv[1]);
const read = await loadDataTreeReader();
const limits = { outputDepth: 1000, outputRows: 1, outputBytes: 1 };
for (const [text, kind] of [['a: b\nc: [d, {e: f}]\n', 'yaml'], ['{"a":[1,"b"]}', 'json'], ['{"a":1} // b', 'jsonc'], ['{"a":1}\n{"b":2}\n', 'jsonl']]) for (let i = 0; i < 3; i++) read(text, kind, limits);
// What yaml turns to when it cannot make its own expression, which here is for want of stack.
const FALLBACK = '/(.*?)[ \\t]*\\r?\\n/sy';
const told = { read: 0, full: 0, compiled: 0 };
const texts = [['\u65E5: \u65E5', 'yaml'], ['# \u65E5\n- [1.5e3, 0x1]', 'yaml'], ['- |\n  \u65E5\n', 'yaml'], ['{"\u65E5":1}\n \n', 'jsonl'], ['{"\u65E5":1} /* \u65E5 */', 'jsonc']];
for (const [text, kind] of [...texts, ...texts]) {
  const descend = () => {
    try { descend(); } finally {
      let error;
      try { read(text, kind, limits); } catch (thrown) { error = thrown; }
      // No function of this script is called here: the stack may be full.
      if (error === undefined) told.read += 1;
      else if (error.message.includes('regular expression') && !error.message.includes(FALLBACK)) told.compiled += 1;
      else told.full += 1;
    }
  };
  try { descend(); } catch {}
}
process.stdout.write(JSON.stringify(told));`;

it('compiles no regular expression for a data text that it reads where the stack is full', () => {
  const { read, full, compiled } = JSON.parse(runNodeScript(READ_WHEN_FULL, [pathToFileURL(BUILT_LOADER).href])) as Record<'read' | 'full' | 'compiled', number>;
  expect(compiled).toBe(0);
  expect(full).toBeGreaterThan(0);
  expect(read).toBeGreaterThan(0);
});
