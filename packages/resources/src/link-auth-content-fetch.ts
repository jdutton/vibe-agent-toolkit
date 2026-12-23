/**
 * Fetch a document's content through a `resources.linkAuth` provider: the engine picks the provider,
 * rewrites the URL and resolves the token, and one request is made with the result.
 *
 * A login never reaches an origin the provider did not name, and never reaches a message: the
 * request is `fetch` from `@vibe-agent-toolkit/utils/net`, which drops every header here when a
 * redirect leaves the first URL's scheme, host or port, and whose errors hold no URL, header or
 * login.
 *
 * Resolving a token can start a process (`gh auth token`). To fetch many URLs, wrap the `deps` once
 * with `wrapLinkAuthDepsWithMemo` and pass them to every call, so each command runs once.
 */

import { fetch, type NetRequest } from '@vibe-agent-toolkit/utils/net';

import { resolveAuthenticatedUrl, type LinkAuthConfig, type ResolveOutcome } from './link-auth/resolve.js';
import { type LinkAuthDeps } from './link-auth-deps-memo.js';
import { CONNECT_TIMEOUT_MS, MAX_AUTHENTICATED_REDIRECTS, RESPONSE_TIMEOUT_MS, RETRIES } from './link-request-limits.js';

export interface FetchAuthenticatedOptions {
  /** Token-resolution dependencies (env map, runCommand). Default: engine defaults. */
  readonly deps?: LinkAuthDeps;
  /** Ends the call, a wait between retries included, with a `NET_ABORTED` failure. */
  readonly signal?: AbortSignal;
}

/** What the server said about the bytes. A header it did not send is `null`. */
export interface ContentMetadata {
  readonly status: number;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** Epoch ms when the body had been read. */
  readonly fetchedAt: number;
  /** The URL the provider rewrote the document's to. */
  readonly rewrittenUrl: string;
}

export type ContentFetchResult =
  | {
      /** `null` when the body was not read: the answer was outside 2xx and its body encoded. */
      readonly bytes: Uint8Array | null;
      readonly metadata: ContentMetadata;
    }
  | { readonly outcome: 'unsupported' }
  | { readonly outcome: 'unverified'; readonly reason: string }
  | { readonly outcome: 'provider-error'; readonly reason: string };

type FetchPlan = Extract<ResolveOutcome, { fetchUrl: string }>;

const MIB = 1024 * 1024;

/** The bounds on one call. The body is held in memory, so it has a size limit as well as a time limit. */
const CONTENT_REQUEST = {
  method: 'GET',
  // GitHub, for one, refuses a request that names no agent.
  userAgent: 'vibe-agent-toolkit (+https://github.com/jdutton/vibe-agent-toolkit)',
  maxRedirects: MAX_AUTHENTICATED_REDIRECTS,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  // A 429 that does not say how long to wait is the answer.
  retry429: { times: RETRIES },
  body: { maxBytes: 100 * MIB, idleMs: 30_000, totalMs: 300_000 },
} as const satisfies NetRequest;

/**
 * An engine outcome that is not a plan, under its own name. `provider-error` must not become
 * `unsupported`: a caller that then fetches anonymously would do so for a URL the adopter configured
 * a login for. The `never` makes a new engine outcome a type error here.
 */
function shortCircuit(failure: Exclude<ResolveOutcome, FetchPlan>): Exclude<ContentFetchResult, { metadata: ContentMetadata }> {
  switch (failure.outcome) {
    case 'unsupported': {
      return { outcome: 'unsupported' };
    }
    case 'unverified': {
      return { outcome: 'unverified', reason: failure.reason };
    }
    case 'provider-error': {
      return { outcome: 'provider-error', reason: failure.reason };
    }
    default: {
      const exhaustive: never = failure;
      throw new Error(`fetchAuthenticated: unhandled engine outcome ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** Whether the engine planned a request. An own property: an inherited `fetchUrl` is not a plan. */
const isPlan = (outcome: ResolveOutcome): outcome is FetchPlan => Object.hasOwn(outcome, 'fetchUrl');

/**
 * Fetch `url`'s content with the login its provider configures.
 *
 * @param url - The document's URL, as a link to it is written
 * @param config - The expanded providers (`buildLinkAuthEngineConfig`)
 * @param options - Token resolution and cancellation
 * @returns The metadata of whatever the server answered, a 404 or a 500 included, with its bytes, or
 *   `null` for a body that was not read; or why no request was made
 * @throws NetError when there is no answer to return, by `code`
 */
export async function fetchAuthenticated(
  url: string,
  config: LinkAuthConfig,
  options: FetchAuthenticatedOptions = {},
): Promise<ContentFetchResult> {
  const plan = resolveAuthenticatedUrl(url, config, options.deps);
  if (!isPlan(plan)) return shortCircuit(plan);

  const { status, headers, body } = await fetch('webContent', plan.fetchUrl, {
    ...CONTENT_REQUEST,
    // The headers for content win: GitHub's `Accept` for a check answers without the bytes.
    headers: { ...plan.headers, ...plan.fetchHeaders },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return {
    bytes: body,
    metadata: {
      status,
      contentType: headers['content-type'] ?? null,
      etag: headers['etag'] ?? null,
      lastModified: headers['last-modified'] ?? null,
      fetchedAt: Date.now(),
      rewrittenUrl: plan.fetchUrl,
    },
  };
}
