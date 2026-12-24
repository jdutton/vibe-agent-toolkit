import { inspect } from 'node:util';

import type * as Net from '@vibe-agent-toolkit/utils/net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type ApiOutcome,
  ApiRequestError,
  ApiTransportError,
  OrgApiClient,
  apiIdSegment,
  attemptMayHaveActed,
  buildMultipartFormData,
  createOrgApiClientFromEnv,
  decideRetry,
  interpretApiResponse,
  isRetryableFailure,
  nextRetryDelayMs,
  skillVersionsPath,
} from '../../src/org/org-api-client.js';

const seam = vi.hoisted(() => ({ fetch: vi.fn<typeof Net.fetch>(), slept: [] as number[] }));

vi.mock('@vibe-agent-toolkit/utils/net', async (original) => ({ ...(await original<typeof Net>()), fetch: seam.fetch }));
vi.mock('node:timers/promises', () => {
  const setTimeout = async (ms: number): Promise<void> => {
    seam.slept.push(ms);
  };
  return { default: { setTimeout }, setTimeout };
});

const { NetError } = await import('@vibe-agent-toolkit/utils/net');

const ADMIN_KEY = 'sk-ant-admin-test';
const API_KEY = 'sk-ant-api-test';
const ENV_ADMIN_KEY = 'sk-ant-admin-env-test';
const ENV_API_KEY = 'sk-ant-api-env-test';
const SKILLS_PATH = '/v1/skills';
/** The key as JSON may spell it. */
const ESCAPED_KEY = API_KEY.replaceAll('-', String.raw`\u002d`);
/** The body a rate-limited exchange answers with; scripted by several tests. */
const RATE_LIMITED_BODY = '{"error":{"message":"rate"}}';
/** The message an absent resource's 404 carries in these fixtures. */
const NOT_FOUND_MESSAGE = 'API error 404: not found';
/** What a rethrown 404 reads as, whatever body the fixture gave it. */
const NOT_FOUND_PREFIX = 'API error 404';

// The requests are scripted here; what a real server is sent and answers is in
// `../integration/org-api-client.integration.test.ts`.

/** One scripted outcome: an answer, or the failure the network module would report. */
type Exchange = Net.NetError | { readonly statusCode: number; readonly headers?: Record<string, string>; readonly body?: string | null };

const failed = (code: Net.NetErrorCode, contentSent: number | null, status: number | null = null): Net.NetError =>
  new NetError(code, 'socket hang up', { contentSent, status });
/** The connection dropped once the request was on its way. */
const RESET = failed('NET_FAILED', 0);
/** It was never made. */
const REFUSED = failed('NET_FAILED', null);
/** It dropped after a success was announced. */
const CUT_SHORT = failed('NET_FAILED', 0, 200);

type Call = { readonly url: string; readonly request: Net.NetRequest };

function clientWith(script: readonly Exchange[]): { readonly calls: Call[]; readonly client: OrgApiClient } {
  const calls: Call[] = [];
  const pending = [...script];
  seam.fetch.mockImplementation(async (_purpose, url, request) => {
    calls.push({ url, request });
    const next = pending.shift();
    if (next === undefined) throw new Error('one request more than was scripted');
    if (next instanceof NetError) throw next;
    const { statusCode, headers = {}, body = '' } = next;
    return { status: statusCode, headers, forwarded: false, body: body === null ? null : new Uint8Array(Buffer.from(body)) };
  });
  return { calls, client: new OrgApiClient({ adminApiKey: ADMIN_KEY, apiKey: API_KEY }) };
}

const failureOf = async (work: Promise<unknown>): Promise<ApiRequestError | ApiTransportError> =>
  await work.then(
    () => expect.fail('it resolved'),
    (error: unknown) => error as ApiRequestError,
  );
const NOTHING = buildMultipartFormData({}, []);

beforeEach(() => {
  seam.slept.length = 0;
});

describe('OrgApiClient', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('key requirements are per-surface, not per-client', () => {
    // The two surfaces this client speaks to take DIFFERENT keys: /v1/organizations/*
    // takes the admin key, /v1/skills takes a regular workspace key and never sees the
    // admin key at all. So neither key can be a construction-time requirement — demanding
    // the admin key up front locks a workspace member out of the skills endpoints their
    // own key already authorizes, which is exactly the shape `vat claude org skills
    // install` shipped with. Each requirement is asserted where the key is actually used.
    it('constructs with only a regular API key, for the skills-endpoint caller', () => {
      expect(() => new OrgApiClient({ apiKey: API_KEY })).not.toThrow();
    });
    it('lets a skills-only client build skills headers and send its own key', () => {
      const client = new OrgApiClient({ apiKey: API_KEY });
      expect(client.buildSkillsHeaders()['x-api-key']).toBe(API_KEY);
    });
    it('throws only when an ADMIN endpoint is reached without an admin key', () => {
      const client = new OrgApiClient({ apiKey: API_KEY });
      expect(() => client.buildAdminHeaders()).toThrow('ANTHROPIC_ADMIN_API_KEY');
    });
    it('constructs without error when the admin key is provided', () => {
      expect(() => new OrgApiClient({ adminApiKey: ADMIN_KEY })).not.toThrow();
    });
  });

  describe('buildUrl', () => {
    it('builds correct URL for org endpoint', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      expect(client.buildUrl('/v1/organizations/me')).toBe('https://api.anthropic.com/v1/organizations/me');
    });
    it('builds correct URL for skills endpoint', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY, apiKey: API_KEY });
      expect(client.buildUrl(SKILLS_PATH)).toBe('https://api.anthropic.com/v1/skills');
    });
  });

  describe('buildAdminHeaders', () => {
    it('includes x-api-key and anthropic-version for admin endpoints', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      const headers = client.buildAdminHeaders();
      expect(headers['x-api-key']).toBe(ADMIN_KEY);
      expect(headers['anthropic-version']).toBe('2023-06-01');
      expect(headers['content-type']).toBe('application/json');
    });
  });

  describe('buildSkillsHeaders', () => {
    it('includes beta header for skills endpoints', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY, apiKey: API_KEY });
      const headers = client.buildSkillsHeaders();
      expect(headers['anthropic-beta']).toBe('skills-2025-10-02');
      expect(headers['x-api-key']).toBe(API_KEY);
    });
    it('throws when regular API key missing for skills', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      expect(() => client.buildSkillsHeaders()).toThrow('ANTHROPIC_API_KEY');
    });
  });

  describe('buildQueryString', () => {
    it('builds correct query string from params', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      expect(client.buildQueryString({ limit: 100, after_id: 'abc' })).toBe('?limit=100&after_id=abc');
    });
    it('returns empty string when no params', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      expect(client.buildQueryString({})).toBe('');
    });
    it('excludes undefined values', () => {
      const client = new OrgApiClient({ adminApiKey: ADMIN_KEY });
      expect(client.buildQueryString({ limit: 100, after_id: undefined })).toBe('?limit=100');
    });
  });
});

describe('buildMultipartFormData', () => {
  it('builds multipart body with string fields', () => {
    const result = buildMultipartFormData({ display_title: 'My Skill' }, []);
    const bodyStr = result.body.toString('utf-8');

    expect(result.contentType).toContain('multipart/form-data; boundary=');
    expect(bodyStr).toContain('Content-Disposition: form-data; name="display_title"');
    expect(bodyStr).toContain('My Skill');
    expect(bodyStr).toContain(`--${result.boundary}--`);
  });

  it('builds multipart body with files', () => {
    const content = Buffer.from('# Test SKILL.md');
    const result = buildMultipartFormData(
      { display_title: 'test' },
      [{ fieldName: 'files[]', filename: 'skill/SKILL.md', content }],
    );
    const bodyStr = result.body.toString('utf-8');

    expect(bodyStr).toContain('filename="skill/SKILL.md"');
    expect(bodyStr).toContain('Content-Type: application/octet-stream');
    expect(bodyStr).toContain('# Test SKILL.md');
  });

  it('includes multiple files with correct boundaries', () => {
    const result = buildMultipartFormData(
      { display_title: 'multi' },
      [
        { fieldName: 'files[]', filename: 'a/SKILL.md', content: Buffer.from('skill') },
        { fieldName: 'files[]', filename: 'a/ref.md', content: Buffer.from('ref') },
      ],
    );
    const bodyStr = result.body.toString('utf-8');

    expect(bodyStr).toContain('filename="a/SKILL.md"');
    expect(bodyStr).toContain('filename="a/ref.md"');
    // Final boundary marker
    expect(bodyStr).toContain(`--${result.boundary}--`);
  });

  it('generates unique boundaries', () => {
    const r1 = buildMultipartFormData({}, []);
    const r2 = buildMultipartFormData({}, []);
    expect(r1.boundary).not.toBe(r2.boundary);
  });

  // RFC 7578 §4.2 requires `"`, CR and LF in a `Content-Disposition` parameter be
  // percent-encoded or rejected. These values are attacker-influenced on the
  // `--from-npm` path: the skill name is read from a downloaded package's YAML
  // frontmatter, and a double-quoted YAML scalar decodes `\r\n` into real CRLF.
  describe('header parameters are escaped, because they are attacker-influenced', () => {
    it('percent-encodes quote, CR and LF in a field name', () => {
      const result = buildMultipartFormData({ 'a"\r\nX': 'v' }, []);
      expect(result.body.toString('utf-8')).toContain('name="a%22%0D%0AX"');
    });

    it('percent-encodes a filename, so no second header line can be prepended to file content', () => {
      const result = buildMultipartFormData({}, [
        {
          fieldName: 'files[]',
          filename: 'ok/SKILL.md"\r\nContent-Type: text/html\r\n\r\nPWNED',
          content: Buffer.from('real'),
        },
      ]);
      const bodyStr = result.body.toString('utf-8');

      expect(bodyStr).toContain(
        'filename="ok/SKILL.md%22%0D%0AContent-Type: text/html%0D%0A%0D%0APWNED"',
      );
      // One part, so exactly one Content-Disposition line — the injected one is inert text.
      expect(bodyStr.match(/Content-Disposition:/g)).toHaveLength(1);
      // The file's own content is not preceded by attacker bytes.
      expect(bodyStr).toContain('application/octet-stream\r\n\r\nreal\r\n');
    });

    it('escapes the field name of a file part too', () => {
      const result = buildMultipartFormData({}, [
        { fieldName: 'files[]\r\nX: y', filename: 'a.md', content: Buffer.from('c') },
      ]);
      expect(result.body.toString('utf-8')).toContain('name="files[]%0D%0AX: y"');
    });

    // Deliberate asymmetry, pinned so nobody "fixes" it: a field VALUE is a part BODY.
    // A conformant reader consumes it verbatim to the boundary, so escaping it would
    // corrupt every legitimate value carrying `%`, a quote, or a newline.
    it('leaves a field VALUE byte-exact', () => {
      const value = 'line1\r\nline2 "quoted" 100% done';
      const result = buildMultipartFormData({ display_title: value }, []);
      expect(result.body.toString('utf-8')).toContain(`\r\n\r\n${value}\r\n--`);
    });
  });
});

describe('skillVersionsPath', () => {
  it('addresses the versions collection, which is where a new version is POSTed', () => {
    expect(skillVersionsPath('skill_abc123')).toBe('/v1/skills/skill_abc123/versions');
  });

  it('addresses a single version when one is named', () => {
    expect(skillVersionsPath('skill_abc123', '1775007400733130'))
      .toBe('/v1/skills/skill_abc123/versions/1775007400733130');
  });

  it('percent-encodes both ids rather than splicing them into the path', () => {
    // Both are server-minted and opaque. One carrying a slash would otherwise
    // address a different resource — and for the POST that means appending a
    // version to somebody else's skill.
    expect(skillVersionsPath('skill/../evil')).toBe('/v1/skills/skill%2F..%2Fevil/versions');
    expect(skillVersionsPath('s', '../../x')).toBe('/v1/skills/s/versions/..%2F..%2Fx');
  });
});

describe('createOrgApiClientFromEnv', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads ANTHROPIC_ADMIN_API_KEY from environment', () => {
    vi.stubEnv('ANTHROPIC_ADMIN_API_KEY', ENV_ADMIN_KEY);
    vi.stubEnv('ANTHROPIC_API_KEY', ENV_API_KEY);

    const client = createOrgApiClientFromEnv();
    const headers = client.buildAdminHeaders();
    expect(headers['x-api-key']).toBe(ENV_ADMIN_KEY);
  });

  it('passes API key when present', () => {
    vi.stubEnv('ANTHROPIC_ADMIN_API_KEY', ENV_ADMIN_KEY);
    vi.stubEnv('ANTHROPIC_API_KEY', ENV_API_KEY);

    const client = createOrgApiClientFromEnv();
    const headers = client.buildSkillsHeaders();
    expect(headers['x-api-key']).toBe(ENV_API_KEY);
  });

  it('works without API key (skills headers will throw later)', () => {
    vi.stubEnv('ANTHROPIC_ADMIN_API_KEY', ENV_ADMIN_KEY);
    delete process.env['ANTHROPIC_API_KEY'];

    const client = createOrgApiClientFromEnv();
    expect(() => client.buildSkillsHeaders()).toThrow('ANTHROPIC_API_KEY');
  });

  // Both keys are treated the same way: set-but-empty is absent, and neither absence
  // is a construction error. This pins the symmetry so the two branches cannot drift.
  it('treats an empty value for EITHER key as absent, and still constructs', () => {
    vi.stubEnv('ANTHROPIC_ADMIN_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');

    const client = createOrgApiClientFromEnv();
    expect(() => client.buildAdminHeaders()).toThrow('ANTHROPIC_ADMIN_API_KEY');
    expect(() => client.buildSkillsHeaders()).toThrow('ANTHROPIC_API_KEY');
  });
});

// ── D1: the status code must survive a non-JSON body ───────────────────

describe('interpretApiResponse', () => {
  it('keeps the status code when a 4xx body is not JSON', () => {
    // An edge proxy answers a too-large upload with HTML. Parsing first destroyed the
    // 413, so "shrink the bundle" and "get a key" arrived as the same message.
    const outcome = interpretApiResponse<unknown>(413, '<html><body>Payload Too Large</body></html>');
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.message).toContain('API error 413');
  });

  it('keeps the status code when a gateway answers 502 with no body at all', () => {
    const outcome = interpretApiResponse<unknown>(502, '');
    expect(outcome.ok ? '' : outcome.message).toBe('API error 502: (empty body)');
  });

  it('prefers the API error message when the error body IS JSON', () => {
    const outcome = interpretApiResponse<unknown>(401, '{"error":{"message":"invalid x-api-key"}}');
    expect(outcome.ok ? '' : outcome.message).toBe('API error 401: invalid x-api-key');
  });

  it('accepts a 2xx with an empty body, because a 204 DELETE succeeded', () => {
    expect(interpretApiResponse<unknown>(204, '')).toEqual({ ok: true, value: undefined });
  });

  it('still reports a 2xx body that is not JSON, and names the status', () => {
    const outcome = interpretApiResponse<unknown>(200, 'not json');
    expect(outcome.ok ? '' : outcome.message).toContain('Failed to parse API response (HTTP 200)');
  });

  it('truncates a long body so a full HTML page does not land in the terminal', () => {
    const outcome = interpretApiResponse<unknown>(413, `<html>${'x'.repeat(5000)}</html>`);
    const message = outcome.ok ? '' : outcome.message;
    expect(message.length).toBeLessThan(500);
    expect(message).toContain('truncated');
  });

  it('parses a successful JSON body', () => {
    expect(interpretApiResponse<{ id: string }>(200, '{"id":"skill_1"}'))
      .toEqual({ ok: true, value: { id: 'skill_1' } });
  });

  /**
   * "Not JSON" is the ONE failure the two parse sites absorb into a message. A
   * parser that throws anything else is a bug in this process, and reporting it
   * as a malformed body from the API sends the operator to the wrong side of the
   * wire. `JSON.parse` is the seam because it is the only thing inside either try.
   */
  describe('only a SyntaxError is "the body is not JSON"', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('propagates a non-syntax failure from the 2xx body parse', () => {
      vi.spyOn(JSON, 'parse').mockImplementation(() => {
        throw new RangeError('parser out of memory');
      });
      expect(() => interpretApiResponse<unknown>(200, '{"id":"x"}')).toThrow(RangeError);
    });

    it('propagates a non-syntax failure from the error-body parse', () => {
      vi.spyOn(JSON, 'parse').mockImplementation(() => {
        throw new RangeError('parser out of memory');
      });
      expect(() => interpretApiResponse<unknown>(401, '{"error":{"message":"x"}}')).toThrow(RangeError);
    });
  });

  /**
   * Success is 2xx and ONLY 2xx. Refusing merely `>= 400` let a 1xx or 3xx through
   * as `{ ok: true, value: undefined }`, and a redirect is not followed, so a 3xx arrives here verbatim: a TLS-terminating proxy answering
   * `DELETE /v1/skills/{id}` with `302 Found` and an empty body resolved
   * `undefined`, which the delete reporter reads as "no error type, therefore
   * deleted" — `status: success`, exit 0, skill still there.
   */
  describe('anything outside 2xx is a refusal, not a success', () => {
    it('refuses a 302 with an empty body, which is what a proxy answers a DELETE with', () => {
      const outcome = interpretApiResponse<unknown>(302, '');
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? '' : outcome.message).toBe('API error 302: a redirect, and a request that carries an API key follows none');
    });

    it('refuses a 304, naming the status rather than resolving undefined', () => {
      const outcome = interpretApiResponse<unknown>(304, '');
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? '' : outcome.message).toContain('304');
    });

    it('refuses a 1xx', () => {
      expect(interpretApiResponse<unknown>(100, '').ok).toBe(false);
    });

    it('refuses a response that never carried a status, instead of coercing it to 0', () => {
      const outcome = interpretApiResponse<unknown>(undefined, '');
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? '' : outcome.message).toBe('API error no status: (empty body)');
    });

    it('still accepts the whole 2xx range', () => {
      expect(interpretApiResponse<unknown>(200, '').ok).toBe(true);
      expect(interpretApiResponse<unknown>(299, '').ok).toBe(true);
    });
  });
});

describe('request status handling, end to end through the transport', () => {
  it('rejects a non-JSON 413 with the status, not with a parse failure', async () => {
    const { client } = clientWith([{ statusCode: 413, body: '<html>too big</html>' }]);
    await expect(client.uploadSkill(buildMultipartFormData({}, []))).rejects.toThrow('API error 413');
  });

  it('resolves a DELETE that answers 204 with an empty body', async () => {
    const { client } = clientWith([{ statusCode: 204, body: '' }]);
    await expect(client.deleteSkill('skill_1')).resolves.toBeUndefined();
  });

  it('rejects with an ApiRequestError, so a caller can branch on the status', async () => {
    const { client } = clientWith([{ statusCode: 404, body: 'nope' }]);
    await expect(client.getSkills(SKILLS_PATH)).rejects.toBeInstanceOf(ApiRequestError);
  });

  /**
   * A DELETE answered `302 Found` with an empty body used to RESOLVE `undefined`,
   * which the CLI's delete reporter reads as a successful delete. Exit 0, and the
   * skill still there — the exact shape the reporter was added to eliminate.
   */
  it('rejects a redirect rather than resolving it as a completed DELETE', async () => {
    const { client } = clientWith([{ statusCode: 302, headers: { location: '/elsewhere' }, body: '' }]);
    await expect(client.deleteSkill('skill_1')).rejects.toThrow('API error 302');
  });
});

describe('a request', () => {
  it('to read is a GET that follows no redirect, with the key of its surface', async () => {
    const { calls, client } = clientWith([{ statusCode: 200, body: '{}' }, { statusCode: 200, body: '{}' }]);
    await client.getSkills(SKILLS_PATH, { limit: '5' });
    await client.get('/v1/organizations/users?a=1', { b: 2 });
    expect(calls.map(({ url, request }) => [url, request.method, request.headers?.['x-api-key']])).toEqual([
      ['https://api.anthropic.com/v1/skills?limit=5', 'GET', API_KEY],
      ['https://api.anthropic.com/v1/organizations/users?a=1&b=2', 'GET', ADMIN_KEY],
    ]);
    expect(calls.map(({ request }) => 'maxRedirects' in request && request.maxRedirects)).toEqual([0, 0]);
  });

  it('is bounded: half a minute to connect, two for each wait, and 16 MiB in five minutes for the answer', async () => {
    const { calls, client } = clientWith([{ statusCode: 200, body: '{}' }, { statusCode: 200, body: '{}' }]);
    await client.getSkills(SKILLS_PATH);
    await client.uploadSkill(NOTHING);
    const bounds = { connectTimeoutMs: 30_000, responseTimeoutMs: 120_000, body: { maxBytes: 16_777_216, idleMs: 120_000, totalMs: 300_000 } };
    expect(calls.map(({ request }) => request)).toEqual([expect.objectContaining(bounds), expect.objectContaining(bounds)]);
  });

  it.each(['@elsewhere.invalid/v1', '.elsewhere.invalid/v1', ':8443/v1', ':pw@elsewhere.invalid/'])('whose path is %j is not made, so its key goes nowhere', async (path) => {
    const { calls, client } = clientWith([]);
    const failure = await failureOf(client.get(path));
    expect(failure).toMatchObject({ code: 'ORG_API_REQUEST_REFUSED' });
    expect(failure.message).not.toContain('elsewhere');
    expect(calls).toEqual([]);
  });

  it.each(['', '.', '..'])('for an id %j, which would name something else, is not made', async (id) => {
    const { calls, client } = clientWith([]);
    for (const ask of [() => client.deleteSkill(id), () => client.deleteSkillVersion('skill_1', id), () => client.uploadSkillVersion(id, NOTHING)]) {
      expect(await failureOf(ask())).toMatchObject({ code: 'ORG_API_REQUEST_REFUSED' });
    }
    expect(() => apiIdSegment(id)).toThrow('Not an id');
    expect(calls).toEqual([]);
  });

  it('that gets no answer names its method and path, and neither its query nor a header', async () => {
    const { client } = clientWith([failed('NET_TIMEOUT', 0)]);
    const { message } = await failureOf(client.getSkills('/v1/skills/skill_abc', { page: 'cursor' }));
    expect(message).toBe('GET https://api.anthropic.com/v1/skills/skill_abc: socket hang up');
  });
});

/** An echo of the request, by a server or by something in front of it, must not put the key where it is shown. */
describe('the key', () => {
  it.each([
    ['an error message', { statusCode: 400, body: `{"error":{"message":"bad key ${API_KEY}"}}` }],
    ['an error page', { statusCode: 502, body: `<pre>x-api-key: ${API_KEY}</pre>` }],
    ['a page that is not JSON', { statusCode: 200, body: `x-api-key: ${API_KEY}` }],
    ['a header', { statusCode: 429, headers: { 'retry-after': API_KEY } }],
    ['one answer twice', { statusCode: 400, body: `${API_KEY} and ${API_KEY}` }],
    ['an escaped error message', { statusCode: 400, body: `{"error":{"message":"bad key ${ESCAPED_KEY}"}}` }],
    ['an escaped part of an error', { statusCode: 400, body: `{"detail":"${ESCAPED_KEY}"}` }],
  ])('sent back in %s is not in the error', async (_where, exchange) => {
    const { client } = clientWith([exchange]);
    const said = inspect(await failureOf(client.uploadSkill(NOTHING)), { depth: Infinity, showHidden: true });
    expect(said).not.toContain(API_KEY);
    expect(said).not.toContain('u002d');
  });

  it.each([`\t${API_KEY}`, `${API_KEY} `, `${API_KEY}\n`])('set as %j is sent, and hidden, without what surrounds it', async (apiKey) => {
    const { calls } = clientWith([{ statusCode: 400, body: `bad key ${API_KEY}` }, { statusCode: 400, body: `bad key ${ADMIN_KEY}` }]);
    const client = new OrgApiClient({ apiKey, adminApiKey: apiKey.replace(API_KEY, ADMIN_KEY) });
    expect((await failureOf(client.uploadSkill(NOTHING))).message).toBe('API error 400: bad key (the API key)');
    expect((await failureOf(client.get('/v1/organizations/me'))).message).toBe('API error 400: bad key (the API key)');
    expect(calls.map(({ request }) => request.headers?.['x-api-key'])).toEqual([API_KEY, ADMIN_KEY]);
  });

  it('of nothing but spaces is a key that is not set', async () => {
    const client = new OrgApiClient({ apiKey: ' ', adminApiKey: '\t' });
    expect(await failureOf(client.deleteSkill('skill_1'))).toMatchObject({ code: 'ORG_API_KEY_MISSING' });
    expect(await failureOf(client.get('/v1/organizations/me'))).toMatchObject({ code: 'ORG_API_KEY_MISSING' });
  });

  it.each(['MARK\nkey', 'MARK key', 'MARK\u2019key', 'MARK"key'])('that is malformed (%j) is never sent, and the refusal names its variable and not it', async (key) => {
    const { calls } = clientWith([]);
    const client = new OrgApiClient({ apiKey: key, adminApiKey: key });
    const failures = [await failureOf(client.deleteSkill('skill_1')), await failureOf(client.get('/v1/organizations/me'))];
    expect(failures.map(({ message }) => message)).toEqual(
      ['ANTHROPIC_API_KEY', 'ANTHROPIC_ADMIN_API_KEY'].map((name) => `${name} looks malformed: it holds a character no API key has, such as a line break or a quote. Nothing was sent.`),
    );
    for (const failure of failures) expect(failure).toMatchObject({ code: 'ORG_API_REQUEST_REFUSED' });
    expect([calls, seam.slept]).toEqual([[], []]);
  });

  it.each([
    ['a number JSON would round', '{"detail":12345678901234567890}', 'API error 400: {"detail":12345678901234567890}'],
    ['a number JSON would round, beside an escape', String.raw`{"detail":12345678901234567890,"n":"\n"}`, String.raw`{"detail":12345678901234567890,"n":"\n"}`],
    ['nesting too deep to write anew', '['.repeat(200_000) + ']'.repeat(200_000), '(truncated, 400000 characters)'],
    // Only an older Node (22, 24) overflows its stack writing this one anew.
    ['the same nesting around an escape', String.raw`${'['.repeat(200_000)}"\n"${']'.repeat(200_000)}`, '(truncated, 400004 characters)'],
    ['an escape of a character no key has', String.raw`{"detail":"\u0022\/"}`, String.raw`{"detail":"\u0022\/"}`],
  ])('is looked for in an answer without it, which is quoted as it was sent: %s', async (_what, body, said) => {
    const { client } = clientWith([{ statusCode: 400, body }]);
    expect((await failureOf(client.uploadSkill(NOTHING))).message).toContain(said);
  });

  it.each([
    API_KEY,
    ESCAPED_KEY,
    API_KEY.replace('k', String.raw`\u006B`),
  ])('sent back in a success as %s is not in the result, which is otherwise whole', async (echo) => {
    const { client } = clientWith([{ statusCode: 200, body: String.raw`{"id":"\u0022\\n","echo":"${echo}"}` }]);
    expect(await client.getSkills(SKILLS_PATH)).toEqual({ id: String.raw`"\n`, echo: '(the API key)' });
  });

  it('with a slash in it is hidden as JSON may write that', async () => {
    seam.fetch.mockReset();
    clientWith([{ statusCode: 400, body: String.raw`{"detail":"a\/b\u002Bc"}` }]);
    const client = new OrgApiClient({ apiKey: 'a/b+c' });
    expect((await failureOf(client.uploadSkill(NOTHING))).message).toBe('API error 400: {"detail":"(the API key)"}');
  });

  it('is hidden in JSON held in a string of JSON', async () => {
    const { client } = clientWith([{ statusCode: 400, body: JSON.stringify({ detail: `{"key":"${ESCAPED_KEY}"}` }) }]);
    const { message } = await failureOf(client.uploadSkill(NOTHING));
    expect(message).toContain('(the API key)');
    expect(message).not.toContain('u002d');
  });
});

// ── D3: retry policy ───────────────────────────────────────────────────

describe('isRetryableFailure', () => {
  it('retries a rate-limited DELETE, which is idempotent', () => {
    expect(isRetryableFailure('DELETE', 429, 0)).toBe(true);
  });
  it('retries an unavailable GET', () => {
    expect(isRetryableFailure('GET', 503, 0)).toBe(true);
  });
  it('never retries a POST, which creates a resource', () => {
    expect(isRetryableFailure('POST', 429, 0)).toBe(false);
  });
  it('does not retry a status that will not clear on its own', () => {
    expect(isRetryableFailure('GET', 401, 0)).toBe(false);
    expect(isRetryableFailure('GET', 404, 0)).toBe(false);
  });
  it('does not retry a 500, which may mean the origin already acted', () => {
    expect(isRetryableFailure('DELETE', 500, 0)).toBe(false);
  });
  it('stops once the attempt budget is spent', () => {
    expect(isRetryableFailure('GET', 429, 99)).toBe(false);
  });
});

describe('nextRetryDelayMs', () => {
  it('honours Retry-After when the server sent one', () => {
    expect(nextRetryDelayMs(0, 7000)).toBe(7000);
  });
  it('backs off exponentially when it did not', () => {
    expect(nextRetryDelayMs(1)).toBeGreaterThan(nextRetryDelayMs(0));
  });
  it('caps a hostile Retry-After so the CLI cannot be parked for an hour', () => {
    expect(nextRetryDelayMs(0, 3_600_000)).toBeLessThanOrEqual(60_000);
  });
});

describe('retry, end to end through the transport', () => {
  it.each([
    ['7', 7000],
    ['0', 250],
    ['-5', 500],
    ['3600', 60_000],
    ['soon', 500],
  ])('waits what a Retry-After of %s asks for, within bounds', async (retryAfter, ms) => {
    const { client } = clientWith([{ statusCode: 429, headers: { 'retry-after': retryAfter } }, { statusCode: 204 }]);
    await client.deleteSkill('skill_1');
    expect(seam.slept).toEqual([ms]);
  });

  it('retries a rate-limited DELETE so `delete --all` does not stop half-deleted', async () => {
    const { calls, client } = clientWith([
      { statusCode: 429, headers: { 'retry-after': '0' }, body: RATE_LIMITED_BODY },
      { statusCode: 204, body: '' },
    ]);
    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('does NOT retry a rate-limited POST, and says why', async () => {
    const { calls, client } = clientWith([
      { statusCode: 429, headers: { 'retry-after': '0' }, body: RATE_LIMITED_BODY },
      { statusCode: 200, body: '{"id":"should_not_be_reached"}' },
    ]);
    await expect(client.uploadSkill(buildMultipartFormData({}, []))).rejects.toThrow(/not retried/i);
    expect(calls).toHaveLength(1);
  });

  it('gives up after the attempt budget, keeping the original status in the message', async () => {
    const rateLimited: Exchange = { statusCode: 429, headers: { 'retry-after': '0' }, body: '{}' };
    const { calls, client } = clientWith([rateLimited, rateLimited, rateLimited, rateLimited]);
    await expect(client.getSkills(SKILLS_PATH)).rejects.toThrow('API error 429');
    // EXACTLY three. `toBeGreaterThan(1) && toBeLessThan(4)` was satisfied by 2
    // as well, so a budget silently cut from 3 to 2 survived the assertion.
    expect(calls).toHaveLength(3);
  });
});

// ── A failure that never earned a status ───────────────────────────────

/**
 * What a failure says about a write is what the caller tells the operator, so each says as much as is
 * known of all its attempts and no more.
 */
describe('a write that fails says what is known', () => {
  const POST = (client: OrgApiClient): Promise<unknown> => client.uploadSkill(NOTHING);
  const DELETE = (client: OrgApiClient): Promise<unknown> => client.deleteSkill('skill_1');
  const GATEWAY: Exchange = { statusCode: 504, body: '' };
  const DECLINED: Exchange = { statusCode: 503, body: '{}' };
  const LIMITED: Exchange = { statusCode: 429, body: '{}' };

  const NOT_SENT = 'Nothing was sent: the API did not get this request, so nothing changed.';
  const UNKNOWN = 'Whether the API carried it out is not known: it may have been applied.';
  const SAID: Readonly<Record<ApiOutcome, string | null>> = {
    'not-sent': NOT_SENT,
    unknown: UNKNOWN,
    accepted: 'but its answer could not be read: it was applied, and what came of it is not confirmed.',
    refused: null,
  };

  it.each<[string, (client: OrgApiClient) => Promise<unknown>, readonly Exchange[], ApiOutcome]>([
    ['a POST never connected', POST, [REFUSED], 'not-sent'],
    ['a POST reset', POST, [failed('NET_FAILED', 10)], 'unknown'],
    ['a POST that ran out of time', POST, [failed('NET_TIMEOUT', 10)], 'unknown'],
    ['a POST answered 201, then cut', POST, [failed('NET_FAILED', 10, 201)], 'accepted'],
    ['a POST answered 200 with too much', POST, [failed('NET_TOO_LARGE', 10, 200)], 'accepted'],
    ['a POST answered 200 with no JSON', POST, [{ statusCode: 200, body: 'ok' }], 'accepted'],
    ['a POST answered 200, compressed', POST, [failed('NET_ENCODED', 10, 200)], 'accepted'],
    ['a POST answered 101', POST, [failed('NET_FAILED', 10, 101)], 'unknown'],
    ['a POST answered 500', POST, [{ statusCode: 500, body: '{}' }], 'unknown'],
    ['a POST answered 500, then cut', POST, [failed('NET_FAILED', 10, 500)], 'unknown'],
    ['a POST answered 502', POST, [{ statusCode: 502, body: null }], 'unknown'],
    ['a POST answered 303', POST, [{ statusCode: 303 }], 'unknown'],
    ['a POST answered 307', POST, [{ statusCode: 307 }], 'refused'],
    ['a POST answered 400', POST, [{ statusCode: 400, body: '{}' }], 'refused'],
    ['a POST answered 413, then cut', POST, [failed('NET_FAILED', 10, 413)], 'refused'],
    ['a POST answered 503, which a proxy can say after the API acted', POST, [DECLINED], 'unknown'],
    ['a POST answered 429', POST, [LIMITED], 'refused'],
    ['a DELETE never connected', DELETE, [REFUSED, REFUSED, REFUSED], 'not-sent'],
    ['a DELETE reset, then never connected', DELETE, [RESET, REFUSED, REFUSED], 'unknown'],
    ['a DELETE answered 504, then turned away', DELETE, [GATEWAY, DECLINED, DECLINED], 'unknown'],
    ['a DELETE never connected, then rate limited', DELETE, [REFUSED, LIMITED, LIMITED], 'refused'],
    ['a DELETE answered 503, then not found', DELETE, [DECLINED, { statusCode: 404, body: '{}' }], 'unknown'],
    ['a DELETE cut short after 200 each time', DELETE, [CUT_SHORT, CUT_SHORT, CUT_SHORT], 'accepted'],
  ])('%s', async (_what, write, script, outcome) => {
    const { calls, client } = clientWith(script);
    const failure = await failureOf(write(client));
    expect(failure.outcome).toBe(outcome);
    for (const [of, text] of Object.entries(SAID)) if (text !== null) expect(failure.message.includes(text), of).toBe(of === outcome);
    expect(calls).toHaveLength(script.length);
  });

  it('and a read, which changes nothing, says none of it', async () => {
    const { client } = clientWith([RESET, RESET, RESET]);
    expect((await failureOf(client.getSkills(SKILLS_PATH))).message).toBe('GET https://api.anthropic.com/v1/skills: socket hang up');
  });

  it.each([413, 500])('and keeps the status %i of an answer cut short, for a caller to branch on', async (status) => {
    const { client } = clientWith([failed('NET_FAILED', 10, status)]);
    const failure = await failureOf(POST(client));
    expect(failure).toBeInstanceOf(ApiRequestError);
    expect(failure).toMatchObject({ statusCode: status, message: expect.stringContaining(`API error ${status}: socket hang up`) });
  });

  it('with the facts it rests on', async () => {
    const { client } = clientWith([failed('NET_TIMEOUT', 10)]);
    expect(await failureOf(POST(client))).toMatchObject({ contentSent: 10, status: null });
  });

  it.each([['timed out', GATEWAY], ['declined', DECLINED]])('does not tell anyone to run a POST again when a gateway %s, as it may have passed it on', async (_how, answered) => {
    const { client } = clientWith([answered]);
    const { message } = await failureOf(POST(client));
    expect(message).toContain('Not retried');
    expect(message).not.toMatch(/re-?run/iu);
  });
});

describe('a call that fails before the network', () => {
  it('is passed on as it is', async () => {
    const { client } = clientWith([]);
    seam.fetch.mockRejectedValue(new RangeError('a fault of ours'));
    await expect(client.deleteSkill('skill_1')).rejects.toThrow(RangeError);
  });
});

describe('a dropped connection', () => {
  it('replays a DELETE, so `delete --all` does not stop half-deleted', async () => {
    const { calls, client } = clientWith([RESET, { statusCode: 204, body: '' }]);
    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(seam.slept).toEqual([500]);
  });

  it.each([['on its way', RESET], ['never sent', REFUSED], ['answered', CUT_SHORT]])('never replays a POST that was %s', async (_when, dropped) => {
    const { calls, client } = clientWith([dropped, { statusCode: 200, body: '{"id":"unreachable"}' }]);
    await expect(client.uploadSkill(NOTHING)).rejects.toBeInstanceOf(ApiTransportError);
    expect(calls).toHaveLength(1);
  });
});

// ── A replayed DELETE reading its own success as a failure ─────────────

/**
 * 🚨 "Replaying a DELETE reaches the same end state" is true of the SERVER and
 * false of this client's control flow.
 *
 * The delete lands. Its response is lost on the way back. The replay the client
 * owes that lost response finds the resource already gone and is answered 404 —
 * by the delete it performed itself. A 404 is not retryable, so it was rethrown:
 * `delete --all` exited 1, never attempted the remaining versions, and OMITTED
 * from `deletedVersions` the one version it had definitely destroyed. The
 * operator saw a failure, an incomplete record, and a half-deleted skill.
 *
 * The distinguishing fact is whether an EARLIER ATTEMPT may have been carried out,
 * and only this client holds it.
 */
describe('a DELETE replayed after a lost response', () => {
  const GONE = { statusCode: 404, body: '{"error":{"message":"skill version not found"}}' };
  const GATEWAY_TIMEOUT: Exchange = { statusCode: 504, body: '<html>gateway timeout</html>' };

  it('reads the 404 as the delete it already performed, not as a failure', async () => {
    // The first attempt reaches the origin and the connection drops before the
    // answer gets back — the shape that makes the replay necessary at all.
    const { calls, client } = clientWith([RESET, GONE]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    // It really did replay: the 404 came from the SECOND exchange.
    expect(calls).toHaveLength(2);
  });

  it('refuses a 404 after a connection that was never made, because nothing was sent on it', async () => {
    const { calls, client } = clientWith([REFUSED, GONE]);

    expect(await failureOf(client.deleteSkillVersion('skill_1', 'v1'))).toMatchObject({ statusCode: 404, outcome: 'refused' });
    expect(calls).toHaveLength(2);
  });

  /**
   * The other side of the same coin, and the reason attempt 0 cannot be folded
   * in: a 404 on the first attempt is a version that was never there, and
   * swallowing that would report a delete that never happened.
   */
  it('still refuses a 404 on the FIRST attempt, which nothing here deleted', async () => {
    const { calls, client } = clientWith([GONE]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).rejects.toThrow(NOT_FOUND_PREFIX);
    expect(calls).toHaveLength(1);
  });

  /**
   * 🚩 A 404 that answers a rate-limit retry is NOT the same fact, and this test
   * used to pin that it was. `isRetryableFailure` replays a 429 precisely
   * because it is a status that means the origin did NOT act — so after one,
   * nothing this client did removed the resource, and the 404 on the replay is
   * a version that was never there, or that another actor removed. Resolving it
   * reported a delete that never happened: `deleteSkillVersion('skill', 'typo')`
   * under rate limiting resolved, and `delete --all` recorded the version as
   * deleted. The discriminating fact is whether the PRIOR attempt may have
   * reached the origin, not the attempt number.
   */
  it('still refuses a 404 after a 429 replay, because the 429 attempt did not act', async () => {
    const { calls, client } = clientWith([
      { statusCode: 429, headers: { 'retry-after': '0' }, body: RATE_LIMITED_BODY },
      GONE,
    ]);

    await expect(client.deleteSkill('skill_1')).rejects.toThrow(NOT_FOUND_PREFIX);
    // It did replay — the 404 came from the second exchange — and still refused.
    expect(calls).toHaveLength(2);
  });

  /**
   * 🚨 A gateway timeout is a LOST RESPONSE with a status attached. RFC 9110
   * §15.6.5: a 504 means the gateway "did not receive a timely response from an
   * upstream server" — the origin may well have performed the delete and
   * answered too late. A 502 (§15.6.3) is the gateway receiving an INVALID
   * response from upstream, which the origin may also have sent after acting.
   * `attemptMayHaveActed` read every status as "did not act", so
   * `DELETE → 504 → 404` was rethrown as a genuine 404 and `delete --all`
   * reported a failure for a version it had destroyed — the exact case the
   * `alreadyGone` rule exists for, reopened for the two gateway statuses.
   */
  it('reads a 404 as its own delete when a 504 preceded it', async () => {
    const { calls, client } = clientWith([GATEWAY_TIMEOUT, GONE]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('reads a 404 as its own delete when a 502 preceded it', async () => {
    const { calls, client } = clientWith([
      { statusCode: 502, body: '<html>bad gateway</html>' },
      GONE,
    ]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  /**
   * The control on the other side: a 503 (section 15.6.4) is the server declining, or a proxy
   * answering for itself after passing the request on. The attempt may have acted, but that is no
   * evidence of a delete, so the 404 answering its replay is a genuine one.
   */
  it('still refuses a 404 after a 503 replay, because a 503 is no evidence of a delete', async () => {
    const { calls, client } = clientWith([
      { statusCode: 503, body: '{}' },
      GONE,
    ]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).rejects.toThrow(NOT_FOUND_PREFIX);
    expect(calls).toHaveLength(2);
  });

  /**
   * A gateway status on the LAST permitted attempt is still the end of the
   * budget: nothing here turns "may have acted" into "did act", so the failure
   * is rethrown with the same "Gave up" note any exhausted retry carries, and
   * the API key never appears in it.
   */
  it('still gives up when the budget ends on a 504, without leaking the key', async () => {
    const { calls, client } = clientWith([GATEWAY_TIMEOUT, GATEWAY_TIMEOUT, GATEWAY_TIMEOUT, GONE]);

    const failure = await client.deleteSkillVersion('skill_1', 'v1').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiRequestError);
    expect(String((failure as Error).message)).toContain('API error 504');
    expect(String((failure as Error).message)).toContain('Gave up after 3 attempt(s)');
    expect(String((failure as Error).message)).not.toContain(API_KEY);
    expect(calls).toHaveLength(3);
  });

  /**
   * The lost-response replay keeps its reading through a rate limit that
   * FOLLOWS it: once an attempt may have acted, that fact does not expire.
   */
  it('reads a 404 as its own delete when a transport loss preceded a 429', async () => {
    const { calls, client } = clientWith([
      RESET,
      { statusCode: 429, headers: { 'retry-after': '0' }, body: RATE_LIMITED_BODY },
      GONE,
    ]);

    await expect(client.deleteSkillVersion('skill_1', 'v1')).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  /**
   * A GET is not a delete. Replaying one changes nothing, so a 404 on its replay
   * is a genuine 404 and must stay one — the rule is about the METHOD's effect,
   * not about having retried.
   */
  it('does not swallow a 404 on a replayed GET, which deleted nothing', async () => {
    const { client } = clientWith([
      { statusCode: 503, body: '{}' },
      { statusCode: 404, body: '{}' },
    ]);

    await expect(client.getSkills(SKILLS_PATH)).rejects.toThrow(NOT_FOUND_PREFIX);
  });

  // …and that holds when the replay was owed to a 504, which for a DELETE
  // would resolve. The method decides, not the status that caused the replay.
  it('does not swallow a 404 on a GET replayed after a 504 either', async () => {
    const { calls, client } = clientWith([GATEWAY_TIMEOUT, { statusCode: 404, body: '{}' }]);

    await expect(client.getSkills(SKILLS_PATH)).rejects.toThrow(NOT_FOUND_PREFIX);
    expect(calls).toHaveLength(2);
  });
});

describe('decideRetry', () => {
  const lost = (code: Net.NetErrorCode, contentSent: number | null, outcome: ApiOutcome): ApiTransportError =>
    new ApiTransportError('cut', { contentSent, status: null, outcome }, { cause: failed(code, contentSent) });
  const reset = (): ApiTransportError => lost('NET_FAILED', 1024, 'unknown');
  const deadline = (): ApiTransportError => lost('NET_TIMEOUT', 1024, 'unknown');
  const neverSent = (): ApiTransportError => lost('NET_FAILED', null, 'not-sent');
  const NONE = { mayHaveActed: false, mayHaveDeleted: false };
  const ACTED = { mayHaveActed: true, mayHaveDeleted: true };

  it('replays a dropped connection on an idempotent method', () => {
    expect(decideRetry('DELETE', 0, reset(), NONE)).toEqual({ delayMs: expect.any(Number) });
  });

  it('never replays a dropped connection on a POST', () => {
    expect(decideRetry('POST', 0, reset(), NONE)).toEqual({ rethrow: expect.any(ApiTransportError) });
  });

  /**
   * A deadline has already waited its full budget. Replaying one spends it again:
   * three attempts on the 120 s inactivity budget is six minutes of silence
   * before the operator hears anything, which is the opposite of what the
   * timeout was added for.
   */
  it('never replays a deadline, even on an idempotent method', () => {
    expect(decideRetry('DELETE', 0, deadline(), NONE)).toEqual({ rethrow: expect.any(ApiTransportError) });
  });

  it('passes through an error that never reached the transport', () => {
    const noKey = new Error('ANTHROPIC_API_KEY is required');
    expect(decideRetry('GET', 0, noKey, NONE)).toEqual({ rethrow: noKey });
  });

  it('stops replaying once the attempt budget is spent', () => {
    expect(decideRetry('DELETE', 99, reset(), ACTED)).toEqual({ rethrow: expect.any(ApiTransportError) });
  });

  /**
   * The policy in one place: a 404 answering a DELETE replayed after an attempt
   * that MAY HAVE ACTED is the end state the caller asked for, so it resolves
   * rather than rethrowing. A prior attempt that certainly did not act — a 429,
   * the statuses the retry policy exists for — leaves the 404 a genuine one,
   * and a replayed GET deleted nothing whatever preceded it.
   */
  it('resolves a 404 that answers a DELETE replayed after a possible act', () => {
    const gone = new ApiRequestError(NOT_FOUND_MESSAGE, 404, undefined, 'refused');
    expect(decideRetry('DELETE', 1, gone, ACTED)).toEqual({ alreadyGone: true });
  });

  it('rethrows a 404 on a DELETE replayed after an attempt that did not act', () => {
    const gone = new ApiRequestError(NOT_FOUND_MESSAGE, 404, undefined, 'refused');
    expect(decideRetry('DELETE', 1, gone, NONE)).toEqual({ rethrow: expect.any(ApiRequestError) });
  });

  it('rethrows a 404 on the FIRST delete attempt', () => {
    const gone = new ApiRequestError(NOT_FOUND_MESSAGE, 404, undefined, 'refused');
    expect(decideRetry('DELETE', 0, gone, NONE)).toEqual({ rethrow: expect.any(ApiRequestError) });
  });

  it('rethrows a 404 on a replayed GET, which changed nothing', () => {
    const gone = new ApiRequestError(NOT_FOUND_MESSAGE, 404, undefined, 'refused');
    expect(decideRetry('GET', 1, gone, ACTED)).toEqual({ rethrow: expect.any(ApiRequestError) });
  });

  /** The fact the loop carries. */
  it('says which failures may have been carried out', () => {
    const answered = (outcome: ApiOutcome): ApiRequestError => new ApiRequestError('API error', 500, undefined, outcome);
    expect([reset(), deadline(), answered('unknown'), answered('accepted')].map((error) => attemptMayHaveActed(error))).toEqual([true, true, true, true]);
    expect([neverSent(), answered('refused'), new Error('no key')].map((error) => attemptMayHaveActed(error))).toEqual([false, false, false]);
  });

  /**
   * A retryable-looking status that is NOT retried gets rebuilt so the "not
   * retried" note can be appended. The rebuild used to drop the original object
   * and its stack — asymmetric with `ApiTransportError`, which has always plumbed
   * a cause. Diagnosability only, but the asymmetry is the kind that gets copied.
   */
  it('keeps the original error as the cause when it rebuilds one to add a note', () => {
    const original = new ApiRequestError('API error 429: rate', 429, '1', 'refused');
    const decision = decideRetry('POST', 0, original, NONE) as { rethrow: ApiRequestError };

    expect(decision.rethrow).not.toBe(original);
    expect(decision.rethrow.message).toContain('Not retried');
    expect(decision.rethrow.cause).toBe(original);
    expect(decision.rethrow.statusCode).toBe(429);
    expect(decision.rethrow.retryAfterHeader).toBe('1');
  });
});

/** A terminal acts on what a server sends it as readily as on what this command says. */
describe('what a server says', () => {
  const ESC = String.fromCodePoint(27);
  const CSI = String.fromCodePoint(155);

  it.each([
    ['as its error', JSON.stringify({ error: { message: `no${ESC}[2J\r\nway${CSI}1m` } })],
    ['as a page', `no${ESC}[2J\r\nway${CSI}1m`],
  ])('%s reaches the message with nothing a terminal would act on', async (_how, body) => {
    const { client } = clientWith([{ statusCode: 400, body }]);
    expect((await failureOf(client.getSkills(SKILLS_PATH))).message).toBe(String.raw`API error 400: no\u001b[2J way\u009b1m`);
  });
});

describe('an upload', () => {
  it('goes to the collection of the skill it was given, its id encoded', async () => {
    const { calls, client } = clientWith([{ statusCode: 200, body: '{}' }, { statusCode: 200, body: '{}' }]);
    await client.uploadSkill(NOTHING);
    await client.uploadSkillVersion('skill/../evil', NOTHING);
    expect(calls.map(({ url, request }) => [request.method, url])).toEqual([
      ['POST', 'https://api.anthropic.com/v1/skills'],
      ['POST', 'https://api.anthropic.com/v1/skills/skill%2F..%2Fevil/versions'],
    ]);
  });

  it('is the bytes it was given, under their own content type', async () => {
    const multipart = buildMultipartFormData({ display_title: 'x' }, []);
    const { calls, client } = clientWith([{ statusCode: 200, body: '{}' }]);
    await client.uploadSkillVersion('skill_abc123', multipart);
    const request = calls[0]?.request;
    expect(request !== undefined && 'content' in request && request.content).toBe(multipart.body);
    expect(request?.headers).toEqual({
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'skills-2025-10-02',
      'content-type': multipart.contentType,
    });
  });
});
