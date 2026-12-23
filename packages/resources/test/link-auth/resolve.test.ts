import { describe, expect, it } from 'vitest';

import {
  type LinkAuthConfig,
  type Provider,
  resolveAuthenticatedUrl,
  type ResolveOutcome,
} from '../../src/link-auth/resolve.js';

function assertHasFetch(
  outcome: ResolveOutcome,
): asserts outcome is Extract<ResolveOutcome, { fetchUrl: string }> {
  if (!('fetchUrl' in outcome)) {
    throw new Error(`expected fetch outcome, got: ${JSON.stringify(outcome)}`);
  }
}

const BEARER_TOKEN_TEMPLATE = 'Bearer ${token}';
const GITHUB_RAW_ACCEPT = 'application/vnd.github.raw';
/** Distinctive enough that finding it in a message is a leak and nothing else. */
const LEAK_CANARY = 'ghp_leakcanary_0123456789abcdef';

/**
 * Build the example.com provider used by the "token capture vs resolved
 * token" precedence tests. Both the auth.headers and fetch.headers tests use
 * the same regex-with-`token`-capture-group shape — extracted to one helper
 * so the two tests don't repeat the rewrite + token + check blocks.
 */
function exampleCaptureProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    match: { host: 'example.com' },
    rewrite: [
      {
        when: String.raw`^https://example\.com/(?<token>.+)$`,
        to: 'rewritten/${token}',
      },
    ],
    auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
    token: [{ env: 'REAL_TOKEN' }],
    check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
    ...overrides,
  };
}

const EXAMPLE_CAPTURE_URL = 'https://example.com/url-part-not-a-token';
const EXAMPLE_REAL_TOKEN_ENV = { env: { REAL_TOKEN: 'actual-secret' } };

function githubProvider(opts: Partial<Provider> = {}): Provider {
  return {
    match: { host: 'github.com' },
    rewrite: [
      {
        when: String.raw`^https://github\.com/(?<owner>[^/]+)/(?<repo>[^/]+)/(?:blob|tree)/(?<ref>[^/]+)/(?<path>.+)$`,
        to: 'https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${ref}',
      },
    ],
    auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
    token: [{ env: 'GITHUB_TOKEN' }],
    check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'ambiguous' },
    ...opts,
  };
}

const GITHUB_BLOB_URL = 'https://github.com/acme/widgets/blob/main/docs/api.md';

/** Assert the outcome is `provider-error` and hand back its reason. */
function providerErrorReason(outcome: ResolveOutcome): string {
  expect('outcome' in outcome && outcome.outcome).toBe('provider-error');
  return 'outcome' in outcome && outcome.outcome === 'provider-error' ? outcome.reason : '';
}
const GITHUB_CONTENTS_URL =
  'https://api.github.com/repos/acme/widgets/contents/docs/api.md?ref=main';

describe('resolveAuthenticatedUrl', () => {
  describe('happy path — provider claims, rewrite matches, token resolves', () => {
    it('returns {fetchUrl, headers} for a github URL with env-resolved token', () => {
      const config: LinkAuthConfig = { providers: [githubProvider()] };
      const result = resolveAuthenticatedUrl(GITHUB_BLOB_URL, config, {
        env: { GITHUB_TOKEN: 'ghp_abc' },
      });
      assertHasFetch(result);
      expect(result.fetchUrl).toBe(GITHUB_CONTENTS_URL);
      expect(result.headers).toEqual({ Authorization: 'Bearer ghp_abc' });
    });

    it('header templates can reference regex captures alongside ${token}', () => {
      const provider = githubProvider({
        auth: {
          headers: {
            Authorization: BEARER_TOKEN_TEMPLATE,
            'X-Owner': '${owner}',
          },
        },
      });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(result.headers['X-Owner']).toBe('acme');
      expect(result.headers['Authorization']).toBe('Bearer t');
    });

    it('resolves the SharePoint-shape macro end-to-end (vars + base64url + Graph URL)', () => {
      const sharepointProvider: Provider = {
        match: { host: '*.sharepoint.com', excludeHost: ['*-my.sharepoint.com'] },
        rewrite: [
          {
            when: '^(?<u>https://.+)$',
            vars: { shareId: 'u!${base64url(u)}' },
            to: 'https://graph.microsoft.com/v1.0/shares/${shareId}/driveItem',
          },
        ],
        auth: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
        token: [{ env: 'GRAPH_TOKEN' }],
        check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
      };
      const result = resolveAuthenticatedUrl(
        'https://contoso.sharepoint.com/sites/Eng/spec.docx',
        { providers: [sharepointProvider] },
        { env: { GRAPH_TOKEN: 'graph-tok' } },
      );
      assertHasFetch(result);
      // Pinned externally: base64url of the SharePoint URL above.
      // Computed via Buffer.from(url, 'utf8').toString('base64url').
      expect(result.fetchUrl).toBe(
        'https://graph.microsoft.com/v1.0/shares/u!aHR0cHM6Ly9jb250b3NvLnNoYXJlcG9pbnQuY29tL3NpdGVzL0VuZy9zcGVjLmRvY3g/driveItem',
      );
      expect(result.headers['Authorization']).toBe('Bearer graph-tok');
    });
  });

  describe('outcome: unsupported', () => {
    it('returns unsupported when no provider claims the host', () => {
      const config: LinkAuthConfig = { providers: [githubProvider()] };
      const result = resolveAuthenticatedUrl('https://elsewhere.example/x', config);
      expect(result).toEqual({ outcome: 'unsupported' });
    });

    it('returns unsupported when host matches but no rewrite rule matches', () => {
      const provider = githubProvider({
        rewrite: [{ when: '^never://.+$', to: 'x' }],
      });
      const result = resolveAuthenticatedUrl(GITHUB_BLOB_URL, { providers: [provider] });
      expect(result).toEqual({ outcome: 'unsupported' });
    });

    it('returns unsupported for an empty providers array', () => {
      const result = resolveAuthenticatedUrl(GITHUB_BLOB_URL, { providers: [] });
      expect(result).toEqual({ outcome: 'unsupported' });
    });

    it('returns unsupported for a malformed URL', () => {
      const config: LinkAuthConfig = { providers: [githubProvider()] };
      const result = resolveAuthenticatedUrl('not a url', config);
      expect(result).toEqual({ outcome: 'unsupported' });
    });
  });

  describe('outcome: unverified', () => {
    it('returns unverified when host + rewrite match but no token source resolves', () => {
      const provider = githubProvider({ token: [{ env: 'GITHUB_TOKEN' }] });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: {} },
      );
      expect(result).toMatchObject({ outcome: 'unverified' });
      if ('reason' in result) {
        expect(typeof result.reason).toBe('string');
        expect(result.reason.length).toBeGreaterThan(0);
      }
    });

    it('returns unverified when the provider ships with an empty token list (SharePoint case)', () => {
      const provider = githubProvider({ token: [] });
      const result = resolveAuthenticatedUrl(GITHUB_BLOB_URL, { providers: [provider] });
      expect(result).toMatchObject({ outcome: 'unverified' });
    });
  });

  describe('multiple providers — first claiming-by-host wins', () => {
    it('iterates providers in order; first matching host claims the URL', () => {
      const claiming = githubProvider();
      const other: Provider = {
        match: { host: 'other.com' },
        rewrite: [{ when: '^.+$', to: 'wrong' }],
        auth: { headers: {} },
        token: [],
        check: { method: 'GET', aliveStatus: [200], notFoundMeaning: 'dead' },
      };
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [other, claiming] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(result.fetchUrl).toBe(GITHUB_CONTENTS_URL);
    });
  });

  describe('security and prototype defense', () => {
    it('the resolved token takes precedence over a regex capture named "token" in header templates', () => {
      // If a rewrite rule captures a group named "token", that capture would
      // appear in the merged header context. The RESOLVED token must win for
      // headers — otherwise URL-derived data could leak into Authorization.
      const result = resolveAuthenticatedUrl(
        EXAMPLE_CAPTURE_URL,
        { providers: [exampleCaptureProvider()] },
        EXAMPLE_REAL_TOKEN_ENV,
      );
      assertHasFetch(result);
      // The URL captures "url-part-not-a-token" and uses it for the rewrite.
      expect(result.fetchUrl).toBe('rewritten/url-part-not-a-token');
      // But the Authorization header uses the RESOLVED token, not the capture.
      expect(result.headers['Authorization']).toBe('Bearer actual-secret');
    });

    it('returned headers map has null prototype', () => {
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [githubProvider()] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(Object.getPrototypeOf(result.headers)).toBeNull();
    });
  });

  describe('provider.fetch (content-fetch header override, §6.2)', () => {
    it('omits fetchHeaders when provider has no fetch block', () => {
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [githubProvider()] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(result.fetchHeaders).toBeUndefined();
    });

    it('returns fetchHeaders, expanded against the same context as auth.headers', () => {
      // GitHub example from §6.2: check uses application/vnd.github+json (returns
      // 200 for >1 MiB files but omits bytes); content fetch uses
      // application/vnd.github.raw to stream the bytes inline.
      const provider = githubProvider({
        fetch: {
          headers: {
            Authorization: BEARER_TOKEN_TEMPLATE,
            Accept: GITHUB_RAW_ACCEPT,
          },
        },
      });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: { GITHUB_TOKEN: 'ghp_xyz' } },
      );
      assertHasFetch(result);
      expect(result.fetchHeaders).toEqual({
        Authorization: 'Bearer ghp_xyz',
        Accept: GITHUB_RAW_ACCEPT,
      });
    });

    it('fetchHeaders templates can reference regex captures alongside ${token}', () => {
      const provider = githubProvider({
        fetch: {
          headers: {
            Authorization: BEARER_TOKEN_TEMPLATE,
            'X-Fetch-Owner': '${owner}',
          },
        },
      });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(result.fetchHeaders?.['X-Fetch-Owner']).toBe('acme');
      expect(result.fetchHeaders?.['Authorization']).toBe('Bearer t');
    });

    it('resolved token wins over a regex capture named "token" in fetch.headers too', () => {
      // Same precedence discipline as auth.headers — URL-derived data must never
      // leak into Authorization, regardless of which header block reads it.
      const provider = exampleCaptureProvider({
        fetch: { headers: { Authorization: BEARER_TOKEN_TEMPLATE } },
      });
      const result = resolveAuthenticatedUrl(
        EXAMPLE_CAPTURE_URL,
        { providers: [provider] },
        EXAMPLE_REAL_TOKEN_ENV,
      );
      assertHasFetch(result);
      expect(result.fetchHeaders?.['Authorization']).toBe('Bearer actual-secret');
    });

    it('returned fetchHeaders map has null prototype', () => {
      const provider = githubProvider({
        fetch: { headers: { Accept: GITHUB_RAW_ACCEPT } },
      });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: { GITHUB_TOKEN: 't' } },
      );
      assertHasFetch(result);
      expect(Object.getPrototypeOf(result.fetchHeaders)).toBeNull();
    });

    it('unverified short-circuit when fetch.headers present but token missing', () => {
      // fetch.headers existing shouldn't cause the engine to "succeed" without
      // a token — the unverified path must still trigger when no token source
      // resolves, regardless of whether fetch.headers is configured.
      const provider = githubProvider({
        fetch: { headers: { Accept: GITHUB_RAW_ACCEPT } },
      });
      const result = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [provider] },
        { env: {} },
      );
      expect('outcome' in result && result.outcome).toBe('unverified');
    });
  });

  describe('a provider that fails on one link degrades that link, it does not kill the run', () => {
    // `validateLink` calls this function outside any try/catch, so anything
    // that escapes here takes down `vat resources validate` and `vat audit`
    // for the whole tree. A provider failing on one URL is a finding about
    // that link, not a process-ending event — the engine owns that boundary
    // because it is the only place that knows the difference.
    //
    // 🔑 The outcome is `provider-error`, NOT `unverified`. `unverified` means
    // "no token" and its registry remedy invites `ignore` for token-less CI
    // lanes; a provider that could not build a request is a different fact, and
    // reporting it under the ignorable code is how a config defect went green.
    // Statically knowable defects (an uncompilable `when`, an unknown transform,
    // a template naming an undeclared capture) are refused at CONFIG time by
    // `buildLinkAuthEngineConfig`; the engine still cannot throw, because it is
    // a public API a caller can hand a hand-built config to.
    const TOKEN_ENV = { env: { GITHUB_TOKEN: 'ghp_notreal' } };

    it.each([
      [
        'an optional capture that did not participate, read by the `to` template',
        // Knowable only per URL: the static check sees `query` declared, and this
        // URL has no query string, so the group is absent from the captures.
        githubProvider({
          rewrite: [
            {
              when: String.raw`^https://github\.com/(?<path>[^?]+)(?<query>\?.*)?$`,
              to: 'https://x/${path}${query}',
            },
          ],
        }),
      ],
      [
        'a `to` template with an unterminated ${',
        githubProvider({
          rewrite: [{ when: String.raw`^https://github\.com/(?<path>.+)$`, to: 'https://x/${path' }],
        }),
      ],
      [
        'a `to` template naming a capture that does not exist',
        githubProvider({
          rewrite: [{ when: String.raw`^https://github\.com/(?<path>.+)$`, to: 'https://x/${nope}' }],
        }),
      ],
      [
        'a `when` regex that does not compile',
        githubProvider({ rewrite: [{ when: '([unclosed', to: 'https://x/' }] }),
      ],
      [
        'a header template calling an unknown transform',
        githubProvider({ auth: { headers: { Authorization: 'Bearer ${rot13(token)}' } } }),
      ],
      [
        'a `match.host` glob longer than picomatch accepts (the pre-try throw)',
        // picomatch refuses a pattern over 65 536 bytes with a SyntaxError.
        // `selectProvider` used to run BEFORE the try, so this one escaped
        // while every other provider-config error was caught — and the
        // docstring said "does not throw" over both.
        githubProvider({ match: { host: 'a'.repeat(70_000) } }),
      ],
      [
        'a `vars` name colliding with a capture',
        githubProvider({
          rewrite: [
            {
              when: String.raw`^https://github\.com/(?<path>.+)$`,
              vars: { path: '${path}' },
              to: 'https://x/${path}',
            },
          ],
        }),
      ],
    ])('returns provider-error instead of throwing for %s', (_label, provider) => {
      let outcome: ResolveOutcome | undefined;
      expect(() => {
        outcome = resolveAuthenticatedUrl(GITHUB_BLOB_URL, { providers: [provider] }, TOKEN_ENV);
      }).not.toThrow();
      expect(outcome).toBeDefined();
      if (outcome !== undefined) providerErrorReason(outcome);
    });

    it('keeps "no token resolved" as unverified — the two outcomes must not merge', () => {
      const outcome = resolveAuthenticatedUrl(
        GITHUB_BLOB_URL,
        { providers: [githubProvider()] },
        { env: {} },
      );
      expect('outcome' in outcome && outcome.outcome).toBe('unverified');
    });

    it('the reason names the provider host and the underlying error', () => {
      const provider = githubProvider({
        rewrite: [{ when: String.raw`^https://github\.com/(?<path>.+)$`, to: 'https://x/${nope}' }],
      });
      const reason = providerErrorReason(
        resolveAuthenticatedUrl(GITHUB_BLOB_URL, { providers: [provider] }, TOKEN_ENV),
      );
      expect(reason).toContain('github.com');
      expect(reason).toContain('nope');
    });

    it('the reason quotes the TEMPLATE, never a substituted value — so nothing needs scrubbing', () => {
      // The reason string reaches stdout. Every failure the engine can report
      // is a question about the template, the pattern or a name, so its text
      // carries neither the resolved token nor a URL capture. This pins that
      // property for every arm above at once: a future error that interpolated
      // a rendered header (or a capture) would surface here as a canary in the
      // reason. There is deliberately no redaction call in the engine to hide
      // behind — rendered values meet outside error text only in the transport,
      // which owns that redaction.
      const capturedCanary = 'captured-value-canary';
      const provider = githubProvider({
        rewrite: [
          {
            when: String.raw`^https://github\.com/(?<path>[^?]+)(?<query>\?.*)?$`,
            to: 'https://x/${path}${query}',
          },
        ],
      });
      const outcome = resolveAuthenticatedUrl(
        `https://github.com/${capturedCanary}`,
        { providers: [provider] },
        { env: { GITHUB_TOKEN: LEAK_CANARY } },
      );
      const reason = providerErrorReason(outcome);
      // Positive control: the reason is about the template that failed.
      expect(reason).toContain('${path}${query}');
      expect(reason).not.toContain(LEAK_CANARY);
      expect(reason).not.toContain(capturedCanary);
    });
  });
});
