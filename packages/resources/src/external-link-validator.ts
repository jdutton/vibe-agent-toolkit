import type { IssueCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { operatorUserName } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, type NetErrorCode, type NetRequest, type NetResponse } from '@vibe-agent-toolkit/utils/net';

import { ExternalLinkCache } from './external-link-cache.js';
import {
  resolveAuthenticatedUrl,
  type LinkAuthConfig,
  type ResolveOutcome,
} from './link-auth/resolve.js';
import { classifyAuthenticatedResponse } from './link-auth-classify.js';
import { type LinkAuthDeps, wrapLinkAuthDepsWithMemo } from './link-auth-deps-memo.js';

/** The user the authenticated cache belongs to. */
function resolveOsUser(): string {
  const name = operatorUserName();
  if (name !== undefined) return name;
  // Two users on one host who both end up here share the cache, so say it once.
  // An adopter whose container clears these variables can set `USER=container-name`.
  warnDefaultUserFallbackOnce();
  return 'default';
}

let defaultUserWarned = false;
function warnDefaultUserFallbackOnce(): void {
  if (defaultUserWarned) return;
  defaultUserWarned = true;
  console.warn(
    "[vat] linkAuth: could not determine an OS user via os.userInfo() or USER/USERNAME env; " +
      "scoping auth cache to 'default'. Two users on this host would share auth-cached results — " +
      'set the USER env var explicitly to scope per-user.',
  );
}

/**
 * Make an OS username safe for use as a directory component. Replaces path
 * separators (`/`, `\`), the parent-directory shorthand (`..`), and other
 * characters that could escape the cacheDir. Windows can produce
 * `DOMAIN\user` forms; tests inject pathological values like `../escaped`.
 */
function sanitizeOsUser(user: string): string {
  // Replace any character outside `[A-Za-z0-9._-]` with `_`. Then collapse any
  // remaining `..` so a name like `..foo` cannot recombine into a traversal.
  const replaced = user.replaceAll(/[^A-Za-z0-9._-]/g, '_').replaceAll('..', '__');
  return replaced.length > 0 ? replaced : 'default';
}

/**
 * The single definition of "this HTTP status means the link is alive" for the
 * anonymous path.
 *
 * This is an exact-membership allowlist, not a range. Statuses inside [200,400)
 * but absent here (201, 202, 204, 300, 303, 304, …) are deliberately *not*
 * alive — a 304 or a 300 is not evidence the target exists in the form the
 * link claims.
 */
const ALIVE_STATUS_CODES: ReadonlySet<number> = new Set([200, 206, 301, 302, 307, 308]);

/**
 * Is this status "alive" on the anonymous path?
 *
 * Used by BOTH the fresh-fetch path and the cache-read path. These must never diverge: the
 * cache is persistent with a multi-hour TTL, so two definitions means a link
 * fails on the first run and silently self-heals on the second — the flip
 * disappears on exactly the retry you would run to reproduce it.
 */
export function isAliveStatus(statusCode: number): boolean {
	return ALIVE_STATUS_CODES.has(statusCode);
}

/**
 * Header names whose value `0` means "you have spent your quota".
 *
 * Three spellings because three families ship: GitHub and most of the REST
 * ecosystem use `x-ratelimit-remaining`, the RFC 9239 draft standardised
 * `ratelimit-remaining`, and X/Twitter-lineage APIs hyphenate `rate-limit`.
 * In lower case, as an answer's header names are.
 */
const QUOTA_REMAINING_HEADERS: readonly string[] = [
	'x-ratelimit-remaining',
	'ratelimit-remaining',
	'x-rate-limit-remaining',
];

/**
 * Is this an answer that may soon pass, so that it must not be stored or read back?
 *
 * An entry answers for `cacheTtlHours`, 24 by default. Storing an answer that
 * passes gives a day of "broken link" findings that running again cannot clear;
 * not storing one that stays costs a request per run. Both lanes ask this one
 * function, for a new answer and for a stored one.
 *
 * - No answer at all (`0`) says nothing about the link.
 * - 401: the fix is to sign in, and a stored one would hide that it worked.
 * - 408, 429 and every 5xx are about the server at that moment. 501 is not: it
 *   does not support the request.
 * - 403 is mostly a standing refusal, and is stored. It may pass when it says
 *   "rate limited": GitHub sends `x-ratelimit-remaining: 0` for its primary limit
 *   and `retry-after` for its secondary one. It may also be the refusal of a proxy
 *   that answers in the target's place, which says nothing about the link.
 *
 * Only the status and the headers are read: a body's wording changes without notice.
 *
 * @param statusCode - The status, or `0` for no answer
 * @param answer - The answer itself; `null` for a stored entry, which keeps only
 *   the status, so a stored 403 reads as a standing one
 */
export function isTransientRefusal(
	statusCode: number,
	answer: Pick<NetResponse, 'headers' | 'forwarded'> | null,
): boolean {
	if (TRANSIENT_STATUS_CODES.has(statusCode)) return true;
	if (statusCode >= 500 && statusCode < 600) return statusCode !== 501;
	if (statusCode !== 403 || answer === null) return false;
	const { headers, forwarded } = answer;
	return forwarded || headers['retry-after'] !== undefined || QUOTA_REMAINING_HEADERS.some((name) => headers[name]?.trim() === '0');
}

/** The statuses below 500 that may pass whatever else the answer says; `0` is no answer. */
const TRANSIENT_STATUS_CODES: ReadonlySet<number> = new Set([0, 401, 408, 429]);

type VerifiedPlan = Extract<ResolveOutcome, { fetchUrl: string }>;

/**
 * What is wrong with a link that was answered. Made from the status every time: a
 * stored entry's text may be another version's.
 */
const deadMessage = (statusCode: number): string => `HTTP ${String(statusCode)}`;

/**
 * Build a LinkValidationResult from a status code by re-classifying it under
 * the current run's provider `check` block. Used by both the cache-hit and
 * cache-miss paths so the two produce identical results for the same
 * `(url, provider)` pair — the cache only persists `statusCode`, not the
 * derived `code`, so the code must be re-derived on every read.
 */
function buildAuthResult(
	originalUrl: string,
	statusCode: number,
	plan: VerifiedPlan,
	cached: boolean,
): LinkValidationResult {
	const classified = classifyAuthenticatedResponse(statusCode, plan.check);
	const result: LinkValidationResult = {
		url: originalUrl,
		status: classified?.outcome === 'alive' ? 'ok' : 'error',
		statusCode,
		failure: null,
		cached,
	};
	if (classified?.code != null) {
		result.code = classified.code;
	}
	if (result.status === 'error') {
		result.error = deadMessage(statusCode);
	}
	return result;
}

/** The anonymous lane's result for a status, the same whether it was just given or cached. */
function anonymousResult(url: string, statusCode: number, cached: boolean): LinkValidationResult {
	const answered = { url, statusCode, failure: null, cached };
	if (isAliveStatus(statusCode)) return { ...answered, status: 'ok' };
	return { ...answered, status: 'error', error: deadMessage(statusCode) };
}

/** The result of a check that got no answer, on either lane. */
function failedResult(url: string, { statusCode, failure, error }: Extract<Checked, { error: string }>): LinkValidationResult {
	return { url, status: 'error', statusCode, failure, error, cached: false };
}

/** The time allowed to connect, a proxy's tunnel and TLS included. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long to wait on a 429 that does not say. */
const UNSPECIFIED_RETRY_MS = 60_000;
/** Redirects followed on each lane; one more is a failure. */
const MAX_REDIRECTS = 8;
const MAX_AUTHENTICATED_REDIRECTS = 5;

/**
 * An answer's status, or why there is none. Nothing said about the link is not
 * something to remember, so a failure (`statusCode: 0`) is never cached.
 *
 * A proxy that fails or refuses is a failure only where it can be told from the
 * target. For a plain `http:` link the proxy answers in the target's place, so a
 * 403 or a 502 of its own is reported as the target's, but not stored.
 */
type Checked =
	| { readonly statusCode: number; readonly answer: NetResponse; readonly failure: null }
	| { readonly statusCode: 0; readonly failure: NetErrorCode; readonly error: string };

/** Make one check's request. A `NetError`'s text holds no URL, header or login, so it can be shown as it is. */
async function check(url: string, request: Omit<NetRequest, 'body' | 'connectTimeoutMs'>): Promise<Checked> {
	try {
		const answer = await fetch('webCheck', url, {
			...request,
			connectTimeoutMs: CONNECT_TIMEOUT_MS,
			body: 'discard',
		});
		return { statusCode: answer.status, answer, failure: null };
	} catch (error) {
		if (!(error instanceof NetError)) throw error;
		return { statusCode: 0, failure: error.code, error: error.message };
	}
}

/** `url` as it is requested: a link that names no scheme (`//host/x`) is asked for over https. */
function withScheme(url: string): string {
	return url.startsWith('//') ? `https:${url}` : url;
}

/**
 * Configuration options for external link validation
 */
export interface ExternalLinkValidatorOptions {
	/** Time-to-live for cache entries in hours (default: 24) */
	cacheTtlHours?: number;
	/** Time a server gets to answer each request, in milliseconds (default: 3000) */
	timeout?: number;
	/** How often a 429 is asked again (default: 2) */
	retries?: number;
	/** User agent string for requests (default: generic) */
	userAgent?: string;
	/**
	 * Optional linkAuth config. When set, URLs whose host is
	 * claimed by a provider in this config are requested with its headers. URLs no
	 * provider claims are checked anonymously.
	 */
	linkAuthConfig?: LinkAuthConfig;
	/**
	 * Override the linkAuth engine's token-resolution dependencies (env map +
	 * runCommand). Defaults to reading `process.env` and running real commands
	 * via `safeExecSync`. Tests inject a deterministic env; advanced adopters
	 * usually leave unset.
	 */
	linkAuthDeps?: LinkAuthDeps;
	/**
	 * OS user to scope the authenticated cache by (design §6.3). Defaults to
	 * the account's name with env-var fallbacks. Tests inject a fixed
	 * value; production callers omit.
	 */
	osUser?: string;
}

/**
 * Result of validating a single external link
 */
export interface LinkValidationResult {
	/** The URL that was validated */
	url: string;
	/** Validation status: 'ok' = working, 'error' = broken */
	status: 'ok' | 'error';
	/** HTTP status code (e.g., 200, 404), or 0 when there was no answer */
	statusCode: number;
	/** Why there was no answer; `null` when there was one, or when none was asked for */
	failure: NetErrorCode | null;
	/** Error message if validation failed */
	error?: string;
	/** Whether result came from cache */
	cached: boolean;
	/**
	 * Set when the authenticated branch classified the response (design §7).
	 * Consumers use this directly instead of mapping `failure` to a code, so
	 * `notFoundMeaning`-dependent routing (404 → `LINK_AUTH_DEAD` vs
	 * `LINK_AUTH_DEAD_OR_UNAUTHORIZED`) reflects the matched provider's config.
	 *
	 * Invariant: `code` is set iff the URL hit the authenticated branch AND
	 * the outcome maps to a `LINK_AUTH_*` code per §7 (`unverified`, or any
	 * classified status: `unauthorized`, `forbidden`, `dead`,
	 * `dead_or_unauthorized`). Unset on the anonymous path,
	 * on `unsupported` (no provider claimed the host), and on classifier-`null`
	 * statuses (5xx, unclassified) where the consumer's own mapping
	 * (`EXTERNAL_URL_*`) is the correct fallback.
	 */
	code?: IssueCode;
}

/**
 * Validates external URLs in markdown content
 *
 * Each link is requested through the one network path, `utils/net`, and its
 * answer is kept for the cache's life.
 *
 * Example:
 * ```typescript
 * const validator = new ExternalLinkValidator('/tmp/cache', {
 *   cacheTtlHours: 24,
 *   timeout: 3000,
 * });
 *
 * const result = await validator.validateLink('https://example.com');
 * if (result.status === 'error') {
 *   console.error(`Broken link: ${result.url} - ${result.error}`);
 * }
 * ```
 */
export class ExternalLinkValidator {
	private readonly cache: ExternalLinkCache;
	/**
	 * Auth-branch cache — scoped to a per-OS-user subdirectory of `cacheDir`
	 * (design §6.3) so two users on a shared machine never read each other's
	 * authenticated results. Distinct from `cache` (the anonymous cache, which
	 * stays shared across users).
	 */
	private readonly authCache: ExternalLinkCache;
	private readonly options: {
		cacheTtlHours: number;
		timeout: number;
		retries: number;
		userAgent: string;
	};
	private readonly linkAuthConfig: LinkAuthConfig | undefined;
	private readonly linkAuthDeps: LinkAuthDeps;

	/**
	 * Create a new external link validator
	 *
	 * @param cacheDir - Directory for storing cache
	 * @param options - Validation options
	 */
	constructor(cacheDir: string, options: ExternalLinkValidatorOptions = {}) {
		this.options = {
			cacheTtlHours: options.cacheTtlHours ?? 24,
			timeout: options.timeout ?? 3000,
			retries: options.retries ?? 2,
			userAgent:
				options.userAgent ??
				'Mozilla/5.0 (compatible; VAT-LinkChecker/1.0; +https://github.com/jdutton/vibe-agent-toolkit)',
		};

		this.linkAuthConfig = options.linkAuthConfig;
		// Wrap the configured runCommand (or the engine's default) with a memo
		// keyed by stringified argv so each unique token-resolution command runs
		// at most once per validator instance. Validating N links to the same
		// host previously re-resolved the token N times — including subprocess
		// spawns for `command` sources. Treat all token
		// resolvers as expensive; the memo's lifetime equals one validate() run.
		this.linkAuthDeps = wrapLinkAuthDepsWithMemo(options.linkAuthDeps);

		this.cache = new ExternalLinkCache(cacheDir, this.options.cacheTtlHours);

		const osUser = sanitizeOsUser(options.osUser ?? resolveOsUser());
		const authCacheDir = safePath.join(cacheDir, `auth-${osUser}`);
		this.authCache = new ExternalLinkCache(authCacheDir, this.options.cacheTtlHours);
	}

	/**
	 * Validate a single external link
	 *
	 * @param url - URL to validate
	 * @returns Validation result
	 */
	async validateLink(url: string): Promise<LinkValidationResult> {
		// Authenticated branch: if a provider in linkAuthConfig claims this URL's
		// host, request it with that provider's headers and classify per §7.
		const target = withScheme(url);
		if (this.linkAuthConfig) {
			const plan = resolveAuthenticatedUrl(target, this.linkAuthConfig, this.linkAuthDeps);
			if ('fetchUrl' in plan) {
				return this.validateAuthenticatedLink(url, plan);
			}
			if (plan.outcome === 'unverified') {
				// Per §6.3: never cache unverified outcomes — the result flips the
				// moment a token appears, so caching a "no token" result is wrong.
				return {
					url,
					status: 'error',
					statusCode: 0,
					failure: null,
					error: plan.reason,
					cached: false,
					code: 'LINK_AUTH_UNVERIFIED',
				};
			}
			if (plan.outcome === 'provider-error') {
				// Its own code, deliberately not LINK_AUTH_UNVERIFIED: that one's
				// registry remedy invites `ignore` for token-less lanes, and a
				// provider that could not build a request must not ride under it —
				// see resolve.ts. Not cached either: the answer is about the
				// provider, not the URL, and flips when the config is fixed.
				return {
					url,
					status: 'error',
					statusCode: 0,
					failure: null,
					error: plan.reason,
					cached: false,
					code: 'LINK_AUTH_PROVIDER_ERROR',
				};
			}
			// 'unsupported' → fall through to the anonymous path
		}

		// Check cache first — a row the write side below would refuse is a
		// miss, not a hit: the write-side guard repairs no row an earlier build
		// already left on disk, and reading one keeps a blip answering for
		// the rest of its TTL.
		//
		// ⚠️ A stored 403 is always read: a row keeps no headers, so a throttled one
		// an earlier build wrote cannot be told from a permission denial.
		const cached = await this.cache.get(url);
		if (cached && !isTransientRefusal(cached.statusCode, null)) {
			return anonymousResult(url, cached.statusCode, true);
		}

		const checked = await this.checkLink(target);
		if (checked.failure !== null) return failedResult(url, checked);

		const result = anonymousResult(url, checked.statusCode, false);
		if (!isTransientRefusal(checked.statusCode, checked.answer)) {
			await this.cache.set(url, checked.statusCode, result.error ?? 'OK');
		}
		return result;
	}

	/**
	 * Validate multiple links
	 *
	 * @param urls - URLs to validate
	 * @returns Array of validation results
	 */
	validateLinks(urls: string[]): Promise<LinkValidationResult[]> {
		return Promise.all(urls.map((url) => this.validateLink(url)));
	}

	/**
	 * Issue an authenticated fetch for `originalUrl` using the engine's plan
	 * (rewritten URL + auth headers + provider's check config), classify the
	 * response per design §7, and write a status-cache entry. Cache is keyed by
	 * the *rewritten* URL (§6.3) — the original `blob/` URL 404s, so caching
	 * by original would poison results.
	 */
	private async validateAuthenticatedLink(
		originalUrl: string,
		plan: VerifiedPlan,
	): Promise<LinkValidationResult> {
		// Cache check, keyed by rewritten URL. IMPORTANT: re-classify the cached
		// statusCode under the *current* run's provider `check` block, rather
		// than treating cache-hit as a status-only short-circuit. The cache
		// only persists `statusCode` — without re-classifying we'd drop the
		// LINK_AUTH_* `code`, and the consumer would fall back to
		// `EXTERNAL_URL_DEAD` (error) instead of `LINK_AUTH_DEAD_OR_UNAUTHORIZED`
		// (warning). Cache-hit semantics must match cache-miss semantics for
		// the same (url, provider) pair.
		//
		// A row the write below would refuse on `statusCode` alone is a miss,
		// whatever build wrote it — see the anonymous lane's cache read for why.
		//
		// ⚠️ That is narrower than the write side, and the gap is real on THIS
		// lane. The write refuses a 403 whose headers say "rate limited" (GitHub
		// primary/secondary limits), but the row keeps no headers, so a
		// throttled 403 a pre-guard build wrote answers here as
		// `LINK_AUTH_FORBIDDEN` for the rest of its TTL — and a cheap honest
		// check does not exist: `statusMessage` is the classifier's own text,
		// identical for both kinds of 403, and refusing EVERY cached 403 would
		// refetch every genuinely private link on every run. The remedy for such
		// a row is `--no-cache` once (`VAT_CACHE` off); the guard cannot see it.
		const cached = await this.authCache.get(plan.fetchUrl);
		if (cached && !isTransientRefusal(cached.statusCode, null)) {
			return buildAuthResult(originalUrl, cached.statusCode, plan, true);
		}

		// The provider's headers go to `fetchUrl`'s own origin and to no other a
		// redirect names. A 429 that does not say how long to wait is the answer.
		const checked = await check(plan.fetchUrl, {
			method: 'GET',
			userAgent: this.options.userAgent,
			headers: plan.headers,
			maxRedirects: MAX_AUTHENTICATED_REDIRECTS,
			responseTimeoutMs: this.options.timeout,
			retry429: { times: this.options.retries },
		});
		// No `code`: a failure says nothing about the credential, so the consumer
		// maps it as it does on the anonymous lane.
		if (checked.failure !== null) return failedResult(originalUrl, checked);

		const result = buildAuthResult(originalUrl, checked.statusCode, plan, false);
		// Persist by rewritten URL so subsequent runs hit the cache. The cache
		// only stores statusCode + statusMessage; the `code` is re-derived on
		// read by re-running classifyAuthenticatedResponse against the current
		// provider (see the authCache.get branch above).
		//
		// …unless the server said "not now", or the answer may pass. See {@link isTransientRefusal}: a
		// throttle written here would answer for `cacheTtlHours`, turning a
		// minute of rate limiting into a day of false findings that a re-run
		// cannot clear. Not cached at all rather than cached briefly — a second
		// TTL would be a second, invisible expiry rule on entries that are
		// indistinguishable on disk.
		if (!isTransientRefusal(checked.statusCode, checked.answer)) {
			await this.authCache.set(plan.fetchUrl, result.statusCode, result.error ?? 'OK');
		}
		return result;
	}

	/**
	 * Ask for `url` anonymously: HEAD first, and GET decides unless HEAD got a 200,
	 * since many servers refuse or mishandle HEAD. A 429 is waited out on the GET only.
	 */
	private async checkLink(url: string): Promise<Checked> {
		const request = {
			userAgent: this.options.userAgent,
			maxRedirects: MAX_REDIRECTS,
			responseTimeoutMs: this.options.timeout,
		};
		const head = await check(url, { ...request, method: 'HEAD' });
		if (head.statusCode === 200) return head;
		return await check(url, {
			...request,
			method: 'GET',
			retry429: { times: this.options.retries, withoutHeaderMs: UNSPECIFIED_RETRY_MS },
		});
	}

	/**
	 * Clear both validation caches (anonymous + authenticated).
	 *
	 * Adopters call this after rotating a token or invalidating link data —
	 * the operation must wipe both surfaces or stale auth results survive
	 * (a real bug: a 401 cached under the old token would haunt the new one).
	 */
	async clearCache(): Promise<void> {
		await Promise.all([this.cache.clear(), this.authCache.clear()]);
	}

	/**
	 * Get combined cache statistics across both caches.
	 */
	async getCacheStats(): Promise<{ total: number; expired: number }> {
		const [anon, auth] = await Promise.all([this.cache.getStats(), this.authCache.getStats()]);
		return { total: anon.total + auth.total, expired: anon.expired + auth.expired };
	}
}
