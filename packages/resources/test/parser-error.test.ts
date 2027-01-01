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
import { LISTED_DOES_NOT_PARSE, quotableFrontmatterError, quotableParserError } from '../src/parser-error.js';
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
  const why = '; a link leads to this file, which may not ship, so nothing of it is quoted';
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
    ['it does not parse', json(`{\n"a": ${TOLD}}`)],
    ['it does not parse at line 1, column 9', json(`{"a": 1 "${TOLD}"}`)],
    ['it does not parse', json('{"a":')],
    ['it does not parse at line 2, column 1', yaml(`a: [${TOLD}\nb: 1`)],
    ['it does not parse at line 1, column 5', yaml(`a: "\\${TOLD}"`)],
    ['it does not parse', yaml(`a: *${TOLD}`)],
    ['it does not parse', () => { throw new Error(`${TOLD} (line 7 column 7), ${TOLD}`); }],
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

    expect(quotableFrontmatterError(message, safePath.join(project, 'plugin.json'))).toBe(`it does not parse at line 1, column 5${why}`);
    expect(quotableFrontmatterError(`${TOLD} at line 7, column 7 ${TOLD}`, safePath.join(project, 'plugin.json'))).toBe(`it does not parse${why}`);
    expect(quotableFrontmatterError(message, safePath.join(project, 'own.json'))).toBe(message);
    expect(quotableFrontmatterError(message, undefined)).toBe(message);
  });

  it('is said of a linked file on the credentials list too, whose message has nothing of it', () => {
    expect(quotableFrontmatterError(LISTED_DOES_NOT_PARSE, safePath.join(project, 'plugin.json'))).toBe(`it does not parse${why}`);
    expect(quotableFrontmatterError(LISTED_DOES_NOT_PARSE, safePath.join(project, 'own.json'))).toBe(LISTED_DOES_NOT_PARSE);
  });

  // The place is read from the words of the `yaml` in use, which could come to write it otherwise.
  it.each([`a: [${TOLD}\nb: 1`, `a: "\\${TOLD}"`, `a: |${TOLD}`, `a: 1\na: ${TOLD}`, `- a\n b: '${TOLD}`])('has the place the parser gives beside its message: %j', (text) => {
    const { message, linePos: [start] = [] } = thrownBy(yaml(text)) as Error & { readonly linePos?: readonly { readonly line: number; readonly col: number }[] };
    if (start === undefined) throw new Error('the parser gives no place');

    expect(quotableFrontmatterError(message, safePath.join(project, 'plugin.json'))).toBe(`it does not parse at line ${String(start.line)}, column ${String(start.col)}${why}`);
  });
});
