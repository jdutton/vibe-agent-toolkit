/** How a validation run turns the answers about its external links into findings. */

import { writeFile } from 'node:fs/promises';

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExternalLinkValidatorOptions, LinkValidationResult } from '../src/external-link-validator.js';
import { ResourceRegistry } from '../src/resource-registry.js';

import { NET_ERROR_CODES } from './helpers/net-answers.js';
import { setupTempDirTestSuite } from './test-helpers.js';

/** The settings each run checked with, the links it asked about, and what it was told. */
const checker = vi.hoisted(() => ({
  settings: [] as ExternalLinkValidatorOptions[],
  asked: [] as string[][],
  answer: (_url: string): Partial<LinkValidationResult> => ({}),
}));

vi.mock('../src/external-link-validator.js', () => ({
  ExternalLinkValidator: class {
    constructor(_cacheDir: string, options: ExternalLinkValidatorOptions) {
      checker.settings.push(options);
    }

    validateLinks(urls: string[]): Promise<LinkValidationResult[]> {
      checker.asked.push(urls);
      return Promise.resolve(
        urls.map((url) => ({ url, status: 'error', statusCode: 404, failure: null, cached: false, ...checker.answer(url) })),
      );
    }
  },
}));

const URL_A = 'https://a.example.com/';
const URL_B = 'https://b.example.com/';

/** The findings of a run over `pages`, each a list of links, when every link is answered by `answer`. */
async function findingsFor(
  directory: string,
  answer: (url: string) => Partial<LinkValidationResult>,
  pages: Readonly<Record<string, readonly string[]>> = { 'page.md': [URL_A] },
): Promise<Array<{ code: string; message: string; link: string | undefined; location: string | undefined }>> {
  checker.answer = answer;
  const registry = new ResourceRegistry({ baseDir: directory });
  for (const [name, urls] of Object.entries(pages)) {
    const page = safePath.join(directory, name);
    await writeFile(page, urls.map((url) => `[link](${url})\n`).join('\n'));
    await registry.addResource(page);
  }
  const { issues } = await registry.validate({ checkExternalUrls: true });
  return issues.map(({ code, message, link, location }) => ({ code, message, link, location }));
}

describe('findings about external links', () => {
  const suite = setupTempDirTestSuite('registry-external-findings-');
  beforeEach(suite.beforeEach);
  afterEach(async () => {
    checker.asked = [];
    checker.settings = [];
    await suite.afterEach();
  });

  it.each(NET_ERROR_CODES)('%s is a timeout only when it says so by its code', async (failure) => {
    const timedOut = failure === 'NET_TIMEOUT';
    const code = timedOut ? 'EXTERNAL_URL_TIMEOUT' : 'EXTERNAL_URL_ERROR';
    // The text says the opposite of the code, so a finding named from the text would be wrong.
    const error = timedOut ? 'refused' : 'timeout';

    const findings = await findingsFor(suite.tempDir, () => ({ statusCode: 0, failure, error }));

    expect(findings).toMatchObject([{ code, message: `External URL failed: ${error}`, link: URL_A }]);
  });

  it('an answer that is not alive is EXTERNAL_URL_DEAD, whatever its text', async () => {
    expect(await findingsFor(suite.tempDir, () => ({ statusCode: 504, error: 'gateway timeout' }))).toMatchObject([{ code: 'EXTERNAL_URL_DEAD' }]);
  });

  it("the authenticated lane's own code wins", async () => {
    const findings = await findingsFor(suite.tempDir, () => ({ statusCode: 0, code: 'LINK_AUTH_UNVERIFIED', error: 'no token' }));

    expect(findings).toMatchObject([{ code: 'LINK_AUTH_UNVERIFIED' }]);
  });

  it('gives a server 15 seconds for each request, and reads answers up to a day old', async () => {
    await findingsFor(suite.tempDir, () => ({ status: 'ok' }));

    expect(checker.settings).toEqual([{ timeout: 15_000, cacheTtlHours: 24 }]);
  });

  it('asks about each URL once, and reports it at every place it appears', async () => {
    const findings = await findingsFor(suite.tempDir, () => ({ error: 'dead' }), { 'one.md': [URL_A, URL_B], 'two.md': [URL_A] });

    expect(checker.asked).toEqual([[URL_A, URL_B]]);
    expect(findings.map(({ link, location }) => [link, location])).toEqual([
      [URL_A, 'one.md'],
      [URL_A, 'two.md'],
      [URL_B, 'one.md'],
    ]);
  });
});
