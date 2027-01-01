/**
 * The `yaml` library, as every file VAT ships uses it (`no-restricted-imports` in `eslint.config.js`).
 *
 * An expression is compiled at its first use and again at its second, apart for text of one byte a character and
 * wider text. On Node 22 a compile where the stack is almost full ends the process, naming no file, and `yaml` tests
 * a scalar where its own calls are deepest. So each expression it reads by is in use before a file is read.
 *
 * A warning of the library's goes to stderr, with the line of the file it is about. So nothing here warns: what is wrong is in the
 * error, and a caller that wants a document's warnings has them (`document.warnings`).
 */

import { Composer as LibraryComposer, parse as libraryParse, parseDocument as libraryParseDocument } from 'yaml';

export { Document, isAlias, isCollection, isMap, isNode, isScalar, isSeq, Parser, stringify, visit, YAMLError } from 'yaml';
export type { Alias, CST, Node, Pair, Scalar, Schema, YAMLMap, YAMLSeq } from 'yaml';

/**
 * Texts that between them use every expression `yaml` reads by, those of YAML 1.1 included, which a file may name.
 * The engine keeps one written in a function only once that function has run often, so the scalars that reach one are repeated.
 */
function textsOf(word: string): readonly string[] {
  const scalars = `- !!str '${word}''\n\n  ${word}'\n- "\\u0041 ${word}"\n- |\n  ${word}\n   ${word}\n`.repeat(8);
  const older = '- [1_0, 1_0.5_0, 1_0e3, 1:30.5]\n'.repeat(8);
  return [
    `%TAG !e! tag:${word},2000:\n---\n# ${word}\n- &a ${word}\n- *a\n- [1, 1.5, 1e3, 0x1, 0o7, .inf, ~, true]\n${scalars}`,
    `%YAML 1.1\n---\n- ${word}\n- [0b1, 0_7, 0x1, 1:30, 2001-01-01, yes, no, {<<: {}}]\n${older}`,
    `%YAML 1.3\n---\n${word}`,
    // Its error is worded, with the lines round it.
    `${word}: 1\n}`,
  ];
}

const WORDS = ['a', 'a', '\u65E5', '\u65E5'];

for (const word of WORDS) {
  for (const text of textsOf(word)) libraryParseDocument(text);
}

/** An error is thrown, and a warning is not printed. */
const SAYS_NOTHING = { logLevel: 'error' } as const;

/** `yaml` makes two of its expressions anew for each scalar, and the engine drops those once two collections find them unused. */
function renewExpressions(): void {
  for (const word of WORDS) libraryParseDocument(`${word}\n${word}`);
}

export function parse(text: string): unknown {
  renewExpressions();
  return libraryParse(text, SAYS_NOTHING);
}

export function parseDocument(text: string, options?: Parameters<typeof libraryParseDocument>[1]): ReturnType<typeof libraryParseDocument> {
  renewExpressions();
  return libraryParseDocument(text, { ...options, ...SAYS_NOTHING });
}

export class Composer extends LibraryComposer {
  constructor(options?: ConstructorParameters<typeof LibraryComposer>[0]) {
    renewExpressions();
    super({ ...options, ...SAYS_NOTHING });
  }
}
