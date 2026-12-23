/**
 * The two consumers of `resources.linkAuth`, the link check (`ExternalLinkValidator`) and the
 * content fetch (`fetchAuthenticated`), given one adopter config bridged once, one shared token memo
 * and the same URL. It fails if either stops reading the engine's plan, if the memo stops being
 * shared, or if either sends the other's `Accept`.
 */

import { createTempDir, removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkValidator } from '../../src/external-link-validator.js';
import { buildLinkAuthEngineConfig, fetchAuthenticated, wrapLinkAuthDepsWithMemo } from '../../src/index.js';
import type { LinkAuthProjectConfig } from '../../src/schemas/link-auth.js';
import { type LinkTestServer, startLinkTestServer } from '../test-helpers.js';

const DOCUMENT_URL = 'https://github.com/acme/widgets/blob/main/docs/api.md';
const CONTENTS_PATH = '/repos/acme/widgets/contents/docs/api.md';
const CHECK_ACCEPT = 'application/vnd.github+json';
const CONTENT_ACCEPT = 'application/vnd.github.raw';
const BODY = '# API Docs\n\nHello, integration test.\n';
const TOKEN = 'fake-int-test-token';

/** As `vibe-agent-toolkit.config.yaml` would parse, with the API at `apiOrigin`. */
const adopterConfig = (apiOrigin: string): LinkAuthProjectConfig => ({
  providers: [
    {
      match: { host: 'github.com' },
      rewrite: [
        {
          when: String.raw`^https://github\.com/(?<owner>[^/]+)/(?<repo>[^/]+)/(?:blob|tree)/(?<ref>[^/]+)/(?<path>.+)$`,
          to: `${apiOrigin}/repos/\${owner}/\${repo}/contents/\${path}?ref=\${ref}`,
        },
      ],
      auth: { headers: { Authorization: 'Bearer ${token}', Accept: CHECK_ACCEPT } },
      fetch: { headers: { Accept: CONTENT_ACCEPT } },
      token: [{ command: ['gh', 'auth', 'token'] }],
      check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'ambiguous' },
    },
  ],
});

describe('one linkAuth config', () => {
  let cacheDir: string;
  let api: LinkTestServer;
  const received: { url: string | undefined; accept: string | undefined; authorization: string | undefined }[] = [];

  beforeEach(async () => {
    cacheDir = createTempDir('linkauth-int-');
    received.length = 0;
    api = await startLinkTestServer({
      [CONTENTS_PATH]: ({ url, headers }, response) => {
        received.push({ url, accept: headers.accept, authorization: headers.authorization });
        response.writeHead(200, { 'content-type': 'text/markdown' }).end(BODY);
      },
    });
    vi.stubEnv('NO_PROXY', '127.0.0.1');
    vi.stubEnv('no_proxy', '127.0.0.1');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await api.close();
    await removeScratchDir(cacheDir);
  });

  it('serves the link check and the content fetch, with the token resolved once', async () => {
    const engineConfig = buildLinkAuthEngineConfig(adopterConfig(api.origin));
    const runCommand = vi.fn(() => ({ success: true as const, stdout: TOKEN }));
    const deps = wrapLinkAuthDepsWithMemo({ runCommand });

    const validator = new ExternalLinkValidator(cacheDir, { linkAuthConfig: engineConfig, linkAuthDeps: deps });
    expect(await validator.validateLink(DOCUMENT_URL)).toMatchObject({ status: 'ok', statusCode: 200 });

    const content = await fetchAuthenticated(DOCUMENT_URL, engineConfig, { deps });
    if (!('bytes' in content)) throw new Error(`expected content, got ${JSON.stringify(content)}`);
    expect(new TextDecoder().decode(content.bytes ?? undefined)).toBe(BODY);
    expect(content.metadata.rewrittenUrl).toBe(`${api.origin}${CONTENTS_PATH}?ref=main`);

    const url = `${CONTENTS_PATH}?ref=main`;
    const authorization = `Bearer ${TOKEN}`;
    expect(received).toEqual([
      { url, accept: CHECK_ACCEPT, authorization },
      { url, accept: CONTENT_ACCEPT, authorization },
    ]);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });
});
