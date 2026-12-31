/**
 * What may be said of a file that does not parse. A JSON or YAML parser's message quotes the text it stopped at, so of a
 * file on the credentials list nothing of the error is passed on: not its message, its cause or its fields.
 *
 * Every shipping `catch` of a parser hands the error here before any of it is shown
 * (`packages/dev-tools/test/parser-message-boundary.test.ts` says what that does not see).
 */

import { fsFaultOf, isVatError, VatError } from '@vibe-agent-toolkit/utils';

import { decidePath, isWithheld } from './projection/router.js';

/** All that is said of a listed file that does not parse. */
export const LISTED_DOES_NOT_PARSE = 'it does not parse, and it is on the list of files that hold credentials, so nothing of it is quoted';

/**
 * @param error - What reading or parsing the file threw
 * @param path - The file's own path, not a name it is shown by
 * @returns `error` itself for a file not on the list, or for a refusal of the OS; else one that quotes nothing, with its code when it has one
 */
export function quotableParserError(error: unknown, path: string): Error {
  const known = error instanceof Error ? error : new Error(String(error));
  if (fsFaultOf(known) !== undefined || !isWithheld(decidePath(path))) return known;
  return isVatError(known) ? new VatError(known.code, LISTED_DOES_NOT_PARSE) : new SyntaxError(LISTED_DOES_NOT_PARSE);
}
