/**
 * VAT's own text search: `module: vat:text-search` in `resources.maps`. It is a map like any other, whose module VAT writes
 * from the patterns config gives it, so its tables and all that identifies its rows come from that text.
 */

import { keyedRecord } from '@vibe-agent-toolkit/schema';
import { z } from 'zod';

import { DEFAULT_PARSE_LIMITS } from '../parse-limits.js';

import { TableNameSchema } from './declaration.js';
import { AUTHORING_SPECIFIER } from './program.js';

/** What config names as the search's `module`. */
export const TEXT_SEARCH = 'vat:text-search';

/** The regular expression of `match` and `flags`, or why they make none. */
function compiled(match: string, flags: string): RegExp | Error {
  try {
    return RegExp(match, flags);
  } catch (error) {
    return error as Error;
  }
}

const FLAGS = /^(?!.*(.).*\1)[imsu]*$/;
const FLAGS_WANTED = 'Use only the flags `i`, `m`, `s` and `u`, each once: every match is found without `g`';

const SearchPatternSchema = z.strictObject({
  match: z.string({ error: 'Give the text of a JavaScript regular expression' }).min(1, 'Give the text of a JavaScript regular expression'),
  flags: z.string().regex(FLAGS, FLAGS_WANTED).optional(),
  binary: z.literal(true, { error: 'Use only `true`: omit the key instead of writing `false`' }).optional(),
}).superRefine(({ match, flags = '' }, context) => {
  // Wrong flags are one mistake, reported at `flags`.
  const pattern = compiled(match, FLAGS.test(flags) ? flags : '');
  if (pattern instanceof Error) context.addIssue({ code: 'custom', path: ['match'], message: pattern.message });
});

/** The parameters of a search. */
export const SearchParametersSchema = z.strictObject({
  patterns: keyedRecord(TableNameSchema, SearchPatternSchema).refine((patterns) => Object.keys(patterns).length > 0, 'Give a pattern'),
});
export type SearchPatterns = z.infer<typeof SearchParametersSchema>['patterns'];

/** What is wrong with a search's parameters. A key it does not have is said with those it has. */
export function searchParameterIssues(parameters: unknown): { readonly code: 'custom'; readonly path: PropertyKey[]; readonly message: string }[] {
  return (SearchParametersSchema.safeParse(parameters).error?.issues ?? []).flatMap((issue) => {
    if (issue.code !== 'unrecognized_keys') return [{ code: 'custom' as const, path: issue.path, message: issue.message }];
    const has = issue.path.length === 0 ? '`patterns` alone' : 'only `match`, `flags` and `binary`';
    return issue.keys.map((key) => ({ code: 'custom' as const, path: [...issue.path, key], message: `Not a key here, which takes ${has}: correct it, or delete it` }));
  });
}

const COLUMNS = JSON.stringify({ line: { type: 'integer' }, column: { type: 'integer' } });

/**
 * The search's module: a table for each pattern, with a row for every match. A file past the most rows a file may have is
 * left at the first match too many, so that it fails by that limit before its matches fill the memory.
 */
export function textSearchModule(patterns: SearchPatterns): string {
  const each = Object.entries(patterns);
  return `import { defineMap } from '${AUTHORING_SPECIFIER}';

export default defineMap({
  input: { kinds: ['raw'] },
  tables: { ${each.map(([name]) => `${name}: ${COLUMNS}`).join(', ')} },
  map({ binary, text, positionAt }) {
    let room = ${String(DEFAULT_PARSE_LIMITS.outputRows + 1)};
    const search = (pattern: RegExp, searchesBinary: boolean) => {
      const found: { line: number; column: number }[] = [];
      if (binary && !searchesBinary) return found;
      for (const { index } of text.matchAll(pattern)) {
        if (room === 0) break;
        room -= 1;
        found.push(positionAt(index));
      }
      return found;
    };
    return {
      ${each.map(([name, { match, flags = '', binary = false }]) => `${name}: search(new RegExp(${JSON.stringify(match)}, '${flags}g'), ${String(binary)}),`).join('\n      ')}
    };
  },
});
`;
}
