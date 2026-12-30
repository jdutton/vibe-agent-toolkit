/** VAT's own text search, `vat:text-search`: what it finds in one text, and which patterns config may give it. */

import { describe, expect, it } from 'vitest';

import { parseConfigAllowingUnknownKeys } from '../src/config-issues.js';
import { loadMap, type LoadedMap } from '../src/modules/load-map.js';
import { mapFile, type MapOutcome } from '../src/modules/map-file.js';
import { type SearchPatterns, TEXT_SEARCH, textSearchModule } from '../src/modules/text-search.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import { ProjectConfigSchema } from '../src/schemas/project-config.js';

import { filesOf, jobsHere } from './helpers/map-modules.js';

const PATH = 'search.ts';

async function searchFor(patterns: SearchPatterns): Promise<LoadedMap<'raw'>> {
  const answer = await loadMap({ files: filesOf({ [PATH]: textSearchModule(patterns) }), runJob: jobsHere() }, { module: PATH, parameters: {} });
  if (!answer.ok) throw new Error(answer.refusal.message);
  return answer.map as LoadedMap<'raw'>;
}

async function searched(patterns: SearchPatterns, text: string): Promise<MapOutcome> {
  const [outcome] = await mapFile(jobsHere(), [await searchFor(patterns)], { kind: 'raw', text, byteLength: Buffer.byteLength(text) }, { keepPrinted: false });
  if (outcome === undefined) throw new Error('no outcome');
  return outcome;
}

/** Each match as `<table> <line>:<column>`. */
async function found(patterns: SearchPatterns, text: string): Promise<string[]> {
  const outcome = await searched(patterns, text);
  if (outcome.state !== 'facts') throw new Error(outcome.message);
  return Object.entries(outcome.rows).flatMap(([table, rows]) => rows.map((row) => `${table} ${String(row['line'])}:${String(row['column'])}`));
}

/** What loading a config that gives the search these parameters says, or `accepted`. */
function configured(parameters: unknown, module: string = TEXT_SEARCH): string {
  const map = { module, include: ['**'], ...(parameters === undefined ? {} : { parameters }) };
  try {
    parseConfigAllowingUnknownKeys(ProjectConfigSchema, { resources: { maps: { repo_text: map } } }, () => undefined);
  } catch (error) {
    return (error as Error).message;
  }
  return 'accepted';
}

describe('a text search', () => {
  it('gives each pattern a table of its own, and a row for every match, not for every line', async () => {
    expect(await found({ option_name: { match: 'own-?notes', flags: 'i' }, home_path: { match: '/home/[a-z]' } }, 'own-notes OwnNotes\n/home/a')).toEqual(['option_name 1:1', 'option_name 1:11', 'home_path 2:1']);
  });

  it('stores where a match is and never its text', async () => {
    const { tables } = await searchFor({ any_word: { match: 'token-41' } });
    expect(tables).toEqual({ any_word: { line: { type: 'integer' }, column: { type: 'integer' } } });
    expect(JSON.stringify(await searched({ any_word: { match: 'token-41' } }, 'a token-41'))).not.toContain('token-41');
  });

  it('honours each flag', async () => {
    expect(await found({ dot_all: { match: 'a.b', flags: 's' }, each_line: { match: '^b', flags: 'm' }, code_point: { match: '^.$', flags: 'u' } }, 'a\nb')).toEqual(['dot_all 1:1', 'each_line 2:1']);
    expect(await found({ code_point: { match: '^.$', flags: 'u' }, code_unit: { match: '^.$' } }, '\u{1F600}')).toEqual(['code_point 1:1']);
  });

  it('gives every place an empty match is at, and ends', async () => {
    expect(await found({ empty_match: { match: 'x*' } }, 'ab')).toEqual(['empty_match 1:1', 'empty_match 1:2', 'empty_match 1:3']);
  });

  it('gives a binary file no row, but by a pattern that asks for them', async () => {
    expect(await found({ text_only: { match: 'key' }, every_file: { match: 'key', binary: true } }, 'key\0')).toEqual(['every_file 1:1']);
  });

  it('takes a pattern for what it says, whatever it is spelled with', async () => {
    const spelled = '`${"\'\\\\/\u2028';
    expect(await found({ odd_text: { match: spelled.replaceAll(/[$\\{]/g, String.raw`\$&`) } }, `a ${spelled}`)).toEqual(['odd_text 1:3']);
  });

  it('fails a file with more matches than a file may have rows, whichever patterns they are of, one row past the cap', async () => {
    const most = DEFAULT_PARSE_LIMITS.outputRows;
    const patterns = { letter_a: { match: 'a' }, letter_b: { match: 'b' } };
    expect(await searched(patterns, `${'a'.repeat(most - 1)}b`)).toMatchObject({ state: 'facts' });
    expect(await searched(patterns, `${'a'.repeat(most)}bbb`)).toMatchObject({ state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringContaining(String(most + 1)) });
  });
});

describe('the patterns config gives a search', () => {
  const good = { match: 'a' };

  it('may each have flags and take binary files', () => {
    expect(configured({ patterns: { one_a: good, two: { match: 'b', flags: 'imsu', binary: true } } })).toBe('accepted');
  });

  it('are refused in one error that names every bad one', () => {
    const said = configured({ patterns: { one_a: { match: '(' }, two: good, three: { match: 'a', flags: 'g' }, four: { match: 'a', flags: 'ii' }, five: { flags: 'i' }, routes: good } });
    const at = 'resources.maps.repo_text.parameters.patterns';
    for (const name of ['one_a.match', 'three.flags', 'four.flags', 'five.match', 'routes']) expect(said).toContain(`${at}.${name}: `);
    expect(said).not.toContain(`${at}.two`);
    // A wrong flag says nothing of the pattern beside it.
    expect(said).not.toContain(`${at}.four.match`);
  });

  it('are refused under the one name a record would drop', () => {
    expect(configured({ patterns: JSON.parse('{ "__proto__": { "match": "a" }, "one_a": { "match": "a" } }') as object })).toMatch(/parameters\.patterns\.__proto__: .*rename it/u);
  });

  it.each([
    ['none given', undefined, '.patterns: '],
    ['no pattern', { patterns: {} }, '.patterns: Give a pattern'],
    ['another parameter', { patterns: { one_a: good }, most: 3 }, '.most: Not a key here, which takes `patterns` alone'],
    ['an unknown key of a pattern', { patterns: { one_a: { ...good, flag: 'i' } } }, '.patterns.one_a.flag: Not a key here, which takes only `match`, `flags` and `binary`'],
    ['a list of texts', { patterns: ['a'] }, '.patterns: '],
    ['a list of patterns', { patterns: [good] }, '.patterns: give text, a number, true or false, null, or a list of those. `patterns` of `vat:text-search` is an object'],
  ])('are refused with %s, saying what to write', (_what, parameters, says) => {
    expect(configured(parameters)).toContain(`resources.maps.repo_text.parameters${says}`);
  });

  it('are no parameter of an adopter\'s own module', () => {
    expect(configured({ patterns: { one_a: good } }, './rule.ts')).toMatch(/resources\.maps\.repo_text\.parameters\.patterns: .*vat:text-search/u);
  });

  it('belong to the one module VAT ships', () => {
    expect(configured({ patterns: { one_a: good } }, 'vat:text-serch')).toMatch(/resources\.maps\.repo_text\.module: .*vat:text-search/u);
  });
});
