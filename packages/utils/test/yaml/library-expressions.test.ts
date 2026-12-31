/**
 * Loading VAT's entry to `yaml` uses each regular expression the library reads by as often as the engine compiles it,
 * and each read renews those it makes anew. It fails when an upgrade adds one, or the texts no longer reach one.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Yaml from 'yaml';

import { safePath, toForwardSlash } from '../../src/path.js';
import type * as Library from '../../src/yaml/library.js';

const LIBRARY = dirname(createRequire(import.meta.url).resolve('yaml'));

/** The text `yaml` is reading: what is cut from a wide one stays wide, whatever it holds. */
let reading = '';
vi.mock('yaml', async (importOriginal) => {
  const yaml = await importOriginal<typeof Yaml>();
  return { ...yaml, parseDocument: (...given: Parameters<typeof yaml.parseDocument>) => { reading = given[0]; return yaml.parseDocument(...given); } };
});

/** Sources that write YAML, or that only a caller's option or the library's own tests reach. */
const NOT_READING = /^(?:stringify|schema\/json)\/|^(?:cli|test-events)\.|^doc\/anchors\.js$/;

/** Expressions of the others that only writing reaches, or an engine that lacks what Node has. */
const NOT_REACHED = new Set([
  String.raw`[!,[\]{}]`, String.raw`(T00:00:00)?\.000Z$`, String.raw`000000\d*$`,
  String.raw`(.*?)[ \t]*\r?\n`, String.raw`[ \t]*(.*?)[ \t]*\r?\n`, String.raw`[\n\r]`,
]);

/** The expressions of the library's sources that read: the literals, and what is made of a string at each use, spelt as its `source`. */
function written(): { readonly literals: string[]; readonly made: string[] } {
  const literals: string[] = [];
  const made: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) literals.push(node.text.slice(1, node.text.lastIndexOf('/')));
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp') {
      made.push(...(node.arguments ?? []).slice(0, 1).map((argument) => (argument as ts.StringLiteral).text.replaceAll('\n', String.raw`\n`).replaceAll('\r', String.raw`\r`)));
    }
    ts.forEachChild(node, visit);
  };
  for (const file of readdirSync(LIBRARY, { recursive: true, encoding: 'utf8' }).map((name) => toForwardSlash(name))) {
    if (file.endsWith('.js') && !NOT_READING.test(file)) visit(ts.createSourceFile(file, readFileSync(safePath.join(LIBRARY, file), 'utf8'), ts.ScriptTarget.Latest));
  }
  return { literals: literals.filter((source) => !NOT_REACHED.has(source)), made };
}

const { literals, made } = written();

/** Tells which expressions are used less than twice while `run` reads texts of one byte a character, or wider ones. */
async function scarceIn(run: () => unknown): Promise<(source: string) => boolean> {
  const used = { narrow: [] as string[], wide: [] as string[] };
  const { exec } = RegExp.prototype;
  vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, text: string) {
    (reading.includes('\u65E5') ? used.wide : used.narrow).push(this.source);
    return exec.call(this, text);
  });
  await run();
  vi.restoreAllMocks();
  return (source) => Object.values(used).some((sources) => sources.indexOf(source) === sources.lastIndexOf(source));
}

const load = (): Promise<typeof Library> => import('../../src/yaml/library.js');

describe('the yaml library as VAT uses it', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('has each expression in use once it is loaded', async () => {
    expect(literals.length).toBeGreaterThan(20);
    expect(made).toHaveLength(2);
    const scarce = await scarceIn(load);
    expect([...literals, ...made].filter((source) => scarce(source))).toEqual([]);
  });

  it.each<[string, (yaml: typeof Library) => unknown]>([
    ['parse', (yaml) => yaml.parse('')],
    ['parseDocument', (yaml) => yaml.parseDocument('')],
    ['Composer', (yaml) => new yaml.Composer()],
  ])('renews those made anew before a read by %s', async (_name, read) => {
    const yaml = await load();
    const scarce = await scarceIn(() => read(yaml));
    expect(made.filter((source) => scarce(source))).toEqual([]);
  });
});
