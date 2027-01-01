/**
 * What may be said of a file that does not parse. A JSON or YAML parser's message quotes the text it stopped at, so of a
 * file on the credentials list nothing of the error is passed on: not its message, its cause or its fields. Of a file that a link
 * leads to and that may not ship, what is wrong and where is said, and none of its text.
 *
 * Every shipping `catch` of a parser hands the error here before any of it is shown
 * (`packages/dev-tools/test/parser-message-boundary.test.ts` says what that does not see).
 */

import { dirname } from 'node:path';

import { fsFaultOf, isVatError, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { whetherShips } from '@vibe-agent-toolkit/utils/git';
import { findProjectRoot, isLinkAt } from '@vibe-agent-toolkit/utils/io';

import { decidePath, isWithheld } from './projection/router.js';

/** All that is said of a listed file that does not parse. */
export const LISTED_DOES_NOT_PARSE = 'it does not parse, and it is on the list of files that hold credentials, so nothing of it is quoted';

/** Said after what is wrong with a file whose text is not quoted. */
const LINKED_IS_NOT_QUOTED = 'a link leads to this file, which may not ship, so none of its text is quoted';

/**
 * Whether a link leads to the file and it may not ship: each link on the way is judged in the project it stands in. In no
 * project, only the file itself and its folder are, so that a link above, such as `/tmp`, hides nothing.
 */
function isPrivateThroughLink(path: string): boolean {
  const file = safePath.resolve(path);
  for (let at = file, above = dirname(at); at !== above; at = above, above = dirname(at)) {
    if (!isLinkAt(at)) continue;
    const projectRoot = findProjectRoot(above) ?? (at === file || at === safePath.resolve(dirname(file)) ? above : undefined);
    if (projectRoot !== undefined && 'why' in whetherShips(file, { projectRoot, namedBy: 'fixed' })) return true;
  }
  return false;
}

/** Words and marks of a parser's own. A message with any other character in it, or that is one of the two others, may hold the file's text. */
const OWN_WORDS = /^[A-Z][\w ,:'()[\]{}|>@`?-]*$/;
const HOLDS_TEXT = /^(?:Unsupported YAML version|Key) /;
const UNCLOSED_QUOTE = 'Missing closing "quote';

/** One of `parseShippedJson`'s own messages: it says how the file is written. */
const ENCODING = /^it is written as UTF-[^"]*$/;

/** What is wrong and where, or only where, when the parser's words may hold the file's text. */
function unquoted(kind: string, line?: string, column?: string): string {
  const own = kind === UNCLOSED_QUOTE || (OWN_WORDS.test(kind) && !HOLDS_TEXT.test(kind));
  const where = line === undefined || column === undefined ? '' : ` at line ${line}, column ${column}`;
  return `${own ? kind : 'it does not parse'}${where}; ${LINKED_IS_NOT_QUOTED}`;
}

/** A `yaml` message without the file's text: its first line, up to what it quotes after a colon, and the place. */
function withoutYamlText(message: string): string {
  const [first = ''] = message.split('\n', 1);
  const [words = '', line, column] = first.split(/ at line (\d+), column (\d+):?$/);
  const [kind = ''] = words.split(/(?<=\S): /, 1);
  return unquoted(kind, line, column);
}

/** A parser's message without the file's text. */
function withoutText(error: Error): string {
  const { message, name } = error;
  if (name === 'YAMLParseError') return withoutYamlText(message);
  if (ENCODING.test(message)) return message;
  const [words = '', line, column] = message.split(/ in JSON at position \d+ \(line (\d+) column (\d+)\)$/);
  if (line !== undefined) return unquoted(words, line, column);
  // V8 quotes the token and the text about it after the first of these, and gives no place. Any other message may quote anything.
  return unquoted(/^Unexpected (?:token(?= )|end of JSON input$)/.exec(message)?.[0] ?? '');
}

/**
 * @param error - What reading or parsing the file threw
 * @param path - The file's own path, not a name it is shown by
 * @returns `error` itself for a file that may be quoted, or for a refusal of the OS; else one that quotes nothing, with its code when it has one
 */
export function quotableParserError(error: unknown, path: string): Error {
  const known = error instanceof Error ? error : new Error(String(error));
  if (fsFaultOf(known) !== undefined) return known;
  let message: string;
  if (isWithheld(decidePath(path))) message = LISTED_DOES_NOT_PARSE;
  else if (isPrivateThroughLink(path)) message = withoutText(known);
  else return known;
  return isVatError(known) ? new VatError(known.code, message) : new SyntaxError(message);
}

/**
 * {@link quotableParserError}, of a frontmatter block's error kept as data (`frontmatterError`). The parse has dealt with a
 * file on the credentials list.
 *
 * @param path - The file's own path, or `undefined` for a text that is no file
 */
export function quotableFrontmatterError(message: string, path: string | undefined): string {
  return message !== LISTED_DOES_NOT_PARSE && path !== undefined && isPrivateThroughLink(path) ? withoutYamlText(message) : message;
}
