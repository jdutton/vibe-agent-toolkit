/**
 * What a parser says of a file quotes it, so of a file on the credentials list only that it does not parse is passed on.
 */

import { inspect } from 'node:util';

import { VatError } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { keyContent } from '../src/content-key.js';
import { ParseCache } from '../src/parse-cache.js';
import { ParseDispatcher } from '../src/parse-dispatcher.js';
import { quotableParserError } from '../src/parser-error.js';
import { decideMarkdown } from '../src/projection/router.js';

import { fakePool } from './parse-pool-fixture.js';

const TOLD = 'zqMadeUpToken';
const LISTED = ['/p/.env', '/p/.ssh/plug/plugin.json', '/p/credentials.json'];
const ORDINARY = '/p/plugin.json';

function thrownBy(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    return error;
  }
}

const FAILURES = [
  ['JSON', thrownBy(() => JSON.parse(`{"a": ${TOLD}}`))],
  ['YAML', thrownBy(() => parse(`a: [${TOLD}`))],
  ['a coded error', new VatError('SOME_CODE', `at ${TOLD}`, { cause: new Error(TOLD) })],
] as const;

describe('quotableParserError', () => {
  it.each(FAILURES)('passes on what a parser of %s said of an ordinary file, as it is', (_parser, error) => {
    expect(quotableParserError(error, ORDINARY)).toBe(error);
    expect(inspect(error)).toContain(TOLD);
  });

  it.each(FAILURES)('says of a listed file only that it does not parse, whatever a parser of %s said', (_parser, error) => {
    for (const path of LISTED) {
      const quotable = quotableParserError(error, path);

      expect(quotable.message).toMatch(/^it does not parse, and it is on the list of files that hold credentials/);
      expect(inspect(quotable, { depth: null, showHidden: true })).not.toContain(TOLD);
    }
  });

  it('keeps the code of a coded error, and a refusal of the OS, which quotes no file', () => {
    const refused = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', syscall: 'open' });

    expect(quotableParserError(new VatError('SOME_CODE', TOLD), '/p/.env')).toMatchObject({ code: 'SOME_CODE' });
    expect(quotableParserError(refused, '/p/.env')).toBe(refused);
  });
});

describe('frontmatter that does not parse', () => {
  it.each([['/p/tool/SKILL.md', true], ['/p/.ssh/tool/SKILL.md', false]])('of %s is quoted by the parse: %s', async (path, isQuoted) => {
    const dispatcher = new ParseDispatcher(new ParseCache({ cacheDir: '/nowhere', enabled: false }), { createPool: () => fakePool(1).pool });

    const { frontmatterError } = await dispatcher.parse(keyContent(`---\npw: [${TOLD}\n---\n# A\n`, decideMarkdown(path)));

    expect(frontmatterError).toBeDefined();
    expect(frontmatterError?.includes(TOLD)).toBe(isQuoted);
  });
});
