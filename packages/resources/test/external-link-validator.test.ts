import { promised } from '@vibe-agent-toolkit/utils';
import { fetch, NetError, NO_REQUEST_MADE, type NetErrorCode, type NetReadRequest, type NetResponse } from '@vibe-agent-toolkit/utils/net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalLinkCache } from '../src/external-link-cache.js';
import { ExternalLinkValidator } from '../src/external-link-validator.js';

import { NET_ERROR_CODES, netAnswer } from './helpers/net-answers.js';
import { setupExternalLinkValidatorSuite } from './test-helpers.js';

// No request leaves this file.
vi.mock('@vibe-agent-toolkit/utils/net', async (importOriginal) => {
	const { netWithStubbedFetch } = await import('./helpers/net-answers.js');
	return netWithStubbedFetch(importOriginal);
});

const mockedFetch = vi.mocked(fetch);

const EXAMPLE_URL = 'https://www.example.com';
const OTHER_URL = 'https://other.example.com';
const BROKEN_URL = 'https://broken.example.com';

/** Every request gets this status. */
function answerAlways(status: number, headers: Record<string, string> = {}): void {
	mockedFetch.mockResolvedValue(netAnswer(status, headers));
}

/** HEAD and GET get different answers. */
function answerByMethod(answers: Record<NetReadRequest['method'], () => NetResponse>): void {
	mockedFetch.mockImplementation((_purpose, _url, request) => promised(answers[asRead(request).method]));
}

const refuse = (code: NetErrorCode, message = 'said so') => (): never => {
	throw new NetError(code, message, NO_REQUEST_MADE);
};

/** A link check changes nothing at the server. */
function asRead(request: Parameters<typeof fetch>[2]): NetReadRequest {
	return 'maxRedirects' in request ? request : expect.fail(`a ${request.method} was sent`);
}

const methodsSent = (): string[] => mockedFetch.mock.calls.map(([, , { method }]) => method);

describe('ExternalLinkValidator', () => {
	const suite = setupExternalLinkValidatorSuite('link-validator-unit-');

	beforeEach(suite.beforeEach);
	afterEach(async () => {
		mockedFetch.mockReset();
		await suite.afterEach();
	});

	describe('requests', () => {
		it('asks with HEAD, and a 200 is the answer', async () => {
			answerAlways(200);

			const result = await suite.validator.validateLink(EXAMPLE_URL);

			expect(result).toEqual({ url: EXAMPLE_URL, status: 'ok', statusCode: 200, failure: null, cached: false });
			expect(mockedFetch.mock.calls).toEqual([
				[
					'webCheck',
					EXAMPLE_URL,
					{
						method: 'HEAD',
						userAgent: expect.stringContaining('VAT-LinkChecker'),
						maxRedirects: 8,
						connectTimeoutMs: 10_000,
						responseTimeoutMs: 3000,
						body: 'discard',
					},
				],
			]);
		});

		it.each([
			['a 405', () => netAnswer(405)],
			['an alive status other than 200', () => netAnswer(206)],
			['a failure', refuse('NET_FAILED')],
		])('asks again with GET after %s to HEAD, and GET decides', async (_label, head) => {
			answerByMethod({ HEAD: head, GET: () => netAnswer(404) });

			const result = await suite.validator.validateLink(EXAMPLE_URL);

			expect(result).toMatchObject({ status: 'error', statusCode: 404, failure: null, error: 'HTTP 404' });
			expect(methodsSent()).toEqual(['HEAD', 'GET']);
		});

		it('retries a 429 on the GET only, waiting 60 s when the server names no time', async () => {
			answerAlways(429);

			await suite.validator.validateLink(EXAMPLE_URL);

			expect(mockedFetch.mock.calls.map(([, , request]) => [request.method, asRead(request).retry429])).toEqual([
				['HEAD', undefined],
				['GET', { times: 2, withoutHeaderMs: 60_000 }],
			]);
		});

		it('passes on the timeout, the retries and the user agent it was given', async () => {
			answerAlways(404);
			const validator = new ExternalLinkValidator(suite.tempDir, { timeout: 1234, retries: 0, userAgent: 'TestBot/1.0' });

			await validator.validateLink(EXAMPLE_URL);

			const requests = mockedFetch.mock.calls.map(([, , request]) => asRead(request));
			expect(requests.map(({ responseTimeoutMs }) => responseTimeoutMs)).toEqual([1234, 1234]);
			expect(requests.map(({ userAgent }) => userAgent)).toEqual(['TestBot/1.0', 'TestBot/1.0']);
			expect(requests[1]?.retry429?.times).toBe(0);
		});

		it('asks for a link with no scheme over https, and reports it as written', async () => {
			answerAlways(200);

			const result = await suite.validator.validateLink('//www.example.com/x');

			expect(result.url).toBe('//www.example.com/x');
			expect(mockedFetch.mock.calls.map(([, url]) => url)).toEqual(['https://www.example.com/x']);
		});
	});

	describe('failures', () => {
		it.each(NET_ERROR_CODES)('reports %s by its code, with no status, and asks again next time', async (code) => {
			mockedFetch.mockRejectedValue(new NetError(code, 'said so', NO_REQUEST_MADE));

			const first = await suite.validator.validateLink(BROKEN_URL);
			const second = await suite.validator.validateLink(BROKEN_URL);

			expect(first).toEqual({ url: BROKEN_URL, status: 'error', statusCode: 0, failure: code, error: 'said so', cached: false });
			expect(second).toEqual(first);
			expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });
		});

		it('lets a defect through: only a network failure is a finding', async () => {
			const defect = new TypeError('simulated defect');
			mockedFetch.mockRejectedValue(defect);

			await expect(suite.validator.validateLink(EXAMPLE_URL)).rejects.toBe(defect);
		});
	});

	describe('cache', () => {
		it('answers a repeated check without a request', async () => {
			answerAlways(200);

			const first = await suite.validator.validateLink(EXAMPLE_URL);
			const second = await suite.validator.validateLink(EXAMPLE_URL);

			expect(second).toEqual({ ...first, cached: true });
			expect(mockedFetch).toHaveBeenCalledTimes(1);
		});

		it('keeps a dead link, with its text', async () => {
			answerAlways(404);

			const first = await suite.validator.validateLink(BROKEN_URL);
			const second = await suite.validator.validateLink(BROKEN_URL);

			expect(first).toMatchObject({ status: 'error', statusCode: 404, error: 'HTTP 404', cached: false });
			expect(second).toEqual({ ...first, cached: true });
			expect(methodsSent()).toEqual(['HEAD', 'GET']);
		});

		it('never keeps a 429: it would answer for the whole life of the entry', async () => {
			answerAlways(429);

			await suite.validator.validateLink(EXAMPLE_URL);
			const second = await suite.validator.validateLink(EXAMPLE_URL);

			expect(second).toMatchObject({ statusCode: 429, cached: false });
			expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });
		});

		it.each([
			['a 403 with Retry-After', 403, { 'retry-after': '60' }],
			['a 403 with no quota left', 403, { 'x-ratelimit-remaining': '0' }],
			['a 503 with Retry-After', 503, { 'retry-after': '300' }],
			['a plain 503', 503, {}],
			['a 500', 500, {}],
			['a 502', 502, {}],
			['a 408', 408, {}],
			['a 401', 401, {}],
		])('reports %s as dead, and asks again next time', async (_label, status, headers) => {
			answerAlways(status, headers);

			const first = await suite.validator.validateLink(EXAMPLE_URL);
			const second = await suite.validator.validateLink(EXAMPLE_URL);

			expect(first).toEqual({ url: EXAMPLE_URL, status: 'error', statusCode: status, failure: null, error: `HTTP ${String(status)}`, cached: false });
			expect(second).toEqual(first);
			expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });
		});

		it.each([
			['a plain 403', 403, {}],
			['a 403 with quota left', 403, { 'x-ratelimit-remaining': '4999' }],
			['a 404', 404, {}],
			['a 410', 410, {}],
			['a 501', 501, {}],
		])('keeps %s', async (_label, status, headers) => {
			answerAlways(status, headers);

			await suite.validator.validateLink(EXAMPLE_URL);

			expect(await suite.validator.validateLink(EXAMPLE_URL)).toMatchObject({ statusCode: status, cached: true });
		});

		it('does not keep a 403 that a forwarding proxy may have given itself', async () => {
			mockedFetch.mockResolvedValue({ ...netAnswer(403), forwarded: true });

			const first = await suite.validator.validateLink(EXAMPLE_URL);
			answerAlways(200);

			expect(first).toMatchObject({ status: 'error', statusCode: 403, cached: false });
			expect(await suite.validator.validateLink(EXAMPLE_URL)).toMatchObject({ status: 'ok', cached: false });
		});

		it('keeps a 404 that came through a forwarding proxy', async () => {
			mockedFetch.mockResolvedValue({ ...netAnswer(404), forwarded: true });

			await suite.validator.validateLink(EXAMPLE_URL);

			expect(await suite.validator.validateLink(EXAMPLE_URL)).toMatchObject({ statusCode: 404, cached: true });
		});

		it('says the status of a stored dead link', async () => {
			await new ExternalLinkCache(suite.tempDir).set({ url: EXAMPLE_URL, headers: null }, 404);

			const result = await suite.validator.validateLink(EXAMPLE_URL);

			expect(result).toMatchObject({ statusCode: 404, error: 'HTTP 404', cached: true });
			expect(mockedFetch).not.toHaveBeenCalled();
		});

		it.each([0, 401, 408, 429, 500, 503])('does not READ a %i an earlier build already wrote', async (status) => {
			// Refusing to write one repairs no row already on disk, which would otherwise answer
			// for the rest of its life.
			await new ExternalLinkCache(suite.tempDir).set({ url: EXAMPLE_URL, headers: null }, status);
			answerAlways(200);

			const result = await suite.validator.validateLink(EXAMPLE_URL);

			expect(result).toMatchObject({ status: 'ok', statusCode: 200, cached: false });
		});

		it.each([
			['a 500', () => netAnswer(500)],
			['a 429', () => netAnswer(429)],
			['a 403 that says rate limited', () => netAnswer(403, { 'retry-after': '60' })],
			['a timeout', refuse('NET_TIMEOUT')],
			['a refusal by the proxy', refuse('NET_PROXY')],
		])('does not let an older 200 answer for %s that a run without the cache was given', async (_label, now) => {
			answerAlways(200);
			await suite.validator.validateLink(EXAMPLE_URL);
			answerByMethod({ HEAD: now, GET: now });

			const uncached = await new ExternalLinkValidator(suite.tempDir, { cacheTtlHours: 0 }).validateLink(EXAMPLE_URL);
			const next = await new ExternalLinkValidator(suite.tempDir).validateLink(EXAMPLE_URL);

			expect(uncached).toMatchObject({ status: 'error', cached: false });
			expect(next).toEqual(uncached);
		});

		it('answers the next run with what a run without the cache was told', async () => {
			answerAlways(200);
			await suite.validator.validateLink(EXAMPLE_URL);
			answerAlways(404);

			await new ExternalLinkValidator(suite.tempDir, { cacheTtlHours: 0 }).validateLink(EXAMPLE_URL);

			expect(await new ExternalLinkValidator(suite.tempDir).validateLink(EXAMPLE_URL)).toMatchObject({ statusCode: 404, cached: true });
		});

		it('asks again once cleared', async () => {
			answerAlways(200);
			await suite.validator.validateLink(EXAMPLE_URL);

			await suite.validator.clearCache();

			expect((await suite.validator.validateLink(EXAMPLE_URL)).cached).toBe(false);
			expect(mockedFetch).toHaveBeenCalledTimes(2);
		});

		it('counts its entries', async () => {
			answerAlways(200);
			expect(await suite.validator.getCacheStats()).toEqual({ total: 0, expired: 0 });

			await suite.validator.validateLinks([EXAMPLE_URL, OTHER_URL]);

			expect(await suite.validator.getCacheStats()).toEqual({ total: 2, expired: 0 });
		});
	});

	it('answers many links in the order they were given', async () => {
		mockedFetch.mockImplementation((_purpose, url) =>
			url === BROKEN_URL ? Promise.reject(new NetError('NET_FAILED', 'said so', NO_REQUEST_MADE)) : Promise.resolve(netAnswer(200)),
		);

		const results = await suite.validator.validateLinks([EXAMPLE_URL, BROKEN_URL, OTHER_URL]);

		expect(results.map(({ url, status }) => [url, status])).toEqual([
			[EXAMPLE_URL, 'ok'],
			[BROKEN_URL, 'error'],
			[OTHER_URL, 'ok'],
		]);
	});

	describe('links that make one request', () => {
		const PAGE = 'https://www.example.com/page';

		it('share it while it is in progress, and each is answered under its own URL, in order', async () => {
			answerByMethod({ HEAD: () => netAnswer(405), GET: () => netAnswer(404) });
			const urls = [`${PAGE}#one`, OTHER_URL, PAGE, `${PAGE}#two`, 'https://WWW.example.com/page'];

			const results = await suite.validator.validateLinks(urls);

			expect(results.map(({ url }) => url)).toEqual(urls);
			for (const result of results) expect(result).toMatchObject({ status: 'error', statusCode: 404, error: 'HTTP 404', cached: false });
			expect(mockedFetch.mock.calls.filter(([, url]) => url !== OTHER_URL)).toHaveLength(2);
		});

		it('share a failure too, and the next check asks again', async () => {
			mockedFetch.mockImplementation(refuse('NET_TIMEOUT'));

			const results = await suite.validator.validateLinks([`${PAGE}#one`, `${PAGE}#two`]);
			expect(results).toMatchObject([
				{ url: `${PAGE}#one`, failure: 'NET_TIMEOUT' },
				{ url: `${PAGE}#two`, failure: 'NET_TIMEOUT' },
			]);
			expect(methodsSent()).toEqual(['HEAD', 'GET']);

			answerAlways(200);
			expect(await suite.validator.validateLink(`${PAGE}#one`)).toMatchObject({ status: 'ok', cached: false });
		});

		it('are not those that differ in a trailing slash', async () => {
			answerAlways(200);

			await suite.validator.validateLinks([PAGE, `${PAGE}/`]);

			expect(mockedFetch).toHaveBeenCalledTimes(2);
		});

		it('are a link with no scheme and the https one', async () => {
			answerAlways(200);

			await suite.validator.validateLink(`${PAGE.replace('https:', '')}#one`);

			expect(await suite.validator.validateLink(PAGE)).toMatchObject({ url: PAGE, cached: true });
		});
	});

	// "Is this link alive?" is one predicate. Two of them once made a 204 broken on the first run
	// and fine on the second, which read the cache: the retry that would show the defect hid it.
	const CROSS_RUN_CASES: ReadonlyArray<readonly [number, 'error' | 'ok']> = [
		[200, 'ok'],
		[206, 'ok'],
		[301, 'ok'],
		[302, 'ok'],
		[307, 'ok'],
		[308, 'ok'],
		[201, 'error'],
		[202, 'error'],
		[204, 'error'],
		[205, 'error'],
		[207, 'error'],
		[208, 'error'],
		[226, 'error'],
		[300, 'error'],
		[303, 'error'],
		[304, 'error'],
		[305, 'error'],
		[306, 'error'],
	];

	it.each(CROSS_RUN_CASES)('HTTP %i is "%s" when asked and on the next run reading the cache', async (statusCode, verdict) => {
		answerAlways(statusCode);

		const freshRun = await suite.validator.validateLink(EXAMPLE_URL);
		const requests = mockedFetch.mock.calls.length;
		// A new validator over the same directory reads the file, not the memory of the first.
		const nextRun = await new ExternalLinkValidator(suite.tempDir).validateLink(EXAMPLE_URL);

		expect(freshRun).toMatchObject({ cached: false, status: verdict });
		expect(nextRun).toMatchObject({ cached: true, status: verdict });
		expect(mockedFetch).toHaveBeenCalledTimes(requests);
	});
});
