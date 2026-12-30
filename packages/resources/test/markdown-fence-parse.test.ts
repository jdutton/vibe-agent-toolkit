/** What a fence of a Markdown file is once a map has it parsed: what a map of a file of that kind is given. */

import type { DataKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it } from 'vitest';

import { closeTypeScript, type ReadScript } from '../src/modules/closed-typescript.js';
import { overflowMessage } from '../src/parse-limits.js';
import { evaluateVendoredTypeScript } from '../src/vendored-typescript.js';

import { scripts } from './helpers/map-modules.js';
import { answered, said, saidBy } from './helpers/markdown-maps.js';

describe('`parse`', () => {
  const fenced = (...texts: readonly string[]): string => texts.map((text) => `- \`\`\`\n  ${text.replaceAll('\n', '\n  ')}\n  \`\`\`\n`).join('\n');

  it.each<readonly [DataKind | TsKind, string, string, unknown]>([
    ['json', '{"a": [1]}', 'tree.documents[0].value', { a: [1] }],
    ['jsonc', '{"a": 1, /* b */}', "nodeAt(tree.documents[0], 'a').lexeme", '1'],
    ['jsonl', '1\n2', 'tree.documents.length', 2],
    ['yaml', 'a: &x 1\nb: *x', "nodeAt(tree.documents[0], 'b').type", 'alias'],
    ['ts', 'let a = <T>b;', 'ts.SyntaxKind[tree.statements[0].declarationList.declarations[0].initializer.kind]', 'TypeAssertionExpression'],
    ['tsx', 'let a = <T></T>;', 'globalStatus(tree.statements[0].declarationList.declarations[0].name)', null],
    ['dts', 'declare const a: 1;', 'tree.isDeclarationFile', true],
    ['js', 'let a; a;', 'declarationsOf(tree.statements[1].expression).length', 1],
  ])('gives what a map of `%s` is given of %j', async (kind, text, reads, expected) => {
    const body = `(() => { const parsed = file.fences[0].parse('${kind}'); const { tree, nodeAt, ts, declarationsOf, globalStatus } = parsed; return [Object.keys(parsed).sort(), parsed.kind, ${reads}]; })()`;
    const own: Readonly<Record<string, readonly string[]>> = { data: ['kind', 'nodeAt', 'tree'], script: ['declarationsOf', 'globalStatus', 'kind', 'tree', 'ts'] };
    expect(await said(body, fenced(text))).toStrictEqual([own[(['ts', 'tsx', 'dts', 'js'] satisfies TsKind[] as string[]).includes(kind) ? 'script' : 'data'], kind, expected]);
  });

  it.each<readonly [DataKind | TsKind, string]>([
    ['json', '{"a": 1,}'], ['jsonc', '{'], ['jsonl', '1\n{'], ['yaml', 'a: [1'], ['ts', 'let = = 1;'], ['json', ''], ['json', `${'['.repeat(12)}${']'.repeat(12)}`], ['ts', `${'['.repeat(12)}${']'.repeat(12)}`],
  ])('is null where a file of `%s` would be refused: %j', async (kind, text) => {
    const [outcome] = await answered([`JSON.stringify(file.fences[0].parse('${kind}'))`], fenced(text), { limits: { outputDepth: 10 } });
    expect(saidBy(outcome)).toBeNull();
  });

  it('reads one fence as two kinds, each once for all the maps', async () => {
    const asks = "JSON.stringify(((fence) => [fence.parse('json'), fence.parse('yaml').tree.documents[0].value, fence.parse('yaml') === fence.parse('yaml'), fence.parse('ts') === fence.parse('ts')])(file.fences[0]))";
    let opened = 0;
    let read = 0;
    const open = (): ReadScript => {
      opened += 1;
      return (...given) => {
        read += 1;
        return scripts()(...given);
      };
    };
    const outcomes = await answered([asks, asks], fenced('{a: 1}'), { open });
    expect(outcomes.map(saidBy)).toStrictEqual(Array(2).fill([null, { a: 1 }, true, true]));
    expect([opened, read]).toStrictEqual([1, 1]);
  });

  it('opens no TypeScript until a fence asks for a script', async () => {
    const [outcome] = await answered(["JSON.stringify(file.fences[0].parse('json').tree.documents[0].value)"], fenced('1'), { open: () => { throw new Error('It was opened'); } });
    expect(saidBy(outcome)).toBe(1);
  });

  it('throws for a kind that is none of data or script, which no text decides', async () => {
    const asks = "['raw', 'markdown', 'typescript', '', undefined, 1, { toString: () => 'json' }].map((kind) => { try { file.fences[0].parse(kind); return 'parsed'; } catch (error) { return error instanceof TypeError && error.message; } })";
    expect(new Set(await said(asks, fenced('1')) as unknown[])).toStrictEqual(new Set(['A fence parses as `json`, `jsonc`, `jsonl`, `yaml`, `ts`, `tsx`, `dts` or `js`']));
  });

  it('finds a broken example at its line in the file', async () => {
    const asks = "file.fences.flatMap((fence) => ['json', 'yaml'].filter((kind) => fence.info === kind && fence.parse(kind) === null).map((kind) => ({ kind, line: fence.positionAt(0).line })))";
    expect(await said(asks, '# a\n\n```json\n{"a": 1}\n```\n\n> ```json\n> {"a": }\n> ```\n\n1. ```yaml\n   a: [\n   ```\n\n```js\n{\n```\n')).toStrictEqual([{ kind: 'json', line: 8 }, { kind: 'yaml', line: 12 }]);
  });
});

describe('a parser that throws on a fence', () => {
  const asks = "(() => { try { file.fences[0].parse('ts'); } catch {} return 'whole'; })()";
  const throwing = (error: Error) => (): ReadScript => () => { throw error; };

  const overflow = (): never => { throw new RangeError(overflowMessage()); };

  it.each<readonly [string, () => ReadScript]>([
    ['reads', () => overflow],
    ['opens', () => closeTypeScript(() => evaluateVendoredTypeScript(overflow))],
    ['first uses a regular expression', () => closeTypeScript(() => evaluateVendoredTypeScript(() => { throw new SyntaxError('Invalid regular expression: /a$/u: Stack overflow'); }))],
  ])('for want of stack as it %s fails the map alone, whatever hides it', async (_when, open) => {
    expect(await answered(["'before'", asks, "'after'"], '```\na\n```\n', { open })).toMatchObject([
      { state: 'facts', rows: { answers: [{ value: 'before' }] } },
      { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^Reading a fence ran out of the map's \d+ MiB of stack/) as unknown },
      { state: 'facts', rows: { answers: [{ value: 'after' }] } },
    ]);
  });

  it('is asked nothing more, nor is any other, by a map that goes on', async () => {
    let read = 0;
    const open = () => (): never => {
      read += 1;
      return overflow();
    };
    // No `catch` of a map's gets a full stack, but a `finally` goes on past one.
    const again = "(() => { for (const kind of ['ts', 'ts', 'json']) { try { file.fences[0].parse(kind); console.log(kind); } finally { continue; } } return ''; })()";
    const [outcome] = await answered([again], '```\n1\n```\n', { open, keepPrinted: true });
    expect([outcome?.state, outcome?.printed, read]).toStrictEqual(['refused', [], 1]);
  });

  it('for any other cause is VAT\'s or its install\'s fault, not the file\'s', async () => {
    await expect(answered([asks], '```\na\n```\n', { open: () => { throw new Error('It is not installed'); } })).rejects.toThrow('It is not installed');
    await expect(answered([asks], '```\na\n```\n', { open: throwing(new Error('It is broken')) })).rejects.toThrow('It is broken');
  });
});
