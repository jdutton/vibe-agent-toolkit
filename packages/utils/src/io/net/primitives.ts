/**
 * The network primitive: the one place VAT makes an HTTP request. Every request is counted before it
 * is made and timed on its own ({@link performAtNetwork}): each redirect, each retry of a 429 and
 * the answer to a login challenge. What a hop is and what it may carry is decided in `policy.ts`.
 *
 * Each request has connections of its own, closed before {@link fetch} answers, whatever it answers,
 * so nothing here keeps a process alive. An unwanted body is not read: its connection is closed once
 * the headers are in.
 *
 * `node:http` and `node:https` are looked up at call time on their default objects, so a test's
 * double is seen. TLS checks are Node's own and no caller can turn them off.
 */

import type { ClientRequest, IncomingMessage } from 'node:http';
import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import type { Socket } from 'node:net';
import nodeTls from 'node:tls';

import type * as ProxyLibrary from 'proxy-agent';

import { countIo } from '../../work-counters.js';
import { performAtNetwork } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

import {
  type Answer,
  connectionFailure,
  encodedBody,
  endpointOf,
  firstHop,
  headersOf,
  type Hop,
  hostClassOf,
  NetError,
  type NextHop,
  nextHop,
  notSent,
  type ProxyRoute,
  proxyRefused,
  proxyRouteOf,
  type Reached,
  type Retry429,
  timedOut,
} from './policy.js';

/** The bounds on a body that is read. */
interface BodyBounds {
  readonly maxBytes: number;
  /** The longest wait for the next bytes. */
  readonly idleMs: number;
  /** The longest the whole body may take, from its headers. */
  readonly totalMs: number;
}

/** One request, redirects and retries included. Every bound is stated: there is no default. */
export interface NetRequest {
  readonly method: 'HEAD' | 'GET';
  readonly userAgent: string;
  /** Sent to the URL's own origin only. Every value is treated as a secret. */
  readonly headers?: Readonly<Record<string, string>>;
  /** One redirect more fails. */
  readonly maxRedirects: number;
  /** Per request: the time to connect, a proxy's tunnel and TLS included. */
  readonly connectTimeoutMs: number;
  /** Per request: from the connection to the headers. */
  readonly responseTimeoutMs: number;
  /** Omitted, a 429 is an answer like any other. */
  readonly retry429?: Retry429;
  /** `discard` closes the connection once the headers are in. */
  readonly body: 'discard' | BodyBounds;
  readonly signal?: AbortSignal;
}

/** The last answer: any status, a 404 or a 500 included. */
export interface NetResponse extends Answer {
  /**
   * Whether it came from a proxy that answers in the target's place, as one does for plain http. Then
   * a refusal may be the proxy's own, and nothing here can tell.
   */
  readonly forwarded: boolean;
  /**
   * `null` when it was discarded, or when an answer outside 2xx has an encoded one: its status is what
   * it says, and nothing here decodes a `content-encoding`. Empty for `HEAD`.
   */
  readonly body: Uint8Array | null;
}

/** One request's end: what to ask next, or the answer. */
type Exchanged = { readonly next: NextHop } | { readonly next: null; readonly response: NetResponse };

const aborted = (): NetError => new NetError('NET_ABORTED', 'the request was aborted');

/** One timer: setting it again replaces what it waits for. */
class Deadline {
  #timer: NodeJS.Timeout | undefined;

  set(ms: number, expired: () => void): void {
    this.clear();
    this.#timer = setTimeout(expired, ms);
  }

  clear(): void {
    clearTimeout(this.#timer);
  }
}

/** A message's headers, a repeated one joined as HTTP joins it. */
function plainHeaders(message: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    Object.entries(message.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]])),
  );
}

/** One request and its answer, on connections of its own. */
class Exchange {
  readonly #hop: Hop;
  readonly #request: NetRequest;
  /** Closes every connection opened for this request, one a proxy agent has not handed over yet included. */
  readonly #connections = new AbortController();
  /** Rejects with the first failure; a later one is what closing causes. */
  readonly #failed = Promise.withResolvers<never>();
  readonly #waiting = new Deadline();
  readonly #wholeBody = new Deadline();
  #proxy: ProxyRoute | null = null;
  /** Whether the proxy has connected this request to its target. */
  #tunnelled = false;
  #connected = false;

  constructor(hop: Hop, request: NetRequest) {
    this.#hop = hop;
    this.#request = request;
  }

  async run(library: typeof ProxyLibrary): Promise<Exchanged> {
    // It may reject after the race that watches it has settled.
    this.#failed.promise.catch(() => undefined);
    const { signal } = this.#request;
    const cancel = (): void => this.#failed.reject(aborted());
    signal?.addEventListener('abort', cancel, { once: true });
    const agent = this.#agent(library);
    let sent: ClientRequest | undefined;
    try {
      sent = this.#send(agent);
      const message = await this.#orFailed(this.#answerTo(sent));
      return await this.#settle(message);
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#waiting.clear();
      this.#wholeBody.clear();
      sent?.destroy();
      this.#connections.abort();
      agent.destroy();
    }
  }

  /** `work`, or the first failure met while it runs. */
  async #orFailed<T>(work: Promise<T>): Promise<T> {
    return await Promise.race([this.#failed.promise, work]);
  }

  #reached(): Reached {
    const atProxy = this.#proxy !== null && (this.#proxy.forwards || !this.#tunnelled);
    return { target: this.#hop.url, proxy: atProxy ? this.#proxy : null, connected: this.#connected };
  }

  readonly #fail = (error: unknown): void => this.#failed.reject(connectionFailure(error, this.#reached()));

  #allow(timer: Deadline, waitedFor: Parameters<typeof timedOut>[0], ms: number): void {
    timer.set(ms, () => this.#failed.reject(timedOut(waitedFor, ms, this.#reached())));
  }

  /** The agent that picks a proxy from the environment, or none, as the library does, and says which it picked. */
  #agent(library: typeof ProxyLibrary): ProxyLibrary.ProxyAgent {
    const { url } = this.#hop;
    const options = { signal: this.#connections.signal };
    const agent = new library.ProxyAgent(options);
    // Said, not left to the library, which otherwise reads it off a stack trace.
    agent.protocol = url.protocol;
    const settingFor = agent.getProxyForUrl;
    agent.getProxyForUrl = async (_url, request) => {
      const setting = await settingFor(url.href, request);
      if (setting === '') return setting;
      this.#proxy = proxyRouteOf(setting, url, Object.keys(library.proxies));
      if (this.#proxy.needsTimeout) agent.connectOpts = { ...options, timeout: this.#request.connectTimeoutMs };
      return setting;
    };
    return agent;
  }

  #send(agent: ProxyLibrary.ProxyAgent): ClientRequest {
    const { url } = this.#hop;
    const secure = url.protocol === 'https:';
    const defaultPort = secure ? 443 : 80;
    // An IPv6 address is bracketed in a URL and bare in a connection.
    const host = url.hostname.replaceAll(/[[\]]/gu, '');
    try {
      const sent = (secure ? nodeHttps : nodeHttp).request({
        method: this.#request.method,
        protocol: url.protocol,
        host,
        port: url.port === '' ? defaultPort : Number(url.port),
        defaultPort,
        path: `${url.pathname}${url.search}`,
        headers: headersOf(this.#hop, this.#request.userAgent, this.#request.body !== 'discard'),
        agent,
        // Node's own check, told the host: through a tunnel to an address it is otherwise given the proxy's.
        checkServerIdentity: (_name: string, certificate: nodeTls.PeerCertificate) => nodeTls.checkServerIdentity(host, certificate),
      });
      sent.on('error', this.#fail);
      this.#watchProxy(sent);
      sent.once('socket', (socket) => this.#watchConnection(socket, secure));
      return sent;
    } catch (error: unknown) {
      throw notSent(error, url);
    }
  }

  async #answerTo(sent: ClientRequest): Promise<IncomingMessage> {
    this.#allow(this.#waiting, 'connection', this.#request.connectTimeoutMs);
    const { promise, resolve } = Promise.withResolvers<IncomingMessage>();
    sent.once('response', resolve);
    sent.end();
    return await promise;
  }

  /** Follow what the proxy library says on the request. Its events carry the proxy's URL, password included: nothing of it is kept. */
  #watchProxy(sent: ClientRequest): void {
    sent.on('proxyConnect', ({ statusCode }: { readonly statusCode?: number }) => {
      // Only a tunnel's answer has a status. The library would replay a refused one as the target's.
      if (this.#proxy !== null && statusCode !== undefined && statusCode !== 200) this.#failed.reject(proxyRefused(this.#proxy, statusCode));
    });
    sent.on('proxy', ({ socket }: { readonly socket?: Socket }) => {
      if (socket === undefined) return;
      this.#tunnelled = true;
      // The library leaves this one with no error listener, and closing it raises one.
      socket.on('error', this.#fail);
      // The bound on opening the tunnel is not one on what then goes through it.
      sent.once('socket', () => socket.setTimeout(0));
    });
  }

  #watchConnection(socket: Socket, secure: boolean): void {
    // Heard here first: a SOCKS agent answers a failed handshake by destroying the request, which hides why.
    socket.on('error', this.#fail);
    const connected = (): void => {
      this.#connected = true;
      this.#allow(this.#waiting, 'answer', this.#request.responseTimeoutMs);
    };
    if (secure) socket.once('secureConnect', connected);
    else if (socket.connecting) socket.once('connect', connected);
    else connected();
  }

  /** Decide what the answer asks for, and read its body when it is the last one and wanted. */
  async #settle(message: IncomingMessage): Promise<Exchanged> {
    this.#waiting.clear();
    message.on('error', this.#fail);
    const answer: Answer = { status: message.statusCode ?? 0, headers: plainHeaders(message) };
    // A 407 to plain http can only be the proxy's own.
    if (this.#proxy !== null && answer.status === 407 && this.#hop.url.protocol === 'http:') throw proxyRefused(this.#proxy, answer.status);
    const next = nextHop(this.#hop, answer, this.#request, Date.now());
    if (next !== null) return { next };
    const bounds = this.#boundsFor(answer);
    const body = bounds === null ? null : await this.#orFailed(this.#read(message, bounds));
    return { next, response: { ...answer, forwarded: this.#proxy?.forwards ?? false, body } };
  }

  /** The bounds to read `answer`'s body under; `null` leaves it unread. An encoded one is never handed over as if it were plain. */
  #boundsFor(answer: Answer): BodyBounds | null {
    const { body, method } = this.#request;
    if (body === 'discard') return null;
    const encoded = method === 'HEAD' ? null : encodedBody(answer.headers, this.#hop.url);
    if (encoded === null) return body;
    // A failure's status matters more than its text, so it is not lost to the refusal.
    if (answer.status >= 200 && answer.status < 300) throw encoded;
    return null;
  }

  async #read(message: IncomingMessage, { maxBytes, idleMs, totalMs }: BodyBounds): Promise<Uint8Array> {
    const tooLarge = (): NetError => new NetError('NET_TOO_LARGE', `the body from ${endpointOf(this.#hop.url)} is larger than ${maxBytes} bytes`);
    // An answer to HEAD declares the length of the body it leaves out.
    if (this.#request.method === 'GET' && Number(message.headers['content-length']) > maxBytes) throw tooLarge();
    const { promise, resolve } = Promise.withResolvers<Uint8Array>();
    const chunks: Uint8Array[] = [];
    let size = 0;
    this.#allow(this.#wholeBody, 'body', totalMs);
    this.#allow(this.#waiting, 'body', idleMs);
    message.on('data', (chunk: Uint8Array) => {
      countIo('io.net.bytes', chunk.byteLength);
      size += chunk.byteLength;
      if (size > maxBytes) {
        message.pause();
        this.#failed.reject(tooLarge());
        return;
      }
      chunks.push(chunk);
      this.#allow(this.#waiting, 'body', idleMs);
    });
    message.once('end', () => resolve(new Uint8Array(Buffer.concat(chunks, size))));
    return await promise;
  }
}

/** Wait `ms`, or until `signal` aborts. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms === 0) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const cancel = (): void => reject(aborted());
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Make `hop`, then what its answer asks for. Each hop uses up a redirect, a retry or the one login, so it ends. */
async function follow(purpose: IoPurpose, hop: Hop, request: NetRequest, library: typeof ProxyLibrary): Promise<NetResponse> {
  if (request.signal?.aborted === true) throw aborted();
  const exchanged = await performAtNetwork('fetch', purpose, hostClassOf(hop.url), async () => await new Exchange(hop, request).run(library));
  if (exchanged.next === null) return exchanged.response;
  if (exchanged.next.redirected) countIo('io.net.redirects', 1);
  await pause(exchanged.next.waitMs, request.signal);
  return await follow(purpose, exchanged.next.hop, request, library);
}

/**
 * Make one HTTP request, through the proxy the environment names (`HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, `NO_PROXY`), following redirects. The method is kept across them; caller headers and
 * a login in the URL are not kept across origins. A login is sent only once its origin answers 401
 * asking for Basic. A redirect with no `Location`, or to the same URL, is the answer.
 *
 * @param purpose - Why the request is made
 * @param url - An absolute http or https URL; its fragment is not sent
 * @returns The last answer, whatever its status
 * @throws NetError for everything else, by `code`; it carries no URL, header, login or foreign error
 */
export async function fetch(purpose: IoPurpose, url: string, request: NetRequest): Promise<NetResponse> {
  const hop = firstHop(url, request.headers ?? {});
  return await follow(purpose, hop, request, await import('proxy-agent'));
}
