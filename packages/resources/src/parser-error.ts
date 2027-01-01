/**
 * What may be said of a file that does not parse. A JSON or YAML parser's message quotes the text it stopped at, so of a
 * file on the credentials list nothing of the error is passed on: not its message, its cause or its fields. Of a file that a link
 * leads to and that may not ship, only where it does not parse is said.
 *
 * Every shipping `catch` of a parser hands the error here before any of it is shown
 * (`packages/dev-tools/test/integration/parser-message-boundary.integration.test.ts` says what that does not see).
 */

import { fsFaultOf, isVatError, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { judgingProject, whetherShips } from '@vibe-agent-toolkit/utils/git';

import { decidePath, isWithheld } from './projection/router.js';

/** All that is said of a listed file that does not parse. */
export const LISTED_DOES_NOT_PARSE = 'it does not parse, and it is on the list of files that hold credentials, so nothing of it is quoted';

const LINKED_IS_NOT_QUOTED = 'a link leads to this file, which may not ship, so nothing of it is quoted';

/** Whether a link leads to the file and it may not ship. In no project nothing says that it may not. */
function isPrivateThroughLink(path: string): boolean {
  const projectRoot = judgingProject(path);
  return projectRoot !== null && 'why' in whetherShips(safePath.resolve(path), { projectRoot, namedBy: 'fixed' });
}

/** All that is said of such a file: two numbers of the parser's, and none of its words, which can be the file's. */
function unquoted(line: number | string | undefined, column: number | string | undefined): string {
  const where = line === undefined || column === undefined ? '' : ` at line ${line}, column ${column}`;
  return `it does not parse${where}; ${LINKED_IS_NOT_QUOTED}`;
}

/** What a `yaml` error has of its place. */
interface PlacedError extends Error {
  readonly linePos?: readonly { readonly line: number; readonly col: number }[];
}

/** {@link unquoted}, with the place a `yaml` error holds, or the one V8 ends a message with. */
function withoutText({ linePos, message }: PlacedError): string {
  const [, line, column] = /\(line (\d+) column (\d+)\)$/.exec(message) ?? [];
  const [at] = linePos ?? [];
  return at === undefined ? unquoted(line, column) : unquoted(at.line, at.col);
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
 * {@link quotableParserError}, of a frontmatter block's error kept as data (`frontmatterError`), which is the message alone.
 * Every message that says one takes it from here (`packages/dev-tools/test/integration/parser-message-boundary.integration.test.ts`). The parse has
 * dealt with a file on the credentials list, and what is said of a linked file says no more of one.
 *
 * @param path - The file's own path, or `undefined` for a text that is no file, or a file no link can lead to
 */
export function quotableFrontmatterError(message: string, path: string | undefined): string {
  if (path === undefined || !isPrivateThroughLink(path)) return message;
  const [, line, column] = / at line (\d+), column (\d+):?(?:\n|$)/.exec(message) ?? [];
  return unquoted(line, column);
}
