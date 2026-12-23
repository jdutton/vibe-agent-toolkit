/**
 * ExternalLinkValidator against a real HTTP server — one on 127.0.0.1, port 0,
 * started once for the file — so every case runs on every machine, CI
 * included, and fails only on our code.
 *
 * It checked https://example.com/ before, behind `NET_AVAILABLE=1`, and redded
 * CI whenever that host refused a runner: the suite measured someone else's
 * uptime and bot policy. A server we own also reaches what a public host
 * cannot be made to do on demand: a 500, a request that never answers.
 *
 * The anonymous lane asks with HEAD first, then GET when HEAD is not 200, and
 * follows redirects. What it does with a 429 is in the parity rows, which skip
 * the wait before each retry.
 */
import type { ServerResponse } from 'node:http';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkValidator, type LinkValidationResult } from '../../src/external-link-validator.js';
import { useNoProxySettings } from '../helpers/proxy-variables.js';
import {
	setupExternalLinkValidatorSuite,
	startLinkTestServer,
	type LinkTestRoute,
	type LinkTestServer,
} from '../test-helpers.js';

/** A reserved TLD (RFC 2606 §2): no resolver can ever answer for it. */
const UNRESOLVABLE_URL = 'https://nonexistent.invalid/';

/** Short enough that the no-answer cases cost well under a second. */
const SHORT_TIMEOUT_MS = 100;

/** Routes held open until all of them have a request in flight. */
const GATED_PATHS = ['/gate-a', '/gate-b', '/gate-c'];

/**
 * A barrier: each request waits until every gated path has one in flight. A
 * validator that checked the links one at a time would never fill it, so its
 * first request would time out.
 */
function gatedRoutes(): Record<string, LinkTestRoute> {
	const waiting: ServerResponse[] = [];
	const hold: LinkTestRoute = (_request, response) => {
		waiting.push(response);
		if (waiting.length < GATED_PATHS.length) return;
		for (const held of waiting.splice(0)) held.writeHead(200).end();
	};
	return Object.fromEntries(GATED_PATHS.map((gatedPath) => [gatedPath, hold]));
}

function validatorIn(cacheDir: string, options: { timeout?: number }): ExternalLinkValidator {
	return new ExternalLinkValidator(cacheDir, { cacheTtlHours: 24, ...options });
}

/**
 * Check `url` twice and assert both found no answer (status 0) and nothing was
 * cached. A no-answer is refused at both ends of the cache, never written and
 * never read back: the stats see the write side, `second.cached` the two together.
 */
async function expectNoAnswerNeverCached(
	validator: ExternalLinkValidator,
	url: string,
	failure: LinkValidationResult['failure'],
): Promise<void> {
	const first = await validator.validateLink(url);
	const second = await validator.validateLink(url);

	expect(first.url).toBe(url);
	expect(first.status).toBe('error');
	expect(first.statusCode).toBe(0);
	expect(first.failure).toBe(failure);
	expect(first.error).toBeDefined();
	expect(second.cached).toBe(false);
	expect(await validator.getCacheStats()).toEqual({ total: 0, expired: 0 });
}

describe('ExternalLinkValidator (integration, local HTTP server)', () => {
	let server: LinkTestServer;

	beforeAll(async () => {
		server = await startLinkTestServer({
			'/ok': (_request, response) => response.writeHead(200).end('ok'),
			'/server-error': (_request, response) => response.writeHead(500).end(),
			'/moved': (_request, response) => response.writeHead(301, { location: '/ok' }).end(),
			'/moved-to-missing': (_request, response) => response.writeHead(302, { location: '/missing' }).end(),
			'/never-answers': () => {
				// Hold the socket open; close() destroys it.
			},
			...gatedRoutes(),
		});
	});

	afterAll(async () => {
		await server.close();
	});

	useNoProxySettings();
	const suite = setupExternalLinkValidatorSuite('link-validator-integration-');
	beforeEach(suite.beforeEach);
	afterEach(suite.afterEach);

	it('reports a 200 as ok', async () => {
		const url = server.url('/ok');
		const result = await suite.validator.validateLink(url);

		expect(result).toEqual({ url, status: 'ok', statusCode: 200, failure: null, cached: false });
	});

	it.each([
		['/missing', 404],
		['/server-error', 500],
	])('reports %s as broken with status %i', async (routePath, statusCode) => {
		const url = server.url(routePath);
		const result = await suite.validator.validateLink(url);

		expect(result.url).toBe(url);
		expect(result.status).toBe('error');
		expect(result.failure).toBeNull();
		expect(result.statusCode).toBe(statusCode);
		expect(result.cached).toBe(false);
		expect(result.error).toBeDefined();
	});

	it('follows a redirect and reports the status it lands on', async () => {
		const before = server.requests('/ok').length;
		const result = await suite.validator.validateLink(server.url('/moved'));

		expect(result.status).toBe('ok');
		expect(result.statusCode).toBe(200);
		expect(server.requests('/ok').length).toBeGreaterThan(before);
	});

	it('reports a redirect to a missing page as broken', async () => {
		const result = await suite.validator.validateLink(server.url('/moved-to-missing'));

		expect(result.status).toBe('error');
		expect(result.statusCode).toBe(404);
	});

	it('answers a repeated check from the cache without a second request', async () => {
		const url = server.url('/ok');
		const first = await suite.validator.validateLink(url);
		const requestsAfterFirst = server.requests('/ok').length;
		const second = await suite.validator.validateLink(url);

		expect(first.cached).toBe(false);
		expect(second).toEqual({ url, status: 'ok', statusCode: 200, failure: null, cached: true });
		expect(server.requests('/ok')).toHaveLength(requestsAfterFirst);
	});

	it('caches a broken result too, with its status', async () => {
		const url = server.url('/missing');
		await suite.validator.validateLink(url);
		const second = await suite.validator.validateLink(url);

		expect(second.cached).toBe(true);
		expect(second.status).toBe('error');
		expect(second.statusCode).toBe(404);
	});

	it('does not remember a refusal by the proxy in front of a plain http link', async () => {
		const proxy = await startLinkTestServer({ '/ok': (_request, response) => response.writeHead(403).end() });
		const url = server.url('/ok');
		try {
			vi.stubEnv('HTTP_PROXY', proxy.origin);
			expect(await suite.validator.validateLink(url)).toMatchObject({ status: 'error', statusCode: 403 });
			expect(proxy.requests('/ok')).toEqual(['HEAD', 'GET']);
		} finally {
			vi.stubEnv('HTTP_PROXY', undefined);
			await proxy.close();
		}

		// The next run, reading the same file.
		expect(await validatorIn(suite.tempDir, {}).validateLink(url)).toMatchObject({ status: 'ok', statusCode: 200, cached: false });
	});

	it('does not remember the block page a proxy redirects a plain http link to', async () => {
		const blocked = await startLinkTestServer({ '/blocked': (_request, response) => response.writeHead(403).end() });
		const proxy = await startLinkTestServer({
			'/page': (_request, response) => response.writeHead(302, { location: blocked.url('/blocked') }).end(),
		});
		const url = `${'http'}://site.invalid/page`;
		try {
			vi.stubEnv('HTTP_PROXY', proxy.origin);
			// The block page itself is reached directly, as an https one is through a tunnel.
			vi.stubEnv('NO_PROXY', '127.0.0.1');

			expect(await suite.validator.validateLink(url)).toMatchObject({ status: 'error', statusCode: 403 });

			expect(blocked.requests('/blocked')).toEqual(['HEAD', 'GET']);
			expect(proxy.requests('/page')).toEqual(['HEAD', 'GET']);
			expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });
		} finally {
			vi.stubEnv('HTTP_PROXY', undefined);
			vi.stubEnv('NO_PROXY', undefined);
			await Promise.all([proxy.close(), blocked.close()]);
		}
	});

	it('reports a server that never answers as a timeout, and does not cache it', async () => {
		const validator = validatorIn(suite.tempDir, { timeout: SHORT_TIMEOUT_MS });
		await expectNoAnswerNeverCached(validator, server.url('/never-answers'), 'NET_TIMEOUT');
	});

	it('reports a name that can never resolve as an error, and does not cache it', async () => {
		await expectNoAnswerNeverCached(suite.validator, UNRESOLVABLE_URL, 'NET_FAILED');
	});

	it('checks multiple links concurrently and returns results in input order', async () => {
		const gated = GATED_PATHS.map((gatedPath) => server.url(gatedPath));
		const urls = [...gated, server.url('/missing'), UNRESOLVABLE_URL];

		const results = await validatorIn(suite.tempDir, { timeout: 2000 }).validateLinks(urls);

		expect(results.map((r) => r.url)).toEqual(urls);
		expect(results.map((r) => [r.status, r.statusCode])).toEqual([
			['ok', 200],
			['ok', 200],
			['ok', 200],
			['error', 404],
			['error', 0],
		]);
	});

	it('gives concurrent checks of one URL the same answer', async () => {
		const url = server.url('/ok');
		const results = await Promise.all([
			suite.validator.validateLink(url),
			suite.validator.validateLink(url),
			suite.validator.validateLink(url),
		]);

		for (const result of results) {
			expect(result.status).toBe('ok');
			expect(result.statusCode).toBe(200);
		}
	});

	it('refetches after the cache is cleared', async () => {
		const url = server.url('/ok');
		await suite.validator.validateLink(url);
		await suite.validator.clearCache();
		const requestsBefore = server.requests('/ok').length;

		const result = await suite.validator.validateLink(url);

		expect(result.cached).toBe(false);
		expect(server.requests('/ok').length).toBeGreaterThan(requestsBefore);
	});

	it('counts cached entries in its statistics', async () => {
		expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });

		await suite.validator.validateLink(server.url('/ok'));
		await suite.validator.validateLink(server.url('/missing'));

		expect(await suite.validator.getCacheStats()).toEqual({ total: 2, expired: 0 });
	});
});
