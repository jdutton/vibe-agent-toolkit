/**
 * YAML read where the stack is almost full, by the build in plain `node`. An expression that had to be compiled there
 * would end the process on Node 22, and is a `SyntaxError` on later ones.
 *
 * Ordinary documents are read first: until then a call that deep overflows on a function, before it reaches an expression.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { expect, inject, it } from 'vitest';

import { safePath } from '../../src/path.js';

const BUILT = safePath.resolve(import.meta.dirname, '../../dist/yaml.js');

/** Every level of eighteen descents reads one scalar as it returns, so no depth is picked. The collections drop what is not renewed. */
const READ_WHEN_FULL = String.raw`const { Composer, parse, Parser } = await import(process.argv[1]);
// What yaml turns to when it cannot make its own, which here is for want of stack.
const FALLBACK = '/(.*?)[ \\t]*\\r?\\n/sy';
const told = { read: 0, full: 0, compiled: 0 };
const ordinary = () => { for (const text of ['title: b\nn: 1\nd: [x, y]\nm: {k: v}\n', 'title: c\ntags: [[x, y]]\nz: true\n']) parse(text); };
const texts = ['\u65E5', 'a', "'\u65E5''\n  b'", '|\n  \u65E5\n   b', '"\\u65E5 \u65E5"', '!!str \u65E5'];
for (const text of [...texts, ...texts, ...texts]) {
  for (let i = 0; i < 3; i++) gc();
  ordinary();
  const composer = new Composer();
  const [token] = [...new Parser().parse(text)];
  const descend = () => {
    try { descend(); } finally {
      let error;
      try { error = [...composer.next(token), ...composer.end()][0].errors[0]; } catch (thrown) { error = thrown; }
      // No function of this script is called here: the stack may be full. A composer that overflowed may word later errors otherwise.
      if (error === undefined) told.read += 1;
      else if (error.message.includes('regular expression') && !error.message.includes(FALLBACK)) told.compiled += 1;
      else if (error.name === 'RangeError' || error.code === 'RESOURCE_EXHAUSTION') told.full += 1;
    }
  };
  try { descend(); } catch {}
}
process.stdout.write(JSON.stringify(told));`;

it('compiles no regular expression for a scalar that it reads where the stack is full', () => {
  const { stdout, stderr, signal } = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', READ_WHEN_FULL, pathToFileURL(BUILT).href], {
    encoding: 'utf8', timeout: inject('tierTestTimeout'),
  });
  expect(signal, stderr).toBeNull();
  const { read, full, compiled } = JSON.parse(stdout) as Record<'read' | 'full' | 'compiled', number>;
  expect(compiled).toBe(0);
  expect(full).toBeGreaterThan(0);
  expect(read).toBeGreaterThan(0);
});
