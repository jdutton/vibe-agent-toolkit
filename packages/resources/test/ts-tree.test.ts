/** What a map of a TypeScript file is given: TypeScript's own tree. That no map can change it under the next is in `integration/ts-tree-every-node.integration.test.ts`. */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it } from 'vitest';

import type { ReadScript } from '../src/modules/closed-typescript.js';
import { mapFile } from '../src/modules/map-file.js';

import { dataAnswering, jobsHere, loadedAs, scripts, withLateFailures } from './helpers/map-modules.js';
import { answered, KINDS } from './helpers/ts-tree-answers.js';

async function said(body: string, text: string, kind: TsKind = 'ts'): Promise<unknown> {
  const [outcome] = await answered([body], text, kind);
  if (outcome?.state !== 'facts') throw new Error(JSON.stringify(outcome));
  return JSON.parse(String(outcome.rows['answers']?.[0]?.['value']));
}

/** Every node of the tree, by the walk a map makes. */
const ALL = '(() => { const all = []; const visit = (node) => { all.push(node); node.forEachChild(visit); }; visit(file.tree); return all; })()';

describe('a map of a TypeScript file', () => {
  it('is given the tree TypeScript parses, its parents linked, and what reads it', async () => {
    const body = `(() => { const { tree, ts, kind } = file; const [first] = tree.statements;
      return JSON.stringify([kind, ts.SyntaxKind[first.kind], first.members[0].getText(), ts.canHaveModifiers(first.members[0]) && first.members[0].modifiers.map((each) => each.getText()),
        ${ALL}.every((node) => node === tree || node.parent.getSourceFile() === tree), tree.text === file.text, first.getStart(), file.positionAt(first.members[0].getStart()).line, ts.getLeadingCommentRanges(file.text, 0).length]); })()`;
    expect(await said(body, '// one\nclass A {\n  static readonly b = 1;\n}\n')).toStrictEqual(['ts', 'ClassDeclaration', 'static readonly b = 1;', ['static', 'readonly'], true, true, 7, 3, 1]);
  });

  it.each<readonly [TsKind, string, string]>([
    ['ts', 'let a = <T>b;', 'TypeAssertionExpression'],
    ['tsx', 'let a = <T></T>;', 'JsxElement'],
    ['dts', 'declare const a: 1;', 'DeclareKeyword'],
    ['js', 'let a = <T></T>;', 'JsxElement'],
  ])('reads `%s` as TypeScript does: %s', async (kind, text, expected) => {
    expect(await said(`JSON.stringify([file.tree.isDeclarationFile, ${ALL}.map((node) => file.ts.SyntaxKind[node.kind])])`, text, kind)).toStrictEqual([kind === 'dts', expect.arrayContaining([expected])]);
  });

  it('counts lines as VAT does wherever it asks', async () => {
    const text = 'a;\u2028b;\r\nc;\rd;';
    expect(await said('JSON.stringify(file.tree.statements.map((node) => [file.tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, file.positionAt(node.getStart()).line]))', text)).toStrictEqual([[1, 1], [1, 1], [2, 2], [3, 3]]);
  });

  it('is given no way to parse, to print or to reach a file', async () => {
    expect(await said("JSON.stringify(['createSourceFile', 'createPrinter', 'sys', 'createProgram', 'isJSDoc', 'isParameter'].filter((name) => name in file.ts))", '')).toStrictEqual([]);
    // TypeScript parses an empty file afresh when it is updated.
    const update = "(() => { try { return file.tree.update('let zz;', { span: { start: 0, length: 0 }, newLength: 7 }).text; } catch (error) { return error.name; } })()";
    expect(await said(`JSON.stringify(${update})`, '')).toBe('TypeError');
  });

  it('may ask every node all that reads one, though some answers are kept on the node', async () => {
    // `isExternalModuleNameRelative` reads text.
    const failing = `Object.entries(file.ts).filter(([name, ask]) => typeof ask === 'function' && name !== 'isExternalModuleNameRelative' && ${ALL}.some((node) => { try { ask(node); return false; } catch { return true; } })).map(([name]) => name)`;
    expect(await said(`JSON.stringify(${failing})`, 'class A { static b = 1; accessor c = 2; }')).toStrictEqual([]);
  });
});

describe('what TypeScript refuses, no map gets', () => {
  it('newer or broken syntax, by the code and the place `ts` gives', async () => {
    expect(await answered(['1', '2'], 'let a = 1;\nlet b = = 2;\n')).toStrictEqual(Array(2).fill({ state: 'defective', code: 'TS_PARSE_ERROR', message: 'TS1109 at line 2, column 9', at: null, thrown: null, printed: [] }));
  });

  it('nesting past what VAT reads', async () => {
    expect(await answered(['1'], `${'['.repeat(20)}${']'.repeat(20)}`, 'ts', { outputDepth: 10 })).toMatchObject([{ state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', message: 'The file is 20 levels deep or more, past what VAT reads' }]);
  });
});

describe('a promise of a map\'s', () => {
  it.each(['file.ts.isStatement', '(node) => file.ts.isStatement(node)', 'file.declarationsOf', 'file.globalStatus'])('goes on after `then(%s)`, and what fails there fails the map', async (handler) => {
    const waits = `(async () => { const node = async () => file.tree.statements[0].expression; for (let n = 0; n < 3; n += 1) await node().then(${handler}); throw new Error('late'); })()`;
    const waiting = await loadedAs('ts', dataAnswering(`(${waits}, 'x')`, KINDS));
    expect(await withLateFailures((next) => mapFile(jobsHere(undefined, next), [waiting], { kind: 'ts', text: 'a;', byteLength: 2 }, { keepPrinted: false }))).toMatchObject([{ state: 'defective', code: 'MAP_FAILED', thrown: 'Error: late' }]);
  });
});

describe('an error of TypeScript\'s own in a map', () => {
  it('is the map\'s, at the map\'s line', async () => {
    const [outcome] = await answered(['\nfile.ts.isIdentifier(undefined)'], 'a;');
    expect(outcome).toMatchObject({ state: 'defective', code: 'MAP_FAILED', message: 'tools/rule.ts:3: It threw an error', at: { path: 'tools/rule.ts', line: 3 }, thrown: expect.stringMatching(/^TypeError: Cannot read properties of undefined/) as unknown });
  });

  it('is printed as an error', async () => {
    const [outcome] = await answered(["(() => { try { file.ts.isIdentifier(undefined); } catch (error) { console.log(error); } return ''; })()"], 'a;');
    expect(outcome?.printed).toStrictEqual([expect.stringMatching(/^TypeError: /)]);
  });

  it('is a full stack when the stack is full, whatever hides it', async () => {
    const deep = "(() => { const walk = () => file.tree.forEachChild(walk); try { walk(); } catch {} return 'whole'; })()";
    expect(await answered([deep], 'a;')).toMatchObject([{ state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^The map ran out of its \d+ MiB of stack/) as unknown }]);
  });
});

describe('a question about a name', () => {
  const NAMES = `${ALL}.filter((node) => file.ts.isIdentifier(node))`;

  it('is answered with nodes of the tree the map holds, by an equal answer each time', async () => {
    const text = "import { a } from 'm';\nfunction f(a: string) { return a; }\nf(a);";
    expect(await said(`JSON.stringify(${NAMES}.map((name) => { const made = file.declarationsOf(name); return [name.text, file.globalStatus(name), made.length, made.every((each) => ${ALL}.includes(each)), made === file.declarationsOf(name)]; }))`, text))
      .toStrictEqual([['a', null, 1, true, true], ['f', null, 1, true, true], ['a', null, 1, true, true], ['a', 'hidden', 1, true, true], ['f', 'hidden', 1, true, true], ['a', 'imported', 1, true, true]]);
  });

  /** As {@link scripts}, but TypeScript throws in every question. */
  const throwing: ReadScript = (text, kind, limits) => {
    const made = scripts()(text, kind, limits);
    if (made.outcome !== 'script') return made;
    const { isIdentifier } = made.script.ts as { readonly isIdentifier: (node?: object) => boolean };
    let threw: { readonly error: unknown } | undefined;
    const ask = (): never => {
      try {
        isIdentifier();
      } catch (error) {
        threw = { error };
        throw error;
      }
      throw new Error('It read nothing');
    };
    return { outcome: 'script', script: { ...made.script, names: { declarationsOf: ask, globalStatus: ask, threw: () => threw } } };
  };
  it.each([
    ['', '\nfile.declarationsOf(file.tree.statements[0].expression)', []],
    [', though the map caught it, and keeps what that printed', "(() => { console.log('asking'); try {\nfile.declarationsOf(file.tree.statements[0].expression); } catch {} return 'whole'; })()", ['asking']],
    [', though a helper the map did not wait for caught it', "(() => { (async () => { await null; try {\nfile.globalStatus(file.tree.statements[0].expression); } catch {} })(); return 'whole'; })()", []],
  ])('that TypeScript throws in fails the map alone%s', async (_how, asks, printed) => {
    expect(await answered(["'before'", asks, "'after'"], 'a;', 'ts', {}, () => throwing)).toMatchObject([
      { state: 'facts', rows: { answers: [{ value: 'before' }] } },
      { state: 'defective', code: 'MAP_FAILED', message: 'tools/rule.ts:3: It threw an error', thrown: expect.stringMatching(/^TypeError: /) as unknown, printed },
      { state: 'facts', rows: { answers: [{ value: 'after' }] } },
    ]);
  });
});
