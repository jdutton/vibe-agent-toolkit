/**
 * What the network primitive decides without a connection: the next hop and what it may carry, how
 * long a 429 waits, which class a host is, and what each failure is called.
 */

import { describe, expect, it } from 'vitest';

import {
  type Answer,
  connectionFailure,
  encodedBody,
  endpointOf,
  firstHop,
  headersOf,
  type Hop,
  hostClassOf,
  type HopLimits,
  NetError,
  nextHop,
  onlyHop,
  notSent,
  proxyRefused,
  proxyRouteOf,
  type Reached,
  timedOut,
} from '../src/io/net/policy.js';

import { over } from './helpers/net-servers.js';

const NOW = Date.UTC(2026, 0, 1);
const LIMITS: HopLimits = { maxRedirects: 2 };
const TOKEN = { Authorization: 'Bearer t', 'X-Key': 'k' };
const START = 'https://a.test/dir/page';

const answer = (status: number, headers: Answer['headers'] = {}): Answer => ({ status, headers });
const redirect = (location: string, status = 302): Answer => answer(status, { location });

/** The hop after `reply`, which must ask for one. */
function after(hop: Hop, reply: Answer, limits: HopLimits = LIMITS): Hop {
  const next = nextHop(hop, reply, limits, NOW);
  if (next === null) throw new Error('the answer asked for no further request');
  return next.hop;
}

/** What `work` threw, which must be a NetError. */
function failureOf(work: () => unknown): NetError {
  try {
    work();
  } catch (error: unknown) {
    if (error instanceof NetError) return error;
    throw error;
  }
  throw new Error('nothing was thrown');
}

describe('firstHop', () => {
  it('sends the URL as written, without its fragment and its login', () => {
    const hop = firstHop('https://bob:p@a.test/a%2Fb%23c/100%?q=%20#part', {});
    expect(hop.url.href).toBe('https://a.test/a%2Fb%23c/100%?q=%20');
  });

  it.each(['//a.test/x', over('http', '[bad'), 'page.md', ''])('refuses %j, which is no URL, quoting nothing', (url) => {
    expect(failureOf(() => firstHop(url, {}))).toMatchObject({ code: 'NET_BAD_URL', message: 'not a valid URL' });
  });

  it.each(['ftp://a.test/', 'mailto:a@a.test'])('refuses %j, whose scheme is another', (url) => {
    expect(failureOf(() => firstHop(url, {}))).toMatchObject({ code: 'NET_BAD_URL', message: 'not an http or https URL' });
  });

  it.each([['hOsT', 'a Host'], ['eXpEcT', 'an Expect'], ['tRaIlEr', 'a Trailer']])('refuses %s, which does not go with a request made here', (name, named) => {
    expect(failureOf(() => firstHop(START, { [name]: 'secret' }))).toMatchObject({ code: 'NET_FAILED', message: `request to a.test:443 not sent: ${named} header cannot be set` });
  });

  it.each([['cOnTeNt-LeNgTh', 'a Content-Length'], ['tRaNsFeR-eNcOdInG', 'a Transfer-Encoding'], ['HOST', 'a Host']])('refuses %s with content, whose length only the content says', (name, named) => {
    expect(failureOf(() => onlyHop(START, { [name]: 'secret' }))).toMatchObject({ code: 'NET_FAILED', message: `request to a.test:443 not sent: ${named} header cannot be set` });
  });
});

describe('a login in the URL', () => {
  const asksFor = (scheme: string): Answer => answer(401, { 'www-authenticate': scheme });
  const authorization = (hop: Hop): string | undefined => headersOf(hop, 'ua', false)['authorization'];
  const basic = (login: string): string => `Basic ${Buffer.from(login).toString('base64')}`;

  it('is sent only once its origin asked for Basic, and only once refused', () => {
    const hop = firstHop('https://bob:s%40p@a.test/', {});
    expect(authorization(hop)).toBeUndefined();
    const challenged = after(hop, asksFor('Basic realm="x"'));
    expect(authorization(challenged)).toBe(basic('bob:s@p'));
    expect(nextHop(challenged, asksFor('Basic realm="x"'), LIMITS, NOW)).toBeNull();
  });

  it.each(['Digest realm="x", Basic realm="y"', 'BASIC'])('answers %s', (scheme) => {
    expect(authorization(after(firstHop('https://bob:p@a.test/', {}), asksFor(scheme)))).toBe(basic('bob:p'));
  });

  it.each(['Digest realm="x"', 'Bearer', ''])('does not answer %j', (scheme) => {
    expect(nextHop(firstHop('https://bob:p@a.test/', {}), asksFor(scheme), LIMITS, NOW)).toBeNull();
  });

  it('is taken as bytes, and as written where it is no valid encoding', () => {
    for (const login of ['b%C3%B6b:100%', 'b%c3%b6b:100%']) {
      expect(authorization(after(firstHop(`https://${login}@a.test/`, {}), asksFor('Basic')))).toBe(basic('böb:100%'));
    }
  });

  it('gives way to an Authorization the caller sent', () => {
    expect(nextHop(firstHop('https://bob:p@a.test/', TOKEN), asksFor('Basic'), LIMITS, NOW)).toBeNull();
  });

  it('stays with its origin: kept on it, gone for good past it', () => {
    const challenged = after(firstHop('https://bob:p@a.test/', {}), asksFor('Basic'));
    expect(authorization(after(challenged, redirect('/next')))).toBe(basic('bob:p'));
    const back = after(after(challenged, redirect('https://b.test/')), redirect('https://a.test/'));
    expect(authorization(back)).toBeUndefined();
    expect(nextHop(back, asksFor('Basic'), LIMITS, NOW)).toBeNull();
  });

  it('in a Location is never used, for its own origin or another', () => {
    for (const location of ['https://eve:x@a.test/', 'https://eve:x@b.test/']) {
      const hop = after(firstHop(START, {}), redirect(location));
      expect(hop.url.username + hop.url.password).toBe('');
      expect(nextHop(hop, asksFor('Basic'), LIMITS, NOW)).toBeNull();
    }
  });
});

describe('headers', () => {
  it('sends the fixed ones, the caller\'s over them, and asks for an unencoded body only when reading', () => {
    const hop = firstHop(START, { Accept: 'text/markdown' });
    expect(headersOf(hop, 'ua', false)).toEqual({ accept: 'text/markdown', 'user-agent': 'ua' });
    expect(headersOf(hop, 'ua', true)).toEqual({ accept: 'text/markdown', 'user-agent': 'ua', 'accept-encoding': 'identity' });
  });

  it.each(['User-Agent', 'uSeR-aGeNt', 'user-agent'])('sends the caller\'s %s instead of VAT\'s', (name) => {
    expect(headersOf(firstHop(START, { [name]: 'theirs' }), 'ua', false)).toEqual({ accept: '*/*', 'user-agent': 'theirs' });
  });

  it.each([over('http', 'a.test/'), 'https://b.test/', 'https://a.test:8443/', 'https://sub.a.test/', '//b.test/'])('drops every caller header on a redirect to %s, for good', (location) => {
    const away = after(firstHop(START, TOKEN), redirect(location));
    expect(headersOf(away, 'ua', false)).toEqual({ accept: '*/*', 'user-agent': 'ua' });
    expect(after(away, redirect(START)).headers).toEqual({});
  });

  it.each(['/other', 'sibling', 'https://a.test:443/x', '?q'])('keeps them on a redirect to %s', (location) => {
    expect(after(firstHop(START, TOKEN), redirect(location)).headers).toEqual({ authorization: 'Bearer t', 'x-key': 'k' });
  });
});

describe('redirects', () => {
  it.each([301, 302, 303, 307, 308])('follows %i', (status) => {
    expect(after(firstHop(START, {}), redirect('up', status)).url.href).toBe('https://a.test/dir/up');
  });

  it.each([
    ['another status', redirect('/x', 300)],
    ['no Location', answer(302)],
    ['an empty Location', redirect('')],
    ['the same URL', redirect(START)],
  ])('takes %s as the answer', (_what, reply) => {
    expect(nextHop(firstHop(START, {}), reply, LIMITS, NOW)).toBeNull();
  });

  it.each([
    ['UTF-8', Buffer.from('/é?é'), 'https://a.test/%C3%A9?%C3%A9'],
    ['another encoding', Buffer.from('/caf\xE9?\xE9', 'latin1'), 'https://a.test/caf%E9?%E9'],
    ['both', Buffer.concat([Buffer.from('/é'), Buffer.from('\xE9', 'latin1')]), 'https://a.test/%C3%A9%E9'],
    ['UTF-8 in a host', Buffer.from('https://bücher.test/'), 'https://xn--bcher-kva.test/'],
  ])('asks for the bytes a raw Location holds: %s', (_what, bytes, href) => {
    expect(after(firstHop(START, {}), redirect(bytes.toString('latin1'))).url.href).toBe(href);
  });

  it('refuses a raw Location whose host is no name in UTF-8', () => {
    expect(failureOf(() => nextHop(firstHop(START, {}), redirect('https://b\xFCcher.test/'), LIMITS, NOW)).code).toBe('NET_REDIRECT');
  });

  it('allows as many as it is told, and fails the next', () => {
    const last = after(after(firstHop(START, {}), redirect('/1')), redirect('/2'));
    expect(failureOf(() => nextHop(last, redirect('/3'), LIMITS, NOW))).toMatchObject({ code: 'NET_REDIRECT', message: 'too many redirects (more than 2)' });
  });

  it.each(['ftp://a.test/secret', over('http', '[secret'), 'data:,secret'])('refuses %s, quoting nothing', (location) => {
    const failure = failureOf(() => nextHop(firstHop(START, {}), redirect(location), LIMITS, NOW));
    expect(failure.code).toBe('NET_REDIRECT');
    expect(failure.message).not.toContain('secret');
  });
});

describe('a 429', () => {
  const RETRY: HopLimits = { ...LIMITS, retry429: { times: 2, withoutHeaderMs: 7 } };
  const waitFor = (retryAfter: string | undefined, limits = RETRY): number | undefined =>
    nextHop(firstHop(START, {}), answer(429, retryAfter === undefined ? {} : { 'retry-after': retryAfter }), limits, NOW)?.waitMs;

  it.each([
    ['seconds', '3', 3000],
    ['the longest wait', '60', 60_000],
    ['no wait at all', '0', 250],
    ['a date', new Date(NOW + 5000).toUTCString(), 5000],
    ['a date that has passed', new Date(NOW - 5000).toUTCString(), 250],
    ['nothing', undefined, 7],
    ['a word', 'soon', 7],
    ['a negative number', '-5', 7],
  ])('that says %s', (_what, retryAfter, ms) => {
    expect(waitFor(retryAfter)).toBe(ms);
  });

  it.each(['61', '9'.repeat(400), new Date(NOW + 61_000).toUTCString()])('is the answer when it asks for more than a minute: %s', (retryAfter) => {
    expect(waitFor(retryAfter)).toBeUndefined();
  });

  it('is the answer when the caller has no wait for a missing header, or no retry at all', () => {
    expect(waitFor(undefined, { ...LIMITS, retry429: { times: 2 } })).toBeUndefined();
    expect(waitFor('1', LIMITS)).toBeUndefined();
    expect(waitFor('1', { ...LIMITS, retry429: { times: 0 } })).toBeUndefined();
  });

  it('is asked again as often as it is told, headers kept, redirects between not forgiven', () => {
    const retried = after(firstHop(START, TOKEN), answer(429), RETRY);
    expect(retried.headers).toEqual({ authorization: 'Bearer t', 'x-key': 'k' });
    const last = after(after(retried, redirect('/moved'), RETRY), answer(429), RETRY);
    expect(nextHop(last, answer(429), RETRY, NOW)).toBeNull();
  });
});

describe('encodedBody', () => {
  const FROM = new URL(START);

  it.each([undefined, '', 'identity', 'Identity', 'identity, identity'])('takes a body sent as %j', (encoding) => {
    expect(encodedBody(encoding === undefined ? {} : { 'content-encoding': encoding }, FROM)).toBeNull();
  });

  it.each([
    ['gzip', ' (gzip)'],
    ['BR', ' (br)'],
    ['identity, x-gzip', ' (x-gzip)'],
    ['gzip,zstd', ' (gzip, zstd)'],
    ['secret', ''],
    ['gzip, secret', ''],
  ])('refuses one sent as %j, naming registered encodings only', (encoding, named) => {
    expect(encodedBody({ 'content-encoding': encoding }, FROM)).toMatchObject({ code: 'NET_ENCODED', message: `the body from a.test:443 is encoded${named}` });
  });
});

describe('hostClassOf', () => {
  it.each(['localhost', 'LOCALHOST', 'x.localhost', 'localhost.', '127.0.0.1', '127.1', '127.8.8.8', '[::1]', '[::ffff:127.0.0.1]'])('%s is loopback', (host) => {
    expect(hostClassOf(new URL(`http://${host}:1/`))).toBe('loopback');
  });

  it.each(['a.test', 'localhost.a.test', '127.0.0.1.a.test', 'notlocalhost', '128.1', '0.0.0.0', '[::2]', '10.1'])('%s is remote', (host) => {
    expect(hostClassOf(new URL(`http://${host}/`))).toBe('remote');
  });
});

describe('proxyRouteOf', () => {
  const SCHEMES = ['http', 'https', 'socks5', 'socks5h', 'pac+http'];

  it('names the proxy by host and port, and says what its agent needs', () => {
    expect(proxyRouteOf(over('http', 'u:p@proxy.test:3128'), SCHEMES)).toEqual({ name: 'proxy.test:3128', looksUpTarget: false, needsTimeout: false });
    expect(proxyRouteOf('https://proxy.test/', SCHEMES)).toEqual({ name: 'proxy.test:443', looksUpTarget: false, needsTimeout: false });
    expect(proxyRouteOf('socks5://proxy.test:1080', SCHEMES)).toEqual({ name: 'proxy.test:1080', looksUpTarget: true, needsTimeout: true });
    expect(proxyRouteOf('socks5h://proxy.test:1080', SCHEMES)).toEqual({ name: 'proxy.test:1080', looksUpTarget: false, needsTimeout: true });
  });

  it.each([over('http', 'user:80/secret@proxy.test'), over('http', 'user:80?secret@proxy.test'), over('http', 'user:80#secret@proxy.test'), over('http', 'user:80/#'), over('pac+http', 'proxy.test/file.pac'), over('pac+http', 'proxy.test/')])(
    'does not name a host it cannot be sure of: %s',
    (setting) => {
      expect(proxyRouteOf(setting, SCHEMES).name).toBe('the configured proxy');
    },
  );

  it.each([over('http', 'user:secret/@proxy.test'), over('gopher', 'user:secret@proxy.test'), over('http', 'user:sec ret@[proxy')])('refuses %s, quoting nothing', (setting) => {
    const failure = failureOf(() => proxyRouteOf(setting, SCHEMES));
    expect(failure.code).toBe('NET_PROXY');
    expect(failure.message).not.toMatch(/user|secret|proxy\.test/u);
  });
});

describe('what a failure is called', () => {
  const DIRECT: Reached = { target: new URL('https://a.test/path?q'), proxy: null, connected: false };
  const PROXIED: Reached = { ...DIRECT, proxy: { name: 'proxy.test:3128', looksUpTarget: false, needsTimeout: false } };
  const foreign = (fields: object, message = 'secret'): Error => Object.assign(new Error(message), fields);

  it.each([
    ['a refused connection', { code: 'ECONNREFUSED', syscall: 'connect' }, 'NET_FAILED', 'connect ECONNREFUSED a.test:443'],
    ['an unknown name', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }, 'NET_FAILED', 'getaddrinfo ENOTFOUND a.test:443'],
    ['a hang-up', { code: 'ECONNRESET' }, 'NET_FAILED', 'ECONNRESET a.test:443'],
    ['an answer that is not HTTP', { code: 'HPE_INVALID_CONSTANT' }, 'NET_FAILED', 'HPE_INVALID_CONSTANT a.test:443'],
    ['a system timeout', { code: 'ETIMEDOUT', syscall: 'connect' }, 'NET_TIMEOUT', 'connect ETIMEDOUT a.test:443'],
    ['every address timing out', { code: 'ERR_SOCKET_CONNECTION_TIMEOUT' }, 'NET_TIMEOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT a.test:443'],
    ['a bad certificate', { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'NET_TLS', 'TLS failed (DEPTH_ZERO_SELF_SIGNED_CERT)'],
    ['another host\'s certificate', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'NET_TLS', 'TLS failed (ERR_TLS_CERT_ALTNAME_INVALID)'],
    ['a protocol mismatch', { code: 'EPROTO', syscall: 'write' }, 'NET_TLS', 'TLS failed (EPROTO)'],
    ['no fields', {}, 'NET_FAILED', 'connection to a.test:443 failed'],
    ['fields that are not Node\'s', { code: 'user:secret', syscall: 'the secret' }, 'NET_FAILED', 'connection to a.test:443 failed'],
  ])('%s', (_what, fields, code, message) => {
    expect(connectionFailure(foreign(fields), DIRECT)).toMatchObject({ code, message });
  });

  it.each(['socket hang up', 'Client network socket disconnected before secure TLS connection was established'])('repeats what Node says when it has no syscall: %s', (text) => {
    const hungUp = foreign({ code: 'ECONNRESET' }, text);
    expect(connectionFailure(hungUp, DIRECT)).toMatchObject({ code: 'NET_FAILED', message: `ECONNRESET a.test:443 (${text})` });
    expect(connectionFailure(hungUp, PROXIED)).toMatchObject({ code: 'NET_PROXY', message: `proxy failed: ECONNRESET proxy.test:3128 (${text})` });
  });

  it.each(['socket hang up: secret', 'secret socket hang up', 'Socket Hang Up', 'socket hang up\n', ''])('repeats nothing that only looks like it: %j', (text) => {
    expect(connectionFailure(foreign({ code: 'ECONNRESET' }, text), DIRECT).message).toBe('ECONNRESET a.test:443');
  });

  it('reads the first try of an AggregateError, whose own message is empty', () => {
    const tries = ['::1', '127.0.0.1'].map((address) => foreign({ code: 'ECONNREFUSED', syscall: 'connect', address }));
    expect(connectionFailure(Object.assign(new AggregateError(tries), { code: 'ECONNREFUSED' }), DIRECT).message).toBe('connect ECONNREFUSED a.test:443');
    expect(connectionFailure(new AggregateError([]), DIRECT).message).toBe('connection to a.test:443 failed');
  });

  it.each([undefined, null, 'secret', 7])('takes %j, which is no error', (thrown) => {
    expect(connectionFailure(thrown, DIRECT)).toMatchObject({ code: 'NET_FAILED', message: 'connection to a.test:443 failed' });
  });

  it('is the proxy\'s while the proxy is what failed, whatever its code', () => {
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'DEPTH_ZERO_SELF_SIGNED_CERT']) {
      expect(connectionFailure(foreign({ code }), PROXIED)).toMatchObject({ code: 'NET_PROXY', message: `proxy failed: ${code} proxy.test:3128` });
    }
  });

  it('is the target\'s when its name does not resolve on the way to a proxy that is given the address', () => {
    const lookup = foreign({ code: 'ENOTFOUND', syscall: 'getaddrinfo' });
    const through = (looksUpTarget: boolean): Reached => ({ ...DIRECT, proxy: { name: 'proxy.test:1080', looksUpTarget, needsTimeout: true } });
    expect(connectionFailure(lookup, through(true))).toMatchObject({ code: 'NET_FAILED', message: 'getaddrinfo ENOTFOUND a.test:443' });
    expect(connectionFailure(lookup, through(false))).toMatchObject({ code: 'NET_PROXY', message: 'proxy failed: getaddrinfo ENOTFOUND proxy.test:1080' });
    expect(connectionFailure(foreign({}), through(true)).code).toBe('NET_PROXY');
  });

  it('is a proxy\'s refusal by status, or that it does not speak HTTP', () => {
    const { proxy } = PROXIED;
    if (proxy === null) throw new Error('no proxy');
    expect(proxyRefused(proxy, 403).message).toBe('proxy failed: proxy.test:3128 refused with status 403');
    for (const status of [Number.NaN, 0, 99, 1000]) expect(proxyRefused(proxy, status).message).toBe('proxy failed: proxy.test:3128 did not answer with HTTP');
  });

  it('carries no foreign error and keeps one of its own', () => {
    const failure = connectionFailure(foreign({ code: 'ECONNRESET' }), DIRECT);
    expect(failure.cause).toBeUndefined();
    expect(connectionFailure(failure, PROXIED)).toBe(failure);
  });

  it('is a timeout of the target, or the proxy\'s when it never connected', () => {
    expect(timedOut('connection', 5, DIRECT)).toMatchObject({ code: 'NET_TIMEOUT', message: 'no connection within 5 ms from a.test:443' });
    expect(timedOut('connection', 5, PROXIED)).toMatchObject({ code: 'NET_PROXY', message: 'proxy failed: no connection within 5 ms from proxy.test:3128' });
    expect(timedOut('whole body', 5, PROXIED)).toMatchObject({ code: 'NET_TIMEOUT', message: 'the whole body did not come within 5 ms from a.test:443' });
    expect(timedOut('answer', 5, PROXIED)).toMatchObject({ code: 'NET_TIMEOUT', message: 'no answer within 5 ms from a.test:443' });
  });

  it('is a request not sent, by the code Node gives', () => {
    expect(notSent(foreign({ code: 'ERR_INVALID_CHAR' }), DIRECT.target).message).toBe('request to a.test:443 not sent: a header could not be sent (ERR_INVALID_CHAR)');
    expect(notSent(foreign({ code: 'ERR_OTHER' }), DIRECT.target).message).toBe('request to a.test:443 not sent (ERR_OTHER)');
    expect(notSent(new Error('secret'), DIRECT.target).message).toBe('request to a.test:443 not sent');
  });

  it('names the port a URL leaves out', () => {
    expect([over('http', 'a.test/'), 'https://a.test/', over('http', 'a.test:81/')].map((url) => endpointOf(new URL(url)))).toEqual(['a.test:80', 'a.test:443', 'a.test:81']);
  });
});
