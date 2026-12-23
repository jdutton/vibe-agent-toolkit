/**
 * What `fetchAuthenticated` decides on its own: when no request is made, what it asks the network
 * primitive for, and what it makes of the answer. The requests themselves are in
 * `integration/link-auth-content-fetch.integration.test.ts`.
 */

import { ARCHIVE_DOWNLOAD_MAX_BYTES } from '@vibe-agent-toolkit/utils/archive';
import { fetch, NetError, NO_REQUEST_MADE, type NetResponse } from '@vibe-agent-toolkit/utils/net';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Provider } from '../src/link-auth/resolve.js';
import { type ContentFetchResult, fetchAuthenticated, type FetchAuthenticatedOptions } from '../src/link-auth-content-fetch.js';

vi.mock(import('@vibe-agent-toolkit/utils/net'), async (original) => ({
  ...(await original()),
  fetch: vi.fn(),
}));

const requested = vi.mocked(fetch);

const DOCUMENT_URL = 'https://github.com/acme/widgets/blob/main/docs/api.md';
const CONTENTS_URL = 'https://api.github.com/repos/acme/widgets/contents/docs/api.md?ref=main';
const RAW_ACCEPT = 'application/vnd.github.raw';
const JSON_ACCEPT = 'application/vnd.github+json';
const DEPS = { env: { GITHUB_TOKEN: 'a-token' } };
const BYTES = new Uint8Array([0x00, 0xff, 0x7f, 0x80]);

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    match: { host: 'github.com' },
    rewrite: [
      {
        when: String.raw`^https://github\.com/(?<owner>[^/]+)/(?<repo>[^/]+)/(?:blob|tree)/(?<ref>[^/]+)/(?<path>.+)$`,
        to: 'https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${ref}',
      },
    ],
    auth: { headers: { Authorization: 'Bearer ${token}', Accept: JSON_ACCEPT } },
    token: [{ env: 'GITHUB_TOKEN' }],
    check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'ambiguous' },
    ...overrides,
  };
}

const answerWith = (answer: Partial<NetResponse>): void => {
  requested.mockResolvedValue({ status: 200, headers: {}, forwarded: false, body: BYTES, ...answer });
};

const fetchDocument = async (overrides: Partial<Provider> = {}, options: FetchAuthenticatedOptions = {}): Promise<ContentFetchResult> =>
  await fetchAuthenticated(DOCUMENT_URL, { providers: [provider(overrides)] }, { deps: DEPS, ...options });

beforeEach(() => {
  requested.mockReset();
  answerWith({});
});

describe('fetchAuthenticated with nothing to request', () => {
  it('says "unsupported" when no provider claims the host', async () => {
    expect(await fetchAuthenticated('https://nowhere.example/x', { providers: [] })).toEqual({ outcome: 'unsupported' });
    expect(requested).not.toHaveBeenCalled();
  });

  it('says "unverified" when no token resolves', async () => {
    expect(await fetchDocument({}, { deps: { env: {} } })).toMatchObject({ outcome: 'unverified' });
    expect(requested).not.toHaveBeenCalled();
  });

  // Not "unsupported": a caller that then fetches anonymously must not do so for a URL the adopter
  // configured a login for.
  it('says "provider-error", with the reason, when the provider cannot build this request', async () => {
    const rewrite = [{ when: String.raw`^https://github\.com/(?<path>[^?]*)(?<query>\?.*)?$`, to: 'https://api.github.com/${path}${query}' }];
    expect(await fetchDocument({ rewrite })).toEqual({
      outcome: 'provider-error',
      reason: expect.stringMatching(/Template variable "query"/) as string,
    });
    expect(requested).not.toHaveBeenCalled();
  });
});

describe('the request fetchAuthenticated makes', () => {
  it('is a counted content GET of the rewritten URL, with every bound stated', async () => {
    await fetchDocument();
    expect(requested.mock.calls).toEqual([
      [
        'webContent',
        CONTENTS_URL,
        {
          method: 'GET',
          userAgent: expect.stringContaining('vibe-agent-toolkit') as string,
          headers: { Authorization: 'Bearer a-token', Accept: JSON_ACCEPT },
          maxRedirects: 5,
          connectTimeoutMs: 10_000,
          responseTimeoutMs: 15_000,
          retry429: { times: 2 },
          body: { maxBytes: ARCHIVE_DOWNLOAD_MAX_BYTES, idleMs: 30_000, totalMs: 300_000 },
        },
      ],
    ]);
  });

  it("sends the provider's fetch headers over its auth headers", async () => {
    await fetchDocument({ fetch: { headers: { Accept: RAW_ACCEPT } } });
    expect(requested.mock.calls[0]?.[2].headers).toEqual({ Authorization: 'Bearer a-token', Accept: RAW_ACCEPT });
  });

  it("carries the caller's signal", async () => {
    const { signal } = new AbortController();
    await fetchDocument({}, { signal });
    expect(requested.mock.calls[0]?.[2].signal).toBe(signal);
  });
});

describe('what fetchAuthenticated makes of an answer', () => {
  it('is the bytes and what the server said about them, and nothing else', async () => {
    const said = { 'content-type': 'text/markdown', etag: 'W/"abc123"', 'last-modified': 'Wed, 18 Jun 2026 12:00:00 GMT' };
    answerWith({ headers: { ...said, 'x-other': 'left out' } });
    expect(await fetchDocument()).toEqual({
      bytes: BYTES,
      metadata: {
        status: 200,
        contentType: said['content-type'],
        etag: said.etag,
        lastModified: said['last-modified'],
        fetchedAt: expect.any(Number) as number,
        rewrittenUrl: CONTENTS_URL,
      },
    });
  });

  it('is null for each header the server did not send', async () => {
    expect(await fetchDocument()).toMatchObject({ metadata: { contentType: null, etag: null, lastModified: null } });
  });

  it.each([302, 401, 404, 429, 500])('is a result for a %i: the caller judges the status', async (status) => {
    answerWith({ status });
    expect(await fetchDocument()).toMatchObject({ bytes: BYTES, metadata: { status } });
  });

  it('is the network failure itself, its code kept, when there was no answer', async () => {
    const failure = new NetError('NET_FAILED', 'connect ECONNREFUSED 127.0.0.1:1', NO_REQUEST_MADE);
    requested.mockRejectedValue(failure);
    await expect(fetchDocument()).rejects.toBe(failure);
  });
});
