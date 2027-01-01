/**
 * What a parser says of a file quotes it, so of a file on the credentials list only that it does not parse is passed on.
 */

import { inspect } from 'node:util';

import { parseShippedJson, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { keyContent } from '../src/content-key.js';
import { ParseCache } from '../src/parse-cache.js';
import { ParseDispatcher } from '../src/parse-dispatcher.js';
import { quotableFrontmatterError, quotableParserError } from '../src/parser-error.js';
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

const LINKS = symlinkCapability();

describe.skipIf(LINKS === null)('of a file a link leads to that is outside the project', () => {
  const scratch = tempDirTracker('parser-error-');
  const json = (text: string) => (): unknown => parseShippedJson(text, 'claude-refuses-a-mark');
  const yaml = (text: string) => (): unknown => parse(text);
  const why = '; a link leads to this file, which may not ship, so none of its text is quoted';
  let project = '';

  beforeAll(() => {
    const root = scratch.create();
    project = safePath.join(root, 'project');
    plantFiles(root, { 'project/vibe-agent-toolkit.config.yaml': '{}\n', 'project/own.json': '', 'outside/plugin.json': '' });
    if (LINKS === null) return;
    createSymlink(LINKS, safePath.join(root, 'outside/plugin.json'), safePath.join(project, 'plugin.json'), 'file');
    createSymlink(LINKS, safePath.join(root, 'outside'), safePath.join(project, 'folder'), 'dir');
    createSymlink(LINKS, safePath.join(project, 'own.json'), safePath.join(project, 'alias.json'), 'file');
  });
  afterAll(() => { scratch.cleanupAll(); });

  it.each([
    ['Unexpected token', json(`{\n"a": ${TOLD}}`)],
    ["Expected ',' or '}' after property value at line 1, column 9", json(`{"a": 1 "${TOLD}"}`)],
    ['Unterminated string at line 1, column 20', json(`{"a": "${TOLD}`.slice(0, 19))],
    ['Unexpected end of JSON input', json('{"a":')],
    ['Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1', yaml(`a: [${TOLD}\nb: 1`)],
    ['Block scalar header includes extra characters at line 1, column 5', yaml(`a: |${TOLD}`)],
    ['Missing closing "quote at line 1, column 18', yaml(`a: "${TOLD}`)],
    ['Map keys must be unique at line 2, column 1', yaml(`${TOLD}: 1\n${TOLD}: 2`)],
    ['it does not parse at line 1, column 5', yaml(`a: "\\${TOLD}"`)],
    ['it does not parse', yaml(`a: *${TOLD}`)],
  ])('says: %s', (said, run) => {
    for (const path of ['plugin.json', 'folder/plugin.json']) {
      const quotable = quotableParserError(thrownBy(run), safePath.join(project, path));

      expect(quotable.message).toBe(`${said}${why}`);
      expect(inspect(quotable, { depth: null, showHidden: true })).not.toContain(TOLD.slice(0, 5));
    }
  });

  it('is quoted where the file is the project\'s own, by its name or through a link', () => {
    const error = thrownBy(json(`{"a": ${TOLD}}`));
    for (const path of ['own.json', 'alias.json']) expect(quotableParserError(error, safePath.join(project, path))).toBe(error);
  });

  it('is not quoted in an error kept as data', () => {
    const { message } = thrownBy(yaml(`a: |${TOLD}`)) as Error;

    expect(quotableFrontmatterError(message, safePath.join(project, 'plugin.json'))).toBe(`Block scalar header includes extra characters at line 1, column 5${why}`);
    expect(quotableFrontmatterError(message, safePath.join(project, 'own.json'))).toBe(message);
    expect(quotableFrontmatterError(message, undefined)).toBe(message);
  });
});
