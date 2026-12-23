import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { VatError, visibleText } from '@vibe-agent-toolkit/utils';
import { readEnv } from '@vibe-agent-toolkit/utils/io';
import { fetch, NetError, type NetRequest, retryAfterMs } from '@vibe-agent-toolkit/utils/net';

const ANTHROPIC_API_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const SKILLS_BETA_HEADER = 'skills-2025-10-02';

// ── Multipart form-data builder ────────────────────────────────────────

export interface MultipartFile {
  /** Form field name (e.g. 'files[]') */
  fieldName: string;
  /** Filename as seen by the server */
  filename: string;
  /** File content */
  content: Buffer;
}

export interface MultipartResult {
  body: Buffer;
  boundary: string;
  contentType: string;
}

/**
 * Percent-encode a `Content-Disposition` parameter (`name`, `filename`).
 *
 * RFC 7578 §4.2 requires `"`, CR and LF in these parameters be percent-encoded or
 * rejected; encoding the same three bytes is also what browsers emit. Without it a
 * value carrying CRLF closes the parameter and opens a new header line inside the
 * part — and these values ARE attacker-influenced: on the `--from-npm` path the skill
 * name comes from a downloaded package's YAML frontmatter (a double-quoted scalar
 * decodes `\r\n` into real CRLF), and the filename is spliced from paths in that same
 * package, so injected bytes land in front of a file's content.
 *
 * `%` is deliberately not escaped, matching the browser serialization servers parse.
 */
function escapeHeaderParameter(value: string): string {
  return value.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/**
 * Build a multipart/form-data body from string fields and file entries.
 * Pure function — no external dependencies.
 *
 * Field NAMES and FILENAMES are escaped (they are header parameters). Field VALUES are
 * not: a value is a part BODY, which a conformant reader consumes verbatim up to the
 * boundary, so percent-encoding one would corrupt every legitimate value containing a
 * `%`, a quote, or a newline. A hostile value can therefore make a garbage
 * `display_title`, but it cannot forge a part — that needs the boundary, which is 128
 * random bits per request.
 */
export function buildMultipartFormData(
  fields: Record<string, string>,
  files: MultipartFile[],
): MultipartResult {
  const boundary = `----VATBoundary${randomBytes(16).toString('hex')}`;
  const parts: Buffer[] = [];

  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${escapeHeaderParameter(name)}"\r\n\r\n` +
      `${value}\r\n`,
    ));
  }

  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${escapeHeaderParameter(file.fieldName)}"; ` +
        `filename="${escapeHeaderParameter(file.filename)}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`));

  return {
    body: Buffer.concat(parts),
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Path to a skill's versions collection, or to one version when `version` is given.
 *
 * Both ids are server-minted and opaque, so both are percent-encoded rather than
 * spliced in: an id carrying a `/` would otherwise address a different resource,
 * and for the POST that means appending a version to the wrong skill.
 */
export function skillVersionsPath(skillId: string, version?: string): string {
  const base = `${skillPath(skillId)}/versions`;
  return version === undefined ? base : `${base}/${apiIdSegment(version)}`;
}

/** Path to one skill. */
const skillPath = (skillId: string): string => `/v1/skills/${apiIdSegment(skillId)}`;

/**
 * An id as one segment of a path of the API: the one way any id gets into one. Encoding leaves an empty one, `.` and `..` as they are, and a URL
 * drops those: deleting version `..` of a skill would delete the skill.
 *
 * @throws VatError {@link ORG_API_REQUEST_REFUSED_CODE} for those three
 */
export function apiIdSegment(id: string): string {
  if (id === '' || id === '.' || id === '..') throw new VatError(ORG_API_REQUEST_REFUSED_CODE, `Not an id: ${JSON.stringify(id)}. Nothing was sent.`);
  return encodeURIComponent(id);
}

/** The bounds on every call. The answer's restarts with each piece of an upload that is accepted, so a slow one is not cut off. */
const API_BOUNDS = {
  userAgent: 'vibe-agent-toolkit (+https://github.com/jdutton/vibe-agent-toolkit)',
  connectTimeoutMs: 30_000,
  responseTimeoutMs: 120_000,
  body: { maxBytes: 16 * 1024 * 1024, idleMs: 120_000, totalMs: 300_000 },
} as const satisfies Partial<NetRequest>;

const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 60_000;
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
/**
 * The statuses outside 4xx that say the origin left the request undone: a 307 or 308 asks
 * for it to be made elsewhere.
 *
 * The rest of the 3xx and 5xx are no verdict on whether the origin acted: a 303 is how a
 * server answers a request it carried out, a 500 can follow the work, a proxy can answer
 * 503 for itself after passing the request on, and a gateway answers 502 and 504
 * on the origin's behalf. RFC 9110 §15.6.5: a 504 means the gateway "did
 * not receive a timely response from an upstream server" — the origin may have
 * performed the request and answered too late. §15.6.3: a 502 means it
 * "received an invalid response" from upstream, which the origin may have sent
 * AFTER acting.
 */
const NOT_ACTED_STATUSES = new Set([307, 308]);

/** The code of a call this client will not make, such as one whose path leads off the API's host: nothing was sent. */
export const ORG_API_REQUEST_REFUSED_CODE = 'ORG_API_REQUEST_REFUSED';
/** The code a call carries when its endpoint's key is not set: nothing was sent. */
export const ORG_API_KEY_MISSING_CODE = 'ORG_API_KEY_MISSING';
/** {@link ApiRequestError}'s code. */
export const API_REQUEST_CODE = 'API_REQUEST';
/** {@link ApiTransportError}'s code. */
export const API_TRANSPORT_CODE = 'API_TRANSPORT';

/**
 * What is known about a request that failed: it never reached the API; the API turned it down; it may
 * have been carried out; or the API answered that it was, and only the rest of its answer is missing.
 * Of all the attempts of a call, not only its last.
 */
export type ApiOutcome = 'not-sent' | 'refused' | 'unknown' | 'accepted';

/** What a status says about the request it answers. */
function outcomeOfStatus(status: number | undefined): ApiOutcome {
  if (status === undefined || status < 200) return 'unknown';
  if (status < 300) return 'accepted';
  return NOT_ACTED_STATUSES.has(status) || (status >= 400 && status < 500) ? 'refused' : 'unknown';
}

/** A failed HTTP exchange, carrying the status so a caller can branch on it. */
export class ApiRequestError extends VatError {
  /** @param outcome - Stated and not read off the status: an earlier attempt may have been carried out */
  constructor(
    message: string,
    readonly statusCode: number | undefined,
    readonly retryAfterHeader: string | undefined,
    readonly outcome: ApiOutcome,
    options?: { cause?: unknown },
  ) {
    super(API_REQUEST_CODE, message, options);
  }
}

/** What is known of a request that has no answer that could be read. */
interface ApiTransportFacts {
  /**
   * Bytes of its content that the last attempt handed over to be sent; `null` when nothing of that
   * request was, its headers included. What a call may have done is `outcome`, never this: an attempt
   * before the last may have got further.
   */
  readonly contentSent: number | null;
  /** The status of the last attempt's answer, whose rest could not be read. */
  readonly status: number | null;
  readonly outcome: ApiOutcome;
}

/**
 * A request with no answer that could be read.
 *
 * An error's CLASS is no evidence of how far the work got, so this one carries the
 * evidence: the network module records it as it sends, and is the `cause`. A call that never got as far as
 * the network, for want of a key say, is not one of these.
 */
export class ApiTransportError extends VatError implements ApiTransportFacts {
  readonly contentSent: number | null;
  readonly status: number | null;
  readonly outcome: ApiOutcome;

  constructor(message: string, facts: ApiTransportFacts, options?: { cause?: unknown }) {
    super(API_TRANSPORT_CODE, message, options);
    this.contentSent = facts.contentSent;
    this.status = facts.status;
    this.outcome = facts.outcome;
  }
}

export type ApiResponseOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

/** Cap on raw body text quoted into an error, so a full HTML page misses the terminal. */
const MAX_QUOTED_BODY_CHARS = 300;

/** The server's own words as a message shows them: on one line, with nothing a terminal would act on. */
const shown = (text: string): string => visibleText(text.replaceAll(/\s+/gu, ' '));

function quoteBody(responseText: string): string {
  const trimmed = responseText.trim();
  if (trimmed === '') return '(empty body)';
  if (trimmed.length <= MAX_QUOTED_BODY_CHARS) return shown(trimmed);
  return `${shown(trimmed.slice(0, MAX_QUOTED_BODY_CHARS))}… (truncated, ${String(trimmed.length)} characters)`;
}

/**
 * `JSON.parse`, or `undefined` when the text is not JSON — an edge proxy's HTML,
 * a bare gateway error, an empty body. ONLY a `SyntaxError` is that case: it is
 * the one thing `JSON.parse` throws for bad input, and anything else is a fault
 * in this process that must not be reported as a malformed body from the API.
 */
function parseJsonOrUndefined(text: string): { parsed: unknown } | undefined {
  try {
    return { parsed: JSON.parse(text) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** The API's own error message when the error body is JSON; the raw body otherwise. */
function errorDetail(responseText: string): string {
  const body = parseJsonOrUndefined(responseText);
  const message = (body?.parsed as { error?: { message?: unknown } } | null | undefined)?.error?.message;
  if (typeof message === 'string' && message !== '') return shown(message);
  return quoteBody(responseText);
}

/** What a status outside 2xx is reported as; `detail` is dropped for a redirect, which is its own reason. */
function statusError(statusCode: number | undefined, detail: string): string {
  const redirected = statusCode !== undefined && statusCode >= 300 && statusCode < 400;
  return `API error ${String(statusCode ?? 'no status')}: ${redirected ? 'a redirect, and a request that carries an API key follows none' : detail}`;
}

/**
 * Decide what a completed exchange means, from the status FIRST.
 *
 * The status is read before anything is parsed. Parsing first destroyed it whenever the
 * body was not JSON — an HTML 413 from an edge proxy and a 401 both arrived as
 * `Failed to parse API response: …`, which tells the operator neither "shrink the
 * bundle" nor "get a key". A 2xx with no body is a success, not a parse failure: a
 * DELETE answering 204 has nothing to parse.
 *
 * ⚠️ Success is 2xx and ONLY 2xx. Refusing merely `>= 400` let every 1xx and 3xx
 * through as a success, and a redirect is not followed, so a 3xx
 * arrives here verbatim: a TLS-terminating proxy answering `DELETE /v1/skills/{id}`
 * with `302 Found` and an empty body resolved `undefined`, which the CLI's delete
 * reporter reads as "no error type, therefore deleted" — `status: success`, exit 0,
 * skill still there. A missing `statusCode` is refused for the same reason: it
 * coerced to `0` and took the success path.
 */
export function interpretApiResponse<T>(
  statusCode: number | undefined,
  responseText: string,
): ApiResponseOutcome<T> {
  if (statusCode === undefined || statusCode < 200 || statusCode >= 300) {
    return { ok: false, message: statusError(statusCode, errorDetail(responseText)) };
  }
  if (responseText.trim() === '') {
    return { ok: true, value: undefined as T };
  }
  const body = parseJsonOrUndefined(responseText);
  if (body === undefined) {
    return {
      ok: false,
      message: `Failed to parse API response (HTTP ${String(statusCode)}): ${quoteBody(responseText)}`,
    };
  }
  return { ok: true, value: body.parsed as T };
}

/**
 * Whether a failed exchange should be tried again.
 *
 * Only idempotent methods, and only on a rate limit or a gateway status. A 500 is
 * excluded because it may mean the origin acted and then failed to answer. A POST is
 * never retried — `POST /v1/skills` creates a skill, and a blind retry would create a
 * duplicate. ⚠️ "Retryable" is not "the origin did not act": a 502/504 is retried
 * because an idempotent replay is SAFE, not because the origin is known idle — see
 * {@link NOT_ACTED_STATUSES} for which of these leave the outcome unknown.
 */
export function isRetryableFailure(method: string, statusCode: number | undefined, attempt: number): boolean {
  if (attempt + 1 >= MAX_RETRY_ATTEMPTS) return false;
  if (!IDEMPOTENT_METHODS.has(method.toUpperCase())) return false;
  return statusCode !== undefined && RETRYABLE_STATUSES.has(statusCode);
}

/**
 * Whether a failure that never earned a status should be tried again: only one of the connection.
 * A time that ran out was waited in full already, and a limit or a refusal stays one.
 *
 * A transport failure says nothing about whether the origin acted, so the METHOD
 * has to: replaying a DELETE that may or may not have landed reaches the same end
 * state, replaying a POST can create a second skill. This is the OTHER half of
 * the half-delete class {@link isRetryableFailure} addresses — `delete --all`
 * removes every version in a loop, and a dropped connection part-way through
 * aborted it exactly as a 429 did, leaving the skill half-deleted.
 */
function isRetryableTransportFailure(method: string, error: ApiTransportError, attempt: number): boolean {
  if (!(error.cause instanceof NetError && error.cause.code === 'NET_FAILED')) return false;
  if (attempt + 1 >= MAX_RETRY_ATTEMPTS) return false;
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

/** Whether a failed call, or one attempt of it, may have been carried out all the same: what a caller must say of a write. */
export function attemptMayHaveActed(error: unknown): boolean {
  if (!(error instanceof ApiTransportError || error instanceof ApiRequestError)) return false;
  return error.outcome === 'unknown' || error.outcome === 'accepted';
}

/**
 * Whether a later 404 means that this attempt deleted the thing. Narrower than
 * {@link attemptMayHaveActed}: a 503 is the server declining the request (RFC 9110, section 15.6.4), or
 * a proxy saying so for itself. It may have acted, which a caller is told, but that is no
 * ground to call a resource deleted which may never have been there.
 */
const attemptMayHaveDeleted = (error: unknown): boolean => attemptMayHaveActed(error) && !(error instanceof ApiRequestError && error.statusCode === 503);

/** What the attempts of a call so far may have done. Once true, either stays true: a later rate limit takes nothing back. */
interface PriorAttempts {
  /** {@link attemptMayHaveActed} */
  readonly mayHaveActed: boolean;
  /** {@link attemptMayHaveDeleted} */
  readonly mayHaveDeleted: boolean;
}

/**
 * Whether a 404 is this client reading its OWN completed delete.
 *
 * 🚨 The retry policy above is justified by "replaying a DELETE reaches the same
 * end state". That is true of the SERVER and false of the caller's control flow.
 * A delete that lands and loses its response is replayed — that is the whole
 * point of {@link isRetryableTransportFailure} — and the replay is answered 404,
 * because the first attempt already removed the thing. Rethrown, that 404 made
 * `delete --all` report a failure for a version it had definitely destroyed,
 * abandon every version after it, and leave the destroyed one out of the record.
 *
 * 🔑 The distinguishing fact is whether an EARLIER ATTEMPT MAY HAVE ACTED, and
 * nothing but this client holds it. 🚩 It used to be the attempt number, and
 * that was the wrong fact: a 429 is replayed because the origin did NOT act on
 * it, so a 404 answering that replay is a resource that was never there, or
 * that another actor removed — and it resolved as "deleted".
 * `deleteSkillVersion('skill', 'typo')` under rate limiting resolved, and
 * `delete --all` recorded the version as deleted. Only a replay owed to a LOST
 * RESPONSE ({@link attemptMayHaveDeleted} — a transport loss, or a gateway 502/504
 * standing in for one) can be reading its own effect. After nothing but a 429,
 * which did not act, or a 503, which may have but is no evidence of a delete, a
 * 404 is a genuine 404 and stays an error.
 *
 * ⚠️ DELETE only, not every idempotent method. A replayed GET changed nothing,
 * so its 404 is a genuine 404. The rule is about the method's EFFECT having
 * already happened, not about having retried.
 */
function isReplayedDeleteOfAbsentResource(
  method: string,
  statusCode: number | undefined,
  prior: PriorAttempts,
): boolean {
  return method.toUpperCase() === 'DELETE' && prior.mayHaveDeleted && statusCode === 404;
}

/** Delay before the next attempt: the server's `Retry-After` if it sent one, else backoff. */
export function nextRetryDelayMs(attempt: number, askedMs: number | null = null): number {
  const requested = askedMs ?? RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(requested, RETRY_MAX_DELAY_MS);
}

/**
 * Why a failure that LOOKS transient was not retried — so a rate limit the CLI declined
 * to replay is legible rather than looking like a flat refusal.
 */
function notRetriedNote(method: string, statusCode: number | undefined, attempts: number): string {
  if (statusCode === undefined || !RETRYABLE_STATUSES.has(statusCode)) return '';
  if (!IDEMPOTENT_METHODS.has(method.toUpperCase())) {
    const note = `\nNot retried: ${method} is not idempotent, so replaying it could create a duplicate.`;
    // Only where the server turned it down: after a 502, 503 or 504, running it again could create one too.
    return outcomeOfStatus(statusCode) === 'refused' ? `${note} Wait for the limit to clear and re-run the command.` : note;
  }
  return `\nGave up after ${String(attempts)} attempt(s).`;
}

/** What is known about a write that failed, in words; nothing for a read, which changed nothing, or for a plain refusal. */
function outcomeNote(method: string, outcome: ApiOutcome, status: number | null | undefined): string {
  if (method === 'GET') return '';
  switch (outcome) {
    case 'not-sent':
      return '\nNothing was sent: the API did not get this request, so nothing changed.';
    case 'unknown':
      return '\nWhether the API carried it out is not known: it may have been applied.';
    case 'accepted':
      return `\nThe API accepted it (HTTP ${String(status)}), but its answer could not be read: it was applied, and what came of it is not confirmed.`;
    case 'refused':
      return '';
  }
}

/** The error a call ends with: the last attempt's, saying what is known of all of them. */
function finalError(method: string, attempts: number, error: ApiRequestError | ApiTransportError, prior: PriorAttempts): VatError {
  const outcome = prior.mayHaveActed && error.outcome !== 'accepted' ? 'unknown' : error.outcome;
  // The rebuild keeps the original as its cause, for the stack that says where the exchange failed.
  if (error instanceof ApiTransportError) {
    const { contentSent, status } = error;
    return new ApiTransportError(error.message + outcomeNote(method, outcome, status), { contentSent, status, outcome }, { cause: error });
  }
  return new ApiRequestError(
    error.message + notRetriedNote(method, error.statusCode, attempts) + outcomeNote(method, outcome, error.statusCode),
    error.statusCode,
    error.retryAfterHeader,
    outcome,
    { cause: error },
  );
}

export interface OrgApiClientOptions {
  /** Admin API key (sk-ant-admin...) — required for /v1/organizations/*, and ONLY for those. */
  adminApiKey?: string;
  /** Regular API key (sk-ant-api...) — required for /v1/skills, which never sees the admin key. */
  apiKey?: string;
}

export interface PaginationParams {
  limit?: number;
  after_id?: string;
  before_id?: string;
}

export interface ReportPaginationParams {
  starting_at?: string;
  ending_at?: string;
  next_page?: string;
}

/** Wait this long and try again, resolve as already done, or give up with this error. */
export type RetryDecision =
  | { readonly delayMs: number }
  | { readonly rethrow: unknown }
  /** The resource is gone because THIS client's earlier attempt removed it. */
  | { readonly alreadyGone: true };

/**
 * What one failed attempt means for the next one — the WHOLE of the retry
 * policy, in one pure function.
 *
 * Extracted from `send` both to keep that loop under the complexity ceiling and
 * because the policy is the part worth testing directly: three inputs, one
 * decision, no transport. The loop's only job is to honour it.
 *
 * Two failure shapes are handled and they are not symmetric. A status the origin
 * returned is retried per {@link isRetryableFailure}, and a failure with no answer
 * per {@link isRetryableTransportFailure}, whether or not anything was sent. What
 * is not retried ends the call with {@link finalError}, which says what is known.
 *
 * There is a third outcome, and it is a SUCCESS: a 404 answering a DELETE
 * replayed after an attempt that MAY HAVE ACTED is this client reading the
 * effect of its own earlier attempt. See {@link isReplayedDeleteOfAbsentResource}
 * — checked before the retry question, because 404 is not a retryable status
 * and would otherwise fall straight through to the rethrow. The loop carries
 * `prior` across attempts ({@link PriorAttempts}); it
 * is a REQUIRED argument with no default, because the default would be the
 * old attempt-number reading.
 */
export function decideRetry(
  method: string,
  attempt: number,
  error: unknown,
  prior: PriorAttempts,
): RetryDecision {
  if (error instanceof ApiTransportError) {
    if (isRetryableTransportFailure(method, error, attempt)) return { delayMs: nextRetryDelayMs(attempt) };
    return { rethrow: finalError(method, attempt + 1, error, prior) };
  }
  if (!(error instanceof ApiRequestError)) return { rethrow: error };
  if (isReplayedDeleteOfAbsentResource(method, error.statusCode, prior)) {
    return { alreadyGone: true };
  }
  if (isRetryableFailure(method, error.statusCode, attempt)) {
    return { delayMs: nextRetryDelayMs(attempt, retryAfterMs(error.retryAfterHeader, Date.now())) };
  }
  return { rethrow: finalError(method, attempt + 1, error, prior) };
}

/** What a request that got no readable answer comes to: a refusal by its status, when it had one, or a transport failure. */
function failureOf(asked: string, error: NetError): ApiRequestError | ApiTransportError {
  const { contentSent, status } = error;
  if (status !== null && (status < 200 || status >= 300)) {
    return new ApiRequestError(statusError(status, error.message), status, undefined, outcomeOfStatus(status), { cause: error });
  }
  const outcome = contentSent === null ? 'not-sent' : outcomeOfStatus(status ?? undefined);
  return new ApiTransportError(`${asked}: ${error.message}`, { contentSent, status, outcome }, { cause: error });
}

/** The characters an API key is made of: those of a bearer token (RFC 6750, section 2.1). */
const KEY_CHARACTERS = /^[\w.~+/=-]+$/u;

/**
 * `key`, when it can be one. Refused here, as Node refuses a header it cannot send with an error like
 * a lost connection's, which would be tried again.
 *
 * @param variable - Where it comes from; the key itself is never quoted
 */
function usableKey(key: string, variable: string): string {
  if (KEY_CHARACTERS.test(key)) return key;
  throw new VatError(ORG_API_REQUEST_REFUSED_CODE, `${variable} looks malformed: it holds a character no API key has, such as a line break or a quote. Nothing was sent.`);
}

/** An ASCII character or a slash as JSON may escape it, also inside a string of JSON, where each backslash is doubled. */
const JSON_ESCAPE = /\\{1,8}(?:u00([2-7][\dA-Fa-f])|\/)/gu;

/**
 * `text` without `key`, which a server or a proxy can send back, and an answer is quoted in errors and
 * printed. JSON can spell a character of the key as an escape, so it is looked for with those undone.
 * Never by parsing: writing deeply nested JSON anew overflows the stack. Text without the key is
 * returned as it was sent.
 */
function withoutKey(text: string, key: string | undefined): string {
  if (key === undefined) return text;
  const plain = text.replaceAll(JSON_ESCAPE, (escape, hex?: string) => {
    const character = hex === undefined ? '/' : String.fromCodePoint(Number.parseInt(hex, 16));
    return KEY_CHARACTERS.test(character) ? character : escape;
  });
  return plain.includes(key) ? plain.replaceAll(key, '(the API key)') : text;
}

/** What a request's body says; one that was compressed against what was asked for is not read. */
const textOf = (body: Uint8Array | null): string => (body === null ? '(a compressed body, which was not read)' : Buffer.from(body).toString('utf-8'));

/**
 * Start a request, turning a synchronous throw while building it (a missing key,
 * a malformed URL) into a rejection, exactly as the `async` method it replaced did.
 */
async function startRequest<T>(start: () => Promise<T>): Promise<T> {
  return await start();
}

export class OrgApiClient {
  private readonly adminApiKey: string | undefined;
  private readonly apiKey: string | undefined;

  /**
   * Neither key is required to construct a client, because this class fronts two
   * surfaces with two different keys: `/v1/organizations/*` takes the admin key,
   * `/v1/skills` takes a regular workspace key and never sees the admin key at all.
   * A construction-time demand for either one locks out the caller who legitimately
   * holds only the other — which is what made `vat claude org skills install` refuse
   * to run for a workspace member whose regular key already authorized the upload.
   * Each key is therefore required at the point it is actually sent.
   */
  constructor(opts: OrgApiClientOptions) {
    // A header is sent without the spaces around it: with them, the key would not be known again in an answer.
    this.adminApiKey = opts.adminApiKey?.trim();
    this.apiKey = opts.apiKey?.trim();
  }

  buildUrl(path: string): string {
    return `${ANTHROPIC_API_BASE}${path}`;
  }

  buildAdminHeaders(): Record<string, string> {
    if (!this.adminApiKey) {
      throw new VatError(
        ORG_API_KEY_MISSING_CODE,
        'ANTHROPIC_ADMIN_API_KEY is required for org administration commands.\n' +
          'Set it in your environment: export ANTHROPIC_ADMIN_API_KEY=sk-ant-admin-...',
      );
    }
    return {
      'x-api-key': usableKey(this.adminApiKey, 'ANTHROPIC_ADMIN_API_KEY'),
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    };
  }

  buildSkillsHeaders(): Record<string, string> {
    if (!this.apiKey) {
      throw new VatError(
        ORG_API_KEY_MISSING_CODE,
        'ANTHROPIC_API_KEY is required for workspace skills commands.\n' +
          'Set it in your environment: export ANTHROPIC_API_KEY=sk-ant-api03-...',
      );
    }
    return {
      'x-api-key': usableKey(this.apiKey, 'ANTHROPIC_API_KEY'),
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': SKILLS_BETA_HEADER,
      'content-type': 'application/json',
    };
  }

  buildQueryString(params: Record<string, string | number | undefined>): string {
    const entries = Object.entries(params).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '';
    const qs = entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return `?${qs}`;
  }

  /** GET to an org Admin API endpoint. */
  get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    return startRequest(() => {
      const extraQs = this.buildQueryString(params);
      let url = this.buildUrl(path);
      if (extraQs) {
        // Join with '&' if path already has query params, otherwise use '?'
        url += path.includes('?') ? extraQs.replace('?', '&') : extraQs;
      }
      const headers = this.buildAdminHeaders();
      return this.send<T>('GET', url, headers);
    });
  }

  /** GET to a skills API endpoint (regular API key + beta header). */
  getSkills<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
    return startRequest(() => this.send<T>('GET', this.buildUrl(path) + this.buildQueryString(params), this.buildSkillsHeaders()));
  }

  /** DELETE a skill by ID. All versions must be deleted first. */
  deleteSkill<T>(skillId: string): Promise<T> {
    return startRequest(() =>
      this.send<T>('DELETE', this.buildUrl(skillPath(skillId)), this.buildSkillsHeaders()),
    );
  }

  /** DELETE a specific version of a skill. */
  deleteSkillVersion<T>(skillId: string, version: string): Promise<T> {
    return startRequest(() =>
      this.send<T>('DELETE', this.buildUrl(skillVersionsPath(skillId, version)), this.buildSkillsHeaders()),
    );
  }

  /** Upload a skill via multipart/form-data POST to /v1/skills. */
  uploadSkill<T>(multipart: MultipartResult): Promise<T> {
    return startRequest(() => this.postMultipart<T>(this.buildUrl('/v1/skills'), multipart));
  }

  /**
   * Add a new version to an EXISTING skill: multipart POST to
   * `/v1/skills/{id}/versions`.
   *
   * The skill id is taken, never inferred. `display_title` is not unique in a
   * workspace — the API enforces uniqueness only when the field is sent
   * explicitly, and derives a title from SKILL.md frontmatter otherwise, so two
   * skills can and do carry the same title. That makes a title→id lookup a
   * 0-, 1-, or N-match guess, and guessing wrong here appends a version to the
   * wrong skill. The caller supplies the id; `versions list` is how you find it.
   *
   * The server assigns the version identifier and promotes it to
   * `latest_version` — nothing client-side numbers a version.
   */
  uploadSkillVersion<T>(skillId: string, multipart: MultipartResult): Promise<T> {
    return startRequest(() => this.postMultipart<T>(this.buildUrl(skillVersionsPath(skillId)), multipart));
  }

  private postMultipart<T>(url: string, multipart: MultipartResult): Promise<T> {
    const headers: Record<string, string> = {
      ...this.buildSkillsHeaders(),
      'content-type': multipart.contentType, // overrides application/json from buildSkillsHeaders
    };
    return this.send<T>('POST', url, headers, multipart.body);
  }

  /**
   * Send one request, retrying only what `isRetryableFailure` (a status) or
   * `isRetryableTransportFailure` (no readable answer) allows.
   *
   * Retrying matters because these calls run in loops: `delete --all` removes every
   * version before the skill, and an interruption part-way through would leave it
   * half-deleted. Only a method whose repetition reaches the same end state is
   * replayed, so never a POST: when one fails, the error says what is known of it.
   *
   * A DELETE replayed after a LOST RESPONSE and answered 404 RESOLVES: it is this
   * client reading the effect of the attempt whose response was lost (see
   * {@link isReplayedDeleteOfAbsentResource}). A 404 after a replay owed only to a
   * rate limit, or to a connection that was never made, stays an error.
   */
  private send<T>(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    headers: Record<string, string>,
    body?: Buffer,
  ): Promise<T> {
    // Each attempt depends on the one before it, so attempts recurse.
    const attemptFrom = async (attempt: number, prior: PriorAttempts): Promise<T> => {
      try {
        return await this.request<T>(method, url, headers, body);
      } catch (error) {
        const decision = decideRetry(method, attempt, error, prior);
        if ('rethrow' in decision) throw decision.rethrow;
        // The resource is gone because the attempt whose response was lost
        // removed it. Same body a 204 resolves — the API sends none either way,
        // and the caller's report is built from the request, not from an echo.
        if ('alreadyGone' in decision) return undefined as T;
        await sleep(decision.delayMs);
        return attemptFrom(attempt + 1, {
          mayHaveActed: prior.mayHaveActed || attemptMayHaveActed(error),
          mayHaveDeleted: prior.mayHaveDeleted || attemptMayHaveDeleted(error),
        });
      }
    };
    return attemptFrom(0, { mayHaveActed: false, mayHaveDeleted: false });
  }

  /** One attempt, resolving the parsed body or rejecting with the error that says what happened. */
  private async request<T>(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: Buffer): Promise<T> {
    const target = URL.parse(url);
    // A path is spliced onto the host's name, and one that begins with `@` or `.` would send the key to another.
    if (target?.origin !== ANTHROPIC_API_BASE) {
      throw new VatError(ORG_API_REQUEST_REFUSED_CODE, `Not a path of ${ANTHROPIC_API_BASE}. Nothing was sent.`);
    }
    const request: NetRequest =
      method === 'GET' ? { ...API_BOUNDS, method, headers, maxRedirects: 0 } : { ...API_BOUNDS, method, headers, content: body ?? null };
    const answer = await fetch('serviceApi', url, request).catch((error: unknown) => {
      throw error instanceof NetError ? failureOf(`${method} ${target.origin}${target.pathname}`, error) : error;
    });
    const key = headers['x-api-key'];
    const outcome = interpretApiResponse<T>(answer.status, withoutKey(textOf(answer.body), key));
    if (outcome.ok) return outcome.value;
    throw new ApiRequestError(outcome.message, answer.status, withoutKey(answer.headers['retry-after'] ?? '', key) || undefined, outcomeOfStatus(answer.status));
  }
}

/**
 * Create an OrgApiClient from environment variables.
 *
 * This NEVER throws. Neither key is required to construct a client, because the two
 * surfaces take different keys; a missing or empty key surfaces with its own message
 * from `buildAdminHeaders()` / `buildSkillsHeaders()`, at the point it would be sent.
 * Both keys are treated identically — set-but-empty is absent — and the options object
 * is assigned to its declared type rather than built from conditional spreads, which
 * get no excess-property check and would let a renamed field go silently unread.
 */
export function createOrgApiClientFromEnv(): OrgApiClient {
  const adminApiKey = readEnv('ANTHROPIC_ADMIN_API_KEY');
  const apiKey = readEnv('ANTHROPIC_API_KEY');
  const options: OrgApiClientOptions = {};
  if (adminApiKey !== undefined && adminApiKey !== '') options.adminApiKey = adminApiKey;
  if (apiKey !== undefined && apiKey !== '') options.apiKey = apiKey;
  return new OrgApiClient(options);
}
