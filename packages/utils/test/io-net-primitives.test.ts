/**
 * The network primitive's clock and its clean-up, against a request that is only an emitter: each
 * bound expires when it says and no later one is left running, whatever ended the request. What real
 * servers see is `integration/net.integration.test.ts`.
 */

import { EventEmitter, getEventListeners } from 'node:events';
import nodeHttp from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetch, type NetReadRequest, type NetRequest, type NetResponse } from '../src/net.js';
import { readWorkCounters, resetWorkCounterState } from '../src/work-counters.js';

import { over, stubProxyEnv } from './helpers/net-servers.js';

const URL_ASKED = over('http', 'a.test/');
const BODY = { maxBytes: 10, idleMs: 300, totalMs: 1000 };
const REQUEST = { method: 'GET', userAgent: 'ua', maxRedirects: 1, connectTimeoutMs: 100, responseTimeoutMs: 200, body: BODY } satisfies NetRequest;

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
  /** Each piece handed over, with what to call once it was accepted. */
  readonly write = vi.fn<(piece: Uint8Array, accepted: (error?: Error) => void) => void>();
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

const start = (more: Partial<NetReadRequest> = {}): Promise<NetResponse> => {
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

/** A `POST` of `bytes`, under the same bounds as every read here. */
const writeOf = (bytes: number): NetRequest => {
  const { userAgent, connectTimeoutMs, responseTimeoutMs, body } = REQUEST;
  return { userAgent, connectTimeoutMs, responseTimeoutMs, body, method: 'POST', route: 'environment', content: new Uint8Array(bytes) };
};

/** A write of `bytes`, whose first piece was handed over. */
async function writing(bytes: number, signal?: AbortSignal): Promise<{ readonly answer: Promise<NetResponse>; readonly made: FakeRequest }> {
  const answer = fetch('serviceApi', URL_ASKED, { ...writeOf(bytes), ...(signal === undefined ? {} : { signal }) });
  answer.catch(() => undefined);
  const made = await request();
  made.connect();
  return { answer, made };
}

describe('content', () => {
  const PIECE = 65_536;
  const pieces = (made: FakeRequest): number[] => made.write.mock.calls.map(([piece]) => piece.byteLength);
  const accept = (made: FakeRequest, error?: Error): void => made.write.mock.lastCall?.[1](error);

  it('is handed over once there is a connection, each piece once the one before was accepted', async () => {
    const answer = fetch('serviceApi', URL_ASKED, writeOf(PIECE + 1));
    const made = await request();
    made.emit('socket', made.socket);
    expect(pieces(made)).toEqual([]);
    made.socket.emit('connect');
    expect(pieces(made)).toEqual([PIECE]);
    accept(made);
    expect([pieces(made), made.end.mock.calls.length]).toEqual([[PIECE, 1], 0]);
    accept(made);
    expect(made.end).toHaveBeenCalledOnce();
    const message = new FakeMessage(200);
    made.emit('response', message);
    message.emit('end');
    expect((await answer).status).toBe(200);
  });

  it('that keeps being accepted outlasts the bound on the answer, which then runs from its end', async () => {
    const { answer, made } = await writing(3 * PIECE);
    for (let accepted = 0; accepted < 3; accepted += 1) {
      await vi.advanceTimersByTimeAsync(199);
      accept(made);
    }
    expect(made.end).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(199);
    made.emit('response', new FakeMessage(500, { 'content-encoding': 'gzip' }));
    expect(await answer).toMatchObject({ status: 500, body: null });
  });

  it('that is no longer accepted ends it, and the piece on its way counts as sent', async () => {
    const { answer, made } = await writing(3 * PIECE);
    accept(made);
    await vi.advanceTimersByTimeAsync(200);
    await expect(answer).rejects.toMatchObject({ code: 'NET_TIMEOUT', contentSent: 2 * PIECE, status: null });
  });

  it('is held back once the server has refused it', async () => {
    const refused = await writing(3 * PIECE);
    const message = new FakeMessage(413);
    refused.made.emit('response', message);
    accept(refused.made);
    expect(pieces(refused.made)).toEqual([PIECE]);
    message.emit('end');
    expect((await refused.answer).status).toBe(413);
  });

  it('that is aborted ends it, and the piece on its way counts as sent', async () => {
    const stop = new AbortController();
    const { answer } = await writing(3 * PIECE, stop.signal);
    stop.abort();
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED', contentSent: PIECE, status: null });
  });

  it('is not handed over after a piece that failed', async () => {
    const { answer, made } = await writing(3 * PIECE);
    accept(made, new Error('secret'));
    expect(pieces(made)).toEqual([PIECE]);
    made.emit('error', Object.assign(new Error('secret'), { code: 'EPIPE' }));
    await expect(answer).rejects.toMatchObject({ code: 'NET_FAILED', contentSent: PIECE });
  });

  it('goes on after an early success, whose body has its own bounds', async () => {
    const { answer, made } = await writing(2 * PIECE);
    made.emit('response', new FakeMessage(200));
    accept(made);
    expect(pieces(made)).toEqual([PIECE, PIECE]);
    await vi.advanceTimersByTimeAsync(300);
    await expect(answer).rejects.toMatchObject({ message: 'no body within 300 ms from a.test:80', status: 200 });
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
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED', contentSent: 0, status: 429 });
  });

  it('an abort made before the wait begins ends it at once', async () => {
    const stop = new AbortController();
    const answer = start({ retry429: { times: 1, withoutHeaderMs: 5000 }, signal: stop.signal });
    const first = await request();
    // The last thing a request does is let go of its connection, when it no longer hears the signal.
    first.destroy.mockImplementation(() => stop.abort());
    await first.answer(429);
    expect(vi.getTimerCount()).toBe(0);
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED', contentSent: 0, status: 429 });
  });

  it('an abort made as a redirect is followed says what was answered', async () => {
    const stop = new AbortController();
    const answer = start({ signal: stop.signal });
    const first = await request();
    first.destroy.mockImplementation(() => stop.abort());
    await first.answer(302, { location: '/next' });
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED', contentSent: 0, status: 302 });
  });

  it('an abort made before anything was asked says that nothing was', async () => {
    await expect(start({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'NET_ABORTED', contentSent: null, status: null });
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

it('a proxy\'s connection is taken with bytes unread on it, where Node would ask whether there are', async () => {
  const answer = start({ body: 'discard' });
  const made = await request();
  const handles = [{ hasPendingRead: () => true }, {}, null];
  for (const _handle of handles) {
    made.emit('proxy', { proxy: 'made-up', socket: Object.assign(new FakeSocket(), { _handle, setTimeout: vi.fn() }) });
  }
  await made.answer(200);
  expect((await answer).status).toBe(200);
  expect(handles[0]?.hasPendingRead?.()).toBe(false);
  // Nothing is added where Node has no such question.
  expect(handles.slice(1)).toEqual([{}, null]);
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
    await expect(answer).rejects.toMatchObject({ message: 'request to a.test:80 not sent (ERR_OTHER)', contentSent: null });
  });

  it('by abort while waiting for the answer closes the request', async () => {
    const stop = new AbortController();
    const answer = start({ signal: stop.signal });
    (await request()).connect();
    stop.abort();
    await expect(answer).rejects.toMatchObject({ code: 'NET_ABORTED' });
  });
});
