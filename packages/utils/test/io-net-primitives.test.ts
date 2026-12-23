/**
 * The network primitive's clock and its clean-up, against a request that is only an emitter: each
 * bound expires when it says and no later one is left running, whatever ended the request. What real
 * servers see is `integration/net.integration.test.ts`.
 */

import { EventEmitter, getEventListeners } from 'node:events';
import nodeHttp from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetch, type NetRequest, type NetResponse } from '../src/net.js';
import { readWorkCounters, resetWorkCounterState } from '../src/work-counters.js';

import { over, stubProxyEnv } from './helpers/net-servers.js';

const URL_ASKED = over('http', 'a.test/');
const BODY = { maxBytes: 10, idleMs: 300, totalMs: 1000 };
const REQUEST: NetRequest = { method: 'GET', userAgent: 'ua', maxRedirects: 1, connectTimeoutMs: 100, responseTimeoutMs: 200, body: BODY };

/** A connection still to be made. */
class FakeSocket extends EventEmitter {
  readonly connecting = true;
}

/** An answer's message. */
class FakeMessage extends EventEmitter {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly pause = vi.fn();

  constructor(status: number, headers: Readonly<Record<string, string>> = {}) {
    super();
    this.statusCode = status;
    this.headers = headers;
  }
}

/** One request as the primitive holds it, driven by the test. */
class FakeRequest extends EventEmitter {
  readonly socket = new FakeSocket();
  readonly end = vi.fn();
  readonly destroy = vi.fn();

  connect(): void {
    this.emit('socket', this.socket);
    this.socket.emit('connect');
  }

  /** Answer, and let the primitive take it in: a real message holds its body until it is listened to. */
  async answer(status: number, headers?: Readonly<Record<string, string>>): Promise<FakeMessage> {
    const message = new FakeMessage(status, headers);
    this.connect();
    this.emit('response', message);
    await vi.advanceTimersByTimeAsync(0);
    return message;
  }
}

let sent: FakeRequest[] = [];
let awaited = new Map<number, PromiseWithResolvers<FakeRequest>>();

function slot(n: number): PromiseWithResolvers<FakeRequest> {
  const known = awaited.get(n) ?? Promise.withResolvers<FakeRequest>();
  awaited.set(n, known);
  return known;
}

/** The `n`th request, once it is made. */
const request = async (n = 0): Promise<FakeRequest> => await slot(n).promise;

const start = (more: Partial<NetRequest> = {}): Promise<NetResponse> => {
  const answer = fetch('webCheck', URL_ASKED, { ...REQUEST, ...more });
  // Awaited by the test after it has driven the request.
  answer.catch(() => undefined);
  return answer;
};

beforeEach(async () => {
  stubProxyEnv();
  // Loaded before the clock is faked.
  await import('proxy-agent');
  vi.useFakeTimers();
  resetWorkCounterState();
  sent = [];
  awaited = new Map();
  vi.spyOn(nodeHttp, 'request').mockImplementation((() => {
    const made = new FakeRequest();
    slot(sent.length).resolve(made);
    sent.push(made);
    return made;
  }) as never);
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  for (const made of sent) expect(made.destroy).toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('each bound', () => {
  it('on the connection runs until it is made', async () => {
    const answer = start();
    await request();
    await vi.advanceTimersByTimeAsync(100);
    await expect(answer).rejects.toThrow('no connection within 100 ms from a.test:80');
  });

  it('on the answer runs from the connection', async () => {
    const answer = start();
    const made = await request();
    await vi.advanceTimersByTimeAsync(99);
    made.connect();
    await vi.advanceTimersByTimeAsync(199);
    (await made.answer(200)).emit('end');
    expect((await answer).status).toBe(200);
  });

  it('on the answer ends it', async () => {
    const answer = start();
    (await request()).connect();
    await vi.advanceTimersByTimeAsync(200);
    await expect(answer).rejects.toThrow('no answer within 200 ms from a.test:80');
  });

  it('on the next bytes starts again with each', async () => {
    const answer = start();
    const message = await (await request()).answer(200);
    await vi.advanceTimersByTimeAsync(299);
    message.emit('data', new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(299);
    message.emit('data', new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(300);
    await expect(answer).rejects.toThrow('no body within 300 ms from a.test:80');
  });

  it('on the whole body does not', async () => {
    const answer = start();
    const message = await (await request()).answer(200);
    for (let at = 0; at < 1000; at += 250) {
      message.emit('data', new Uint8Array(1));
      await vi.advanceTimersByTimeAsync(250);
    }
    await expect(answer).rejects.toThrow('the whole body did not come within 1000 ms from a.test:80');
  });

  it('on the size is the last byte allowed', async () => {
    const whole = start();
    const message = await (await request()).answer(200);
    message.emit('data', new Uint8Array(10));
    message.emit('end');
    expect((await whole).body).toHaveLength(10);
    const over10 = start();
    (await (await request(1)).answer(200)).emit('data', new Uint8Array(11));
    await expect(over10).rejects.toMatchObject({ code: 'NET_TOO_LARGE' });
    const declared = start();
    await (await request(2)).answer(200, { 'content-length': '11' });
    await expect(declared).rejects.toMatchObject({ code: 'NET_TOO_LARGE' });
  });
});

describe('between requests', () => {
  it('a 429 waits as long as it asks, with nothing open', async () => {
    const answer = start({ body: 'discard', retry429: { times: 1 } });
    const first = await request();
    await first.answer(429, { 'retry-after': '3' });
    await vi.advanceTimersByTimeAsync(2999);
    expect([sent.length, first.destroy.mock.calls.length]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1);
    await (await request(1)).answer(200);
    expect(await answer).toMatchObject({ status: 200, body: null });
  });

  it('an abort ends the wait', async () => {
    const stop = new AbortController();
    const answer = start({ retry429: { times: 1, withoutHeaderMs: 5000 }, signal: stop.signal });
    await (await request()).answer(429);
    await vi.advanceTimersByTimeAsync(1);
    stop.abort();
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED' });
  });

  it('an abort made before the wait begins ends it at once', async () => {
    const stop = new AbortController();
    const answer = start({ retry429: { times: 1, withoutHeaderMs: 5000 }, signal: stop.signal });
    const first = await request();
    // The last thing a request does is let go of its connection, when it no longer hears the signal.
    first.destroy.mockImplementation(() => stop.abort());
    await first.answer(429);
    expect(vi.getTimerCount()).toBe(0);
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED' });
  });

  it('the signal is listened to by what is going on, and by nothing once it is over', async () => {
    const stop = new AbortController();
    const listeners = (): number => getEventListeners(stop.signal, 'abort').length;
    const answer = start({ body: 'discard', retry429: { times: 1, withoutHeaderMs: 5000 }, signal: stop.signal });
    const first = await request();
    expect(listeners()).toBe(1);
    await first.answer(429);
    expect(listeners()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    const second = await request(1);
    expect(listeners()).toBe(1);
    await second.answer(200);
    await answer;
    expect(listeners()).toBe(0);
  });

  it('a redirect is followed at once, and counted', async () => {
    const answer = start({ body: 'discard' });
    await (await request()).answer(302, { location: '/next' });
    await (await request(1)).answer(200);
    await answer;
    const counters = readWorkCounters();
    expect([counters['io.net.requests'], counters['io.net.requests.remote'], counters['io.net.redirects']]).toEqual([2, 2, 1]);
  });
});

describe('a failure', () => {
  it('of the connection is the first one heard, not what closing it raises', async () => {
    const answer = start();
    const made = await request();
    made.emit('socket', made.socket);
    made.socket.emit('error', Object.assign(new Error('secret'), { code: 'ECONNREFUSED', syscall: 'connect' }));
    made.emit('error', new Error('socket hang up'));
    await expect(answer).rejects.toThrow('connect ECONNREFUSED a.test:80');
  });

  it('to send says why by its code', async () => {
    vi.spyOn(nodeHttp, 'request').mockImplementation(() => {
      throw Object.assign(new TypeError('secret'), { code: 'ERR_INVALID_CHAR' });
    });
    await expect(start()).rejects.toThrow('request to a.test:80 not sent: a header could not be sent (ERR_INVALID_CHAR)');
  });

  it('to send that Node finds only once there is a connection is a failure too, not an uncaught error', async () => {
    const answer = start();
    const made = await request();
    made.end.mockImplementation(() => {
      throw Object.assign(new Error('secret'), { code: 'ERR_OTHER' });
    });
    made.connect();
    // Before the event returns: Node then sends whatever is already written.
    expect(made.destroy).toHaveBeenCalled();
    await expect(answer).rejects.toThrow('request to a.test:80 not sent (ERR_OTHER)');
  });

  it('by abort while waiting for the answer closes the request', async () => {
    const stop = new AbortController();
    const answer = start({ signal: stop.signal });
    (await request()).connect();
    stop.abort();
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED' });
  });
});
