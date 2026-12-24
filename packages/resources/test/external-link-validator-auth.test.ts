import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';

import { CODE_REGISTRY } from '@vibe-agent-toolkit/schema';
import { isSingleFsSegment, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, NO_REQUEST_MADE } from '@vibe-agent-toolkit/utils/net';
import { removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkCache, type LinkRequest, requestKey } from '../src/external-link-cache.js';
import {
  ExternalLinkValidator,
  type ExternalLinkValidatorOptions,
  isTransientRefusal,
  type LinkValidationResult,
} from '../src/external-link-validator.js';
import type { LinkAuthConfig, Provider } from '../src/link-auth/resolve.js';

import { netAnswer } from './helpers/net-answers.js';

// No request leaves this file.
vi.mock('@vibe-agent-toolkit/utils/net', async (importOriginal) => {
  const { netWithStubbedFetch } = await import('./helpers/net-answers.js');
  return netWithStubbedFetch(importOriginal);
});

const mockedFetch = vi.mocked(fetch);

const TEST_TOKEN = 'gh_test_token_abc';
const GITHUB_HOST = 'github.com';
const HOST = 'https://github.com/owner/repo/blob/main/file.md';
const REWRITTEN = 'https://api.github.com/repos/owner/repo/contents/file.md?ref=main';
const CACHE_FILE = 'external-links.json';
const BEARER_TOKEN_TEMPLATE = 'Bearer ${token}';

/**
 * Path-derived `existsSync` check — wraps the lint disable in one place. The
 * paths are tempDir-rooted, controlled by the test, not user input.
 */
function fsExists(p: string): boolean {
  return existsSync(p);
}

function buildProvider(notFoundMeaning: 'ambiguous' | 'dead' = 'ambiguous'): Provider {
  return {
    match: { host: GITHUB_HOST },
    rewrite: [
      {
        when: String.raw`^https://github\.com/(?<owner>[^/]+)/(?<repo>[^/]+)/blob/(?<ref>[^/]+)/(?<path>.+)$`,
        to: 'https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${ref}',
      },
    ],
    auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE, Accept: 'application/vnd.github+json' } },
    token: [{ env: 'TEST_GH_TOKEN' }],
    check: { method: 'GET', aliveStatus: [200], notFoundMeaning },
  };
}

/** What {@link buildProvider} asks for {@link HOST}. */
const PROVIDER_REQUEST: LinkRequest = {
  url: REWRITTEN,
  headers: { Authorization: `Bearer ${TEST_TOKEN}`, Accept: 'application/vnd.github+json' },
};

function configWithProvider(notFoundMeaning: 'ambiguous' | 'dead' = 'ambiguous'): LinkAuthConfig {
  return { providers: [buildProvider(notFoundMeaning)] };
}

/** Every request gets this answer. */
function answerAlways(status: number, headers: Record<string, string> = {}): void {
  mockedFetch.mockResolvedValue(netAnswer(status, headers));
}

const OTHER_LOGIN = 'Bearer another-login';

/** A server that judges by the login alone, and does not find the page for {@link OTHER_LOGIN}. */
function answerByLogin(): void {
  mockedFetch.mockImplementation((_purpose, _url, { headers }) =>
    Promise.resolve(netAnswer(headers?.['Authorization'] === OTHER_LOGIN ? 404 : 200)));
}

const ENV_WITH_TOKEN = { TEST_GH_TOKEN: TEST_TOKEN };
const ENV_EMPTY = {};

/** A validator over `tempDir` whose provider claims {@link HOST} and has a token. */
function authValidator(options: ExternalLinkValidatorOptions = {}): ExternalLinkValidator {
  return new ExternalLinkValidator(tempDir, {
    linkAuthConfig: configWithProvider(),
    linkAuthDeps: { env: ENV_WITH_TOKEN },
    ...options,
  });
}

let tempDir: string;
beforeEach(async () => {
  tempDir = await mkdtemp(safePath.join(normalizedTmpdir(), 'link-auth-validator-'));
});
afterEach(async () => {
  mockedFetch.mockReset();
  await removeScratchDir(tempDir);
});

describe('ExternalLinkValidator — authenticated branch (verified)', () => {
  it.each([
    [200, 'ambiguous', 'ok', undefined],
    [401, 'ambiguous', 'error', 'LINK_AUTH_UNAUTHORIZED'],
    [403, 'ambiguous', 'error', 'LINK_AUTH_FORBIDDEN'],
    [404, 'ambiguous', 'error', 'LINK_AUTH_DEAD_OR_UNAUTHORIZED'],
    [404, 'dead', 'error', 'LINK_AUTH_DEAD'],
    // Not classified: the consumer names it, as it does an anonymous link's.
    [500, 'ambiguous', 'error', undefined],
  ] as const)('%i with notFoundMeaning=%s is %s, code %s', async (status, notFoundMeaning, verdict, code) => {
    answerAlways(status);

    const result = await authValidator({ linkAuthConfig: configWithProvider(notFoundMeaning) }).validateLink(HOST);

    expect(result).toMatchObject({ url: HOST, status: verdict, statusCode: status, failure: null });
    expect(result.code).toBe(code);
  });
});

describe('ExternalLinkValidator — authenticated branch (unverified, no token)', () => {
  it('returns LINK_AUTH_UNVERIFIED without calling fetch', async () => {
    const validator = authValidator({ linkAuthDeps: { env: ENV_EMPTY } });
    const result = await validator.validateLink(HOST);
    expect(result.code).toBe('LINK_AUTH_UNVERIFIED');
    expect(result.status).toBe('error');
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

/**
 * A provider that cannot build a request for THIS url is not "no token": it
 * is reported under its own code, at error severity, and never cached.
 *
 * 🪤 It used to come back as `LINK_AUTH_UNVERIFIED` — the warning whose
 * registry remedy is "set to ignore if running without auth is intentional".
 * With that override in place a broken provider produced `status: success`
 * over links nothing had fetched.
 */
function providerFailingOnThisUrl(): LinkAuthConfig {
  const provider = buildProvider();
  return {
    providers: [
      {
        ...provider,
        rewrite: [
          {
            // `query` is optional and HOST has no query string, so the group
            // does not participate and `${query}` has nothing to read —
            // knowable only per URL, which is why it reaches the validator.
            when: String.raw`^https://github\.com/(?<path>[^?]+)(?<query>\?.*)?$`,
            to: 'https://api.github.com/${path}${query}',
          },
        ],
      },
    ],
  };
}

describe('ExternalLinkValidator — authenticated branch (provider failed on this link)', () => {
  it('returns LINK_AUTH_PROVIDER_ERROR without calling fetch, and does not cache it', async () => {
    const validator = authValidator({ linkAuthConfig: providerFailingOnThisUrl(), osUser: 'testuser' });
    const result = await validator.validateLink(HOST);
    expect(result.code).toBe('LINK_AUTH_PROVIDER_ERROR');
    expect(result.status).toBe('error');
    expect(result.error).toContain(GITHUB_HOST);
    expect(result.cached).toBe(false);
    expect(mockedFetch).not.toHaveBeenCalled();
    // Nothing written under either cache: the answer is about the provider,
    // not the URL, and flips the moment the config is fixed.
    expect(fsExists(safePath.join(tempDir, CACHE_FILE))).toBe(false);
    expect(fsExists(safePath.join(tempDir, 'auth-testuser', CACHE_FILE))).toBe(false);
  });
});

describe('ExternalLinkValidator — what the authenticated branch requests', () => {
  it('is one GET of the rewritten URL with the headers and the limits', async () => {
    answerAlways(200);

    await authValidator({ timeout: 15_000 }).validateLink(HOST);

    // No signal: the limit is on each request, so a long redirect chain or a
    // Retry-After does not use up the time a server has to answer.
    expect(mockedFetch.mock.calls).toEqual([
      [
        'webCheck',
        REWRITTEN,
        {
          method: 'GET',
          userAgent: expect.stringContaining('VAT-LinkChecker'),
          headers: PROVIDER_REQUEST.headers,
          maxRedirects: 5,
          connectTimeoutMs: 10_000,
          responseTimeoutMs: 15_000,
          // No wait of its own for a 429 that names none: that 429 is the answer.
          retry429: { times: 2 },
          body: 'discard',
        },
      ],
    ]);
  });

  it('claims a link written with no scheme too', async () => {
    answerAlways(200);

    const result = await authValidator().validateLink(HOST.replace('https:', ''));

    expect(result).toMatchObject({ url: HOST.replace('https:', ''), status: 'ok' });
    expect(mockedFetch.mock.calls.map(([, url]) => url)).toEqual([REWRITTEN]);
  });
});

describe('ExternalLinkValidator — links a provider rewrites to one URL', () => {
  it('share the request in progress, and each gets its own code', async () => {
    answerAlways(404);
    const byTree = { ...buildProvider('dead'), match: { host: 'mirror.example.com' }, rewrite: [{ when: '^https://mirror', to: REWRITTEN }] };
    const validator = authValidator({ linkAuthConfig: { providers: [buildProvider('ambiguous'), byTree] } });
    const urls = [HOST, 'https://mirror.example.com/file.md'];

    const results = await validator.validateLinks(urls);

    expect(results.map(({ url, code }) => [url, code])).toEqual([
      [urls[0], 'LINK_AUTH_DEAD_OR_UNAUTHORIZED'],
      [urls[1], 'LINK_AUTH_DEAD'],
    ]);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  const MIRROR = 'https://mirror.example.com/file.md';
  /** The provider of {@link HOST}, and one that rewrites {@link MIRROR} to the same URL and sends `headers`. */
  const twoProviders = (headers: Record<string, string>): LinkAuthConfig => ({
    providers: [
      buildProvider('dead'),
      {
        ...buildProvider('dead'),
        match: { host: 'mirror.example.com' },
        rewrite: [{ when: '^https://mirror', to: REWRITTEN }],
        auth: { headers },
      },
    ],
  });

  const inTurn = async (validator: ExternalLinkValidator, urls: readonly string[]): Promise<LinkValidationResult[]> => {
    const results: LinkValidationResult[] = [];
    for (const url of urls) results.push(await validator.validateLink(url));
    return results;
  };
  const together = (validator: ExternalLinkValidator, urls: readonly string[]): Promise<LinkValidationResult[]> =>
    validator.validateLinks([...urls]);

  it.each([
    ['together', together, [HOST, MIRROR]],
    ['together, the other first', together, [MIRROR, HOST]],
    ['in turn', inTurn, [HOST, MIRROR]],
    ['in turn, the other first', inTurn, [MIRROR, HOST]],
  ] as const)('each get the answer to their own headers when one differs, asked %s', async (_label, ask, urls) => {
    answerByLogin();
    const linkAuthConfig = twoProviders({ Authorization: OTHER_LOGIN, Accept: 'application/vnd.github+json' });

    const results = await ask(authValidator({ linkAuthConfig }), urls);

    expect(Object.fromEntries(results.map(({ url, statusCode }) => [url, statusCode]))).toEqual({ [HOST]: 200, [MIRROR]: 404 });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it('share it when their headers differ only in order and in the case of the names', async () => {
    answerAlways(200);
    const linkAuthConfig = twoProviders({ accept: 'application/vnd.github+json', authorization: BEARER_TOKEN_TEMPLATE });
    const validator = authValidator({ linkAuthConfig });

    await validator.validateLinks([HOST, MIRROR]);

    expect(await validator.validateLink(MIRROR)).toMatchObject({ cached: true });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('are asked for again with a changed token, and not with the same one', async () => {
    answerAlways(404);
    await authValidator().validateLink(HOST);
    answerAlways(200);

    const changed = authValidator({ linkAuthDeps: { env: { TEST_GH_TOKEN: 'a-token-with-access' } } });

    expect(await changed.validateLink(HOST)).toMatchObject({ status: 'ok', cached: false });
    expect(await authValidator().validateLink(HOST)).toMatchObject({ statusCode: 404, cached: true });
  });
});

describe('ExternalLinkValidator — cache hit preserves LINK_AUTH_* code (regression: do not silently demote to EXTERNAL_URL_DEAD)', () => {
  it('two consecutive 404 fetches yield the same code on cache hit as on miss', async () => {
    answerAlways(404);
    const validator = authValidator();

    const first = await validator.validateLink(HOST);
    const second = await validator.validateLink(HOST);

    // Cache miss: classifier ran against the provider; code is set.
    expect(first.cached).toBe(false);
    expect(first.code).toBe('LINK_AUTH_DEAD_OR_UNAUTHORIZED');

    // Cache hit: classifier re-ran with the same provider, code preserved.
    expect(second.cached).toBe(true);
    expect(second.code).toBe('LINK_AUTH_DEAD_OR_UNAUTHORIZED');
    expect(second.statusCode).toBe(404);

    // Only one network call — the second result really came from cache.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('cache hit re-classifies under the current provider (notFoundMeaning change between runs)', async () => {
    answerAlways(404);

    // First run: notFoundMeaning='ambiguous' → cache-write LINK_AUTH_DEAD_OR_UNAUTHORIZED.
    const v1 = authValidator({ linkAuthConfig: configWithProvider('ambiguous') });
    const ambiguous = await v1.validateLink(HOST);
    expect(ambiguous.code).toBe('LINK_AUTH_DEAD_OR_UNAUTHORIZED');

    // Second run: same cacheDir, but provider's notFoundMeaning flipped to 'dead'.
    // The cache hit must re-classify under the NEW provider, not return the
    // cached cassette's interpretation.
    const v2 = authValidator({ linkAuthConfig: configWithProvider('dead') });
    const dead = await v2.validateLink(HOST);
    expect(dead.cached).toBe(true);
    expect(dead.code).toBe('LINK_AUTH_DEAD');
  });
});

/**
 * Run the same URL through one validator twice against a fixed response.
 *
 * Two runs is the whole point: the first is always a network call, and whether
 * the SECOND one is tells you — without reaching into the cache file — whether
 * the refusal was written down. A single validator is enough because its
 * in-memory map is the same cache the file backs.
 */
async function refuseTwice(
  status: number,
  headers: Record<string, string> = {},
): Promise<{ secondWasCached: boolean; calls: number }> {
  answerAlways(status, headers);
  const validator = authValidator({ osUser: 'throttled' });

  await validator.validateLink(HOST);
  const second = await validator.validateLink(HOST);
  return { secondWasCached: second.cached, calls: mockedFetch.mock.calls.length };
}

describe('ExternalLinkValidator — a transient refusal is never cached', () => {
  // 🚨 The defect this pins: a rate-limited response was written into a cache
  // whose TTL is 24 HOURS, so a throttle that lasts a minute became a day of
  // "broken link" findings that no re-run could clear. The line drawn is
  // between an answer that may pass and one that is a standing answer:
  //
  //   • 429 is transient by definition (RFC 6585 §4) — always.
  //   • 401 is answered by signing in, which a stored one would hide for a day.
  //   • 408 and every 5xx but 501 are about the server at that moment.
  //   • 403 is transient ONLY when the response carries a rate-limit signal.
  //     GitHub documents both shapes it uses: a primary-limit refusal sets
  //     `x-ratelimit-remaining: 0`, a secondary-limit refusal sets
  //     `retry-after`. The RFC 9239-draft spelling `ratelimit-remaining` is
  //     accepted for hosts that use it.
  //   • A bare 403 is a DURABLE permission denial and stays cached — treating
  //     every 403 as transient would refetch every private link every run,
  //     which is the cost this cache exists to avoid.
  //
  // Signals are read from headers only. A body sniff would mean consuming a
  // stream on a path that does not otherwise need it, and matching on prose
  // that a vendor rewrites without notice — while the shapes GitHub actually
  // documents are headers.

  it.each([
    ['429 with no hint', 429, {}],
    ['429 carrying Retry-After', 429, { 'retry-after': '1' }],
    ['403 carrying Retry-After (GitHub secondary limit)', 403, { 'retry-after': '60' }],
    ['403 with x-ratelimit-remaining: 0 (GitHub primary limit)', 403, { 'x-ratelimit-remaining': '0' }],
    ['403 with ratelimit-remaining: 0 (RFC 9239 draft spelling)', 403, { 'ratelimit-remaining': '0' }],
    ['503 carrying Retry-After (a maintenance window)', 503, { 'retry-after': '300' }],
    ['a bare 503', 503, {}],
    ['a 500', 500, {}],
    ['a 408', 408, {}],
    ['a 401 (sign in and it is gone)', 401, {}],
  ])('refetches after %s instead of answering from cache', async (_label, status, headers) => {
    const { secondWasCached } = await refuseTwice(status, headers);

    expect(secondWasCached).toBe(false);
    // And nothing was left on disk for the next RUN to read either.
    expect(fsExists(safePath.join(tempDir, 'auth-throttled', CACHE_FILE))).toBe(false);
  });

  it.each([
    ['a bare 403 (permission denied)', 403, {}],
    ['a 403 whose quota is not exhausted', 403, { 'x-ratelimit-remaining': '4999' }],
    ['a 404', 404, {}],
    ['a 410', 410, {}],
    ['a 501', 501, {}],
  ])('still caches %s', async (_label, status, headers) => {
    const { secondWasCached, calls } = await refuseTwice(status, headers);

    expect(secondWasCached).toBe(true);
    expect(calls).toBe(1);
  });

  // An answer that is kept outlives its cause, so whoever fixed that must be told how to ask again.
  it.each([
    [403, 'dead', 'LINK_AUTH_FORBIDDEN'],
    [404, 'dead', 'LINK_AUTH_DEAD'],
    [410, 'dead', 'LINK_AUTH_DEAD'],
    [404, 'ambiguous', 'LINK_AUTH_DEAD_OR_UNAUTHORIZED'],
  ] as const)('a kept %i with notFoundMeaning=%s has a remedy that names --no-cache', async (status, notFoundMeaning, code) => {
    answerAlways(status);
    const validator = authValidator({ linkAuthConfig: configWithProvider(notFoundMeaning) });

    await validator.validateLink(HOST);

    expect(await validator.validateLink(HOST)).toMatchObject({ code, cached: true });
    expect(CODE_REGISTRY[code].fix).toContain('`--no-cache`');
  });

  it('refetches after a 403 that a forwarding proxy may have given itself', async () => {
    mockedFetch.mockResolvedValue({ ...netAnswer(403), forwarded: true });
    const validator = authValidator();

    await validator.validateLink(HOST);

    expect(await validator.validateLink(HOST)).toMatchObject({ statusCode: 403, cached: false });
  });

  it('refetches a 401 an earlier build stored', async () => {
    answerAlways(200);
    await new ExternalLinkCache(safePath.join(tempDir, 'auth-tester')).set(PROVIDER_REQUEST, 401);

    expect(await authValidator({ osUser: 'tester' }).validateLink(HOST)).toMatchObject({ status: 'ok', cached: false });
  });

  it('says the status of a stored dead link', async () => {
    await new ExternalLinkCache(safePath.join(tempDir, 'auth-tester')).set(PROVIDER_REQUEST, 404);

    expect(await authValidator({ osUser: 'tester' }).validateLink(HOST)).toMatchObject({ error: 'HTTP 404', cached: true });
  });
});

describe('isTransientRefusal', () => {
  it.each([0, 401, 408, 429, 500, 502, 503, 504, 599])('calls %i transient, stored or just given', (status) => {
    expect(isTransientRefusal(status, null)).toBe(true);
    expect(isTransientRefusal(status, netAnswer(status))).toBe(true);
  });

  it.each([200, 403, 404, 410, 501])('calls a plain %i durable, stored or just given', (status) => {
    expect(isTransientRefusal(status, null)).toBe(false);
    expect(isTransientRefusal(status, netAnswer(status))).toBe(false);
  });

  it.each([
    { 'retry-after': '30' },
    { 'x-ratelimit-remaining': '0' },
    { 'ratelimit-remaining': '0' },
    { 'x-rate-limit-remaining': '0' },
  ])('calls a 403 with %o transient', (headers) => {
    expect(isTransientRefusal(403, netAnswer(403, headers))).toBe(true);
  });

  it('calls a 403 with quota left durable', () => {
    expect(isTransientRefusal(403, netAnswer(403, { 'x-ratelimit-remaining': '17' }))).toBe(false);
  });
});

describe('ExternalLinkValidator — auth cache scoping (#113 §6.3)', () => {
  it('files the answer under the rewritten request, and under no hash of a part of it', async () => {
    answerAlways(200);
    const validator = authValidator({ osUser: 'testuser' });
    await validator.validateLink(HOST);

    const written = readFileSync(safePath.join(tempDir, 'auth-testuser', CACHE_FILE), 'utf8');

    expect(Object.keys(JSON.parse(written) as object)).toEqual([requestKey(PROVIDER_REQUEST)]);
    // A hash of a login alone could be compared with another file's, or guessed at by itself.
    for (const part of [HOST, REWRITTEN, TEST_TOKEN, `Bearer ${TEST_TOKEN}`]) {
      expect(written).not.toContain(part);
      expect(written).not.toContain(createHash('sha256').update(part).digest('hex'));
    }
  });

  it('auth cache lives under cacheDir/auth-${osUser} (not the shared anonymous cache)', async () => {
    answerAlways(200);
    const validator = authValidator({ osUser: 'alice' });
    await validator.validateLink(HOST);

    // Auth cache file written under the user-scoped sub-directory.
    expect(fsExists(safePath.join(tempDir, 'auth-alice', CACHE_FILE))).toBe(true);
    // Shared anonymous cache file NOT touched (auth result didn't leak into it).
    expect(fsExists(safePath.join(tempDir, CACHE_FILE))).toBe(false);
  });

  it('two validators with different osUser do NOT share auth-cache state', async () => {
    answerAlways(200);
    const aliceValidator = authValidator({ osUser: 'alice' });
    const bobValidator = authValidator({ osUser: 'bob' });

    const aliceFirst = await aliceValidator.validateLink(HOST);
    const bobFirst = await bobValidator.validateLink(HOST);
    expect(aliceFirst.cached).toBe(false);
    expect(bobFirst.cached).toBe(false); // Bob does NOT see Alice's cache.
    expect(mockedFetch).toHaveBeenCalledTimes(2); // Both ran the network call.

    // But Alice's second call hits Alice's own cache.
    const aliceSecond = await aliceValidator.validateLink(HOST);
    expect(aliceSecond.cached).toBe(true);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  // Table-driven sanitizer test: every pathological osUser must produce a
  // cache directory that lives strictly inside `tempDir`. The exact sanitized
  // form is an implementation detail; the security property is "no escape".
  const SANITIZER_INPUTS = [
    '..',
    '../escaped',
    '.',
    '/',
    String.raw`\..\..`,
    'a/../b',
    '',
    '...',
    '-..-',
  ];
  for (const badUser of SANITIZER_INPUTS) {
    it(`sanitizes path-traversal-shaped osUser ${JSON.stringify(badUser)} (stays inside cacheDir)`, async () => {
      answerAlways(200);
      const validator = authValidator({ osUser: badUser });
      await validator.validateLink(HOST);
      // Whatever the sanitized name is, the resulting auth-* directory must
      // be a direct child of tempDir (no `..` escape, no slash-injected
      // grandchild path).
      const { readdirSync, statSync } = await import('node:fs');
      const entries = readdirSync(tempDir);
      const authDir = entries.find((n) => n.startsWith('auth-'));
      expect(authDir, `no auth-* dir for osUser=${JSON.stringify(badUser)}`).toBeDefined();
      if (authDir === undefined) return; // unreachable; satisfies the type guard
      // The auth dir name must not itself contain a path separator or `..`
      // (defense-in-depth — even if safePath.join cleaned, the persisted
      // directory name shouldn't carry traversal-shaped fragments).
      expect(isSingleFsSegment(authDir)).toBe(true);
      const full = safePath.join(tempDir, authDir);
      expect(statSync(full).isDirectory()).toBe(true);
    });
  }

  it('sanitizes path-traversal characters in osUser', async () => {
    // OS usernames are normally ASCII, but Windows can produce DOMAIN\user
    // forms. The cache directory derivation must not allow '..' or
    // separators to escape the cacheDir.
    answerAlways(200);
    const validator = authValidator({ osUser: '../escaped' });
    await validator.validateLink(HOST);

    // Security property: cache must NOT be written outside tempDir, even
    // though osUser contains `..` and `/`.
    const escapedFile = safePath.join(tempDir, '..', 'escaped', CACHE_FILE);
    expect(fsExists(escapedFile)).toBe(false);

    // Some user-scoped subdirectory of tempDir exists — the exact sanitized
    // form is an implementation detail (slashes → `_`, `..` → `__`), so just
    // assert that the safe target landed inside tempDir.
    const { readdirSync } = await import('node:fs');
    const entries = readdirSync(tempDir);
    const authDir = entries.find((name) => name.startsWith('auth-'));
    expect(authDir).toBeDefined();
    expect(fsExists(safePath.join(tempDir, authDir as string, CACHE_FILE))).toBe(
      true,
    );
  });
});

describe('ExternalLinkValidator — runCommand memoization (#125 review)', () => {
  it('reuses a token-resolution command across N URLs from the same provider', async () => {
    // A provider configured with a command-source token. Validating multiple
    // URLs from the same host must run the command at most once per validator
    // instance — `gh auth token` spawns a subprocess; doing it per-URL is the
    // exact pessimization the review caught.
    let runCommandCalls = 0;
    const provider: Provider = {
      match: { host: 'github.com' },
      rewrite: [
        {
          when: String.raw`^https://github\.com/(?<owner>[^/]+)/(?<repo>[^/]+)/blob/(?<ref>[^/]+)/(?<path>.+)$`,
          to: 'https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${ref}',
        },
      ],
      auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
      token: [{ command: ['gh', 'auth', 'token'] }],
      check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'ambiguous' },
    };

    const validator = new ExternalLinkValidator(tempDir, {
      linkAuthConfig: { providers: [provider] },
      linkAuthDeps: {
        env: {},
        runCommand: (argv) => {
          runCommandCalls++;
          return { success: true, stdout: `tok-${argv.join('-')}` };
        },
      },
    });
    answerAlways(200);

    await validator.validateLink('https://github.com/owner/repo/blob/main/a.md');
    await validator.validateLink('https://github.com/owner/repo/blob/main/b.md');
    await validator.validateLink('https://github.com/owner/repo/blob/main/c.md');

    expect(runCommandCalls).toBe(1);
  });

  it('runs separate commands for distinct argv (different providers do not share)', async () => {
    const calls: string[][] = [];
    const providerA: Provider = {
      match: { host: 'a.example.com' },
      rewrite: [{ when: '^.+$', to: 'https://api.a.example.com' }],
      auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
      token: [{ command: ['cmd-a'] }],
      check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
    };
    const providerB: Provider = {
      ...providerA,
      match: { host: 'b.example.com' },
      rewrite: [{ when: '^.+$', to: 'https://api.b.example.com' }],
      token: [{ command: ['cmd-b'] }],
    };
    const validator = new ExternalLinkValidator(tempDir, {
      linkAuthConfig: { providers: [providerA, providerB] },
      linkAuthDeps: {
        env: {},
        runCommand: (argv) => {
          calls.push([...argv]);
          return { success: true, stdout: 'tok' };
        },
      },
    });
    answerAlways(200);

    await validator.validateLink('https://a.example.com/path');
    await validator.validateLink('https://b.example.com/path');

    expect(calls).toEqual([['cmd-a'], ['cmd-b']]);
  });
});

describe('ExternalLinkValidator — unsupported host falls through', () => {
  it('a URL no provider claims is checked anonymously: no headers, no code', async () => {
    answerAlways(404);

    const result = await authValidator().validateLink('https://not-claimed.example.com/');

    expect(mockedFetch.mock.calls.map(([, , { method, headers }]) => [method, headers])).toEqual([
      ['HEAD', undefined],
      ['GET', undefined],
    ]);
    expect(result.statusCode).toBe(404);
    expect(result.code).toBeUndefined();
  });
});

describe('ExternalLinkValidator — no answer on the authenticated branch', () => {
  it('is reported by its failure, with no LINK_AUTH_* code, and never cached', async () => {
    mockedFetch.mockRejectedValue(new NetError('NET_PROXY', 'proxy failed: said so', NO_REQUEST_MADE));
    const validator = authValidator();

    const first = await validator.validateLink(HOST);
    const second = await validator.validateLink(HOST);

    expect(first).toEqual({
      url: HOST, status: 'error', statusCode: 0, failure: 'NET_PROXY', error: 'proxy failed: said so', cached: false,
    });
    expect(second).toEqual(first);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });
});

describe('ExternalLinkValidator — clearCache and getCacheStats', () => {
  it('getCacheStats returns combined totals from both caches', async () => {
    answerAlways(200);
    const validator = authValidator({ osUser: 'statsuser' });
    // Prime the auth cache with one validated URL.
    await validator.validateLink(HOST);
    const stats = await validator.getCacheStats();
    expect(stats.total).toBeGreaterThanOrEqual(1);
    expect(typeof stats.expired).toBe('number');
  });

  it('clearCache wipes both caches — next validateLink is a fresh fetch, not a hit', async () => {
    answerAlways(200);
    const validator = authValidator({ osUser: 'clearuser' });
    // First call — cache miss.
    const first = await validator.validateLink(HOST);
    expect(first.cached).toBe(false);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    // Second call — cache hit.
    const second = await validator.validateLink(HOST);
    expect(second.cached).toBe(true);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    // Clear, then re-validate — cache gone, must fetch again.
    await validator.clearCache();
    const third = await validator.validateLink(HOST);
    expect(third.cached).toBe(false);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });
});

describe('ExternalLinkValidator — resolveOsUser (no osUser option)', () => {
  it('omitting osUser does not throw — an auth-* directory is created under cacheDir', async () => {
    // When osUser is omitted the constructor asks who runs this process. This verifies the
    // default path runs without error and produces the expected directory layout.
    answerAlways(200);
    const validator = authValidator();
    await validator.validateLink(HOST);
    const { readdirSync } = await import('node:fs');
    const entries = readdirSync(tempDir);
    expect(entries.some((e) => e.startsWith('auth-'))).toBe(true);
  });
});
