/**
 * The request behind OpenAIEmbeddingProvider: `POST {base}/embeddings`, of OpenAI's service or of any
 * server that speaks its protocol.
 *
 * It changes nothing at the server, so it may be asked again after a failure, a 429 included. An answer
 * that was lost on its way can be billed twice for that.
 */

import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { decodeTextContent, VatError } from '@vibe-agent-toolkit/utils';
import { readEnv } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, type NetResponse, retryAfterMs, withoutKey } from '@vibe-agent-toolkit/utils/net';
import { z } from 'zod';

import { USER_AGENT } from './user-agent.js';

const EMBEDDING_REQUEST_FAILED = 'EMBEDDING_REQUEST_FAILED';

const BOUNDS = {
  userAgent: USER_AGENT,
  connectTimeoutMs: 10_000,
  responseTimeoutMs: 120_000,
  body: { maxBytes: 67_108_864, idleMs: 30_000, totalMs: 300_000 },
} as const;

/** The wait before the second and the third attempt, when the server names none. There is no fourth. */
const WAITS_MS = [500, 1000] as const;
/** The longest wait: a server that asks for more has given its answer. */
const MAX_WAIT_MS = 60_000;

/** Where the request goes, and as whom. */
export interface EmbeddingService {
  readonly key: string;
  readonly base: string;
  readonly organization: string | undefined;
  readonly project: string | undefined;
}

/** What is asked for. */
interface EmbeddingQuestion {
  readonly model: string;
  readonly input: string | readonly string[];
  /** The size of a vector, for a model that offers more than one; `undefined` leaves it to the model. */
  readonly dimensions: number | undefined;
}

const failed = (why: string, cause?: unknown): VatError =>
  new VatError(EMBEDDING_REQUEST_FAILED, `The embedding request failed: ${why}`, cause === undefined ? undefined : { cause });
const notSent = (why: string): VatError => new VatError(EMBEDDING_REQUEST_FAILED, `The embedding request was not sent: ${why}`);

/**
 * The service the environment names (`OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`), or OpenAI's own.
 *
 * @param apiKey - The key to send, or `undefined` for that of `OPENAI_API_KEY`; without one the request is refused, not this
 */
export function embeddingService(apiKey: string | undefined): EmbeddingService {
  const stated = (value: string | undefined): string | undefined => (value?.trim() === '' ? undefined : value?.trim());
  return {
    key: (apiKey ?? readEnv('OPENAI_API_KEY'))?.trim() ?? '',
    base: stated(readEnv('OPENAI_BASE_URL')) ?? 'https://api.openai.com/v1',
    organization: stated(readEnv('OPENAI_ORG_ID')),
    project: stated(readEnv('OPENAI_PROJECT_ID')),
  };
}

/** The URL to ask. What is wrong with a base is said without quoting it: it can hold a login. */
function targetOf(base: string): URL {
  const url = URL.parse(`${base}${base.endsWith('/') ? '' : '/'}embeddings`);
  if (url === null || !['http:', 'https:'].includes(url.protocol)) throw notSent('OPENAI_BASE_URL is not an http or https URL.');
  if (url.username !== '' || url.password !== '') throw notSent('OPENAI_BASE_URL holds a login. Name the server without one; the API key is what is sent.');
  return url;
}

/** What Node sends in a header: a tab, printable ASCII and the upper half of Latin-1. */
const HEADER_TEXT = /^[\t -~\u0080-\u00FF]+$/u;

/** The headers. Node refuses one it cannot send as it reports a lost connection, which would be asked again. */
function headersOf({ key, organization, project }: EmbeddingService): Record<string, string> {
  if (!HEADER_TEXT.test(key)) throw notSent('the API key is empty, or holds a character that no header can.');
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' };
  for (const [name, header, value] of [
    ['OPENAI_ORG_ID', 'openai-organization', organization],
    ['OPENAI_PROJECT_ID', 'openai-project', project],
  ] as const) {
    if (value === undefined) continue;
    if (!HEADER_TEXT.test(value)) throw notSent(`${name} holds a character that no header can.`);
    headers[header] = value;
  }
  return headers;
}

/** How one attempt that gave no vectors ended. */
interface Refusal {
  readonly error: VatError;
  readonly again: boolean;
  /** The wait the server asked for, if any. */
  readonly askedMs: number | null;
}

const isSuccess = (status: number): boolean => status >= 200 && status < 300;
const isPassing = (status: number): boolean => status === 408 || status === 409 || status === 429 || status >= 500;

/** What a request without a whole answer comes to: its status, when that was a refusal, or the connection's own failure. */
function lost(error: NetError): Refusal {
  const { code, status } = error;
  if (status !== null && !isSuccess(status)) return { error: failed(`status ${String(status)}; ${error.message}`, error), again: isPassing(status), askedMs: null };
  return { error: failed(error.message, error), again: code === 'NET_FAILED' || code === 'NET_TIMEOUT', askedMs: null };
}

/** The service's own document, of which only the code is read. */
const ErrorBodySchema = z.object({ error: z.object({ code: z.string().regex(/^\w{1,64}$/u) }).passthrough() }).passthrough();

/** A body as JSON; `undefined` when it is none. */
function jsonOf(body: Uint8Array | null): unknown {
  try {
    return JSON.parse(decodeTextContent(body ?? new Uint8Array()).text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** The wait an answer asks for, in the header OpenAI adds or in the standard one. */
function askedWaitMs(headers: NetResponse['headers']): number | null {
  const milliseconds = Number.parseFloat(headers['retry-after-ms'] ?? '');
  return milliseconds >= 0 ? milliseconds : retryAfterMs(headers['retry-after'], Date.now());
}

/** What a refusal comes to. The service's own text is left out: it can quote the key. */
function refused({ status, headers, body }: NetResponse, key: string): Refusal {
  const code = ErrorBodySchema.safeParse(jsonOf(body)).data?.error.code;
  const id = /^[\w-]{1,128}$/u.exec(headers['x-request-id'] ?? '')?.[0];
  const said = [code === undefined ? '' : `, code ${withoutKey(code, key)}`, id === undefined ? '' : `, request ${withoutKey(id, key)}`];
  const told = headers['x-should-retry'];
  return {
    error: failed(`status ${String(status)}${said.join('')}`),
    again: told === 'true' || (told !== 'false' && isPassing(status)),
    askedMs: askedWaitMs(headers),
  };
}

/** The service's own document, of which only the vectors are read. */
const AnswerSchema = z.object({ data: z.array(z.object({ embedding: z.string() }).passthrough()) }).passthrough();

/** One vector: 32-bit little-endian floats in base64; `undefined` when it is anything else. */
function decoded(text: string): number[] | undefined {
  const bytes = Buffer.from(text, 'base64');
  const whole = bytes.toString('base64');
  // Node skips what is not base64, so only text that comes back the same was all of it. Its padding may be left out.
  if (bytes.length === 0 || bytes.length % 4 !== 0 || ![whole, whole.replaceAll('=', '')].includes(text)) return undefined;
  return Array.from({ length: bytes.length / 4 }, (_, at) => bytes.readFloatLE(at * 4));
}

/** The vectors of an answer: as many as were asked for and all of one length, or a failure. */
function vectorsOf(body: Uint8Array | null, count: number): number[][] {
  const answer = AnswerSchema.safeParse(jsonOf(body));
  if (!answer.success) throw failed('the server did not answer with embeddings in base64, the format it was asked for.');
  const vectors = answer.data.data.map(({ embedding }) => decoded(embedding));
  if (vectors.length !== count) throw failed(`the server answered with ${String(vectors.length)} embeddings for ${String(count)} texts.`);
  return vectors.map((vector) => {
    if (vector === undefined) throw failed('the server answered with an embedding that is not 32-bit floats in base64.');
    if (vector.length !== vectors[0]?.length) throw failed('the server answered with embeddings of different lengths.');
    return vector;
  });
}

/**
 * Ask for the embeddings of one text or several, at most three times.
 *
 * @param service - From {@link embeddingService}
 * @param question - What to embed, and how
 * @returns One vector for each text, in the order the server gave them
 * @throws VatError `EMBEDDING_REQUEST_FAILED`; it holds neither the key nor any text of the server's
 */
export async function requestEmbeddings(service: EmbeddingService, question: EmbeddingQuestion): Promise<number[][]> {
  const { model, input, dimensions } = question;
  const url = targetOf(service.base);
  const headers = headersOf(service);
  const content = Buffer.from(JSON.stringify({ model, input, dimensions, encoding_format: 'base64' }));
  // A proxy is sent all of a plain http request, the key too, so that one goes to the server itself.
  const route = url.protocol === 'http:' ? 'direct' : 'environment';

  const count = typeof input === 'string' ? 1 : input.length;

  const ask = async (): Promise<number[][] | Refusal> => {
    try {
      const answer = await fetch('embeddings', url.href, { ...BOUNDS, method: 'POST', route, headers, content });
      return isSuccess(answer.status) ? vectorsOf(answer.body, count) : refused(answer, service.key);
    } catch (error) {
      if (error instanceof NetError) return lost(error);
      throw error;
    }
  };

  const attempt = async (number: number): Promise<number[][]> => {
    const outcome = await ask();
    if (Array.isArray(outcome)) return outcome;
    const { error, again, askedMs } = outcome;
    const usualMs = WAITS_MS[number];
    if (!again || usualMs === undefined) throw error;
    if (askedMs !== null && askedMs > MAX_WAIT_MS) {
      throw new VatError(EMBEDDING_REQUEST_FAILED, `${error.message}. The server asked to wait ${String(Math.ceil(askedMs / 1000))} s before asking again.`, { cause: error.cause });
    }
    // Shorter by chance, so that callers turned down together do not all come back together.
    await sleep(askedMs ?? usualMs - randomInt(usualMs / 4 + 1));
    return await attempt(number + 1);
  };
  return await attempt(0);
}
