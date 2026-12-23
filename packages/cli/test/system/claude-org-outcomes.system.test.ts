/**
 * What `vat claude org skills` publishes, and the code it ends on, when an answer from the API is lost:
 * the built command against a server that stands for the API, reached through a proxy. The proxy opens
 * no tunnel but to that server, so nothing leaves the machine.
 */

import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { type HostRequest, impersonateHost, type ImpersonatedHost } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir, createTestTempDir, executeCliAndParseYaml, getBinPath, writeFileTree } from './test-common.js';

useScratchTmpdir('vat-scratch-cli-org-outcomes-');

const binPath = getBinPath(import.meta.url);
/** Made up, and unlike anything else here. */
const API_KEY = 'MARKmade-up-api-key';

type Answer = Parameters<typeof impersonateHost>[1];
const json = (body: unknown, status = 200): Answer => (_request, response) => response.writeHead(status).end(JSON.stringify(body));
const lost: Answer = (_request, response) => response.destroy();
const broken = json({ error: { message: 'boom' } }, 500);

let dir: string;
let host: ImpersonatedHost;
/** How each request is answered, by its method and path. */
let answers: Readonly<Record<string, Answer>>;
const askedFor = ({ method, url }: HostRequest): string => `${String(method)} ${String(url?.split('?')[0])}`;

beforeEach(async () => {
  dir = createTestTempDir('vat-org-outcomes-');
  host = await impersonateHost('api.anthropic.com', (request, response) => {
    (answers[askedFor(request)] ?? json({ error: { message: `unexpected ${askedFor(request)}` } }, 400))(request, response);
  });
  writeFileSync(safePath.join(dir, 'ca.pem'), host.cert);
  writeFileTree(dir, { 'sample/SKILL.md': '---\nname: sample\ndescription: A sample skill.\n---\n\n# Sample\n' });
});
afterEach(async () => {
  await host.close();
  cleanupTestTempDir(dir);
});

/** Run it, and expect exit 2 and the key in nothing it says. */
async function runOrg(args: readonly string[], proxy = host.proxy): Promise<{ readonly document: Record<string, unknown>; readonly requests: string[]; readonly log: string }> {
  const { result, parsed } = await executeCliAndParseYaml(binPath, ['claude', 'org', 'skills', ...args, '--debug'], {
    cwd: dir,
    env: { ANTHROPIC_API_KEY: API_KEY, ANTHROPIC_ADMIN_API_KEY: '', HTTPS_PROXY: proxy, HTTP_PROXY: '', ALL_PROXY: '', NO_PROXY: '', NODE_EXTRA_CA_CERTS: safePath.join(dir, 'ca.pem') },
  });
  expect(result.status, result.stderr).toBe(2);
  expect(result.stdout + result.stderr).not.toContain(API_KEY);
  return { document: parsed, requests: host.received.map((request) => askedFor(request)), log: result.stderr };
}
const refusal = (message: string): object => ({ error: { code: 'EXTERNAL_API_FAILED', message: expect.stringContaining(message) } });

describe('an upload', () => {
  const POST = 'POST /v1/skills';

  it('whose answer is lost is sent once, and is reported as one that may have been applied', async () => {
    answers = { [POST]: lost };
    const { document, requests } = await runOrg(['install', 'sample']);
    expect(requests).toEqual([POST]);
    expect(host.received[0]?.headers['x-api-key']).toBe(API_KEY);
    expect(document).toEqual(refusal('it may have been applied.'));
    expect(document).toEqual(refusal('running it again can publish a duplicate'));
  });

  it('the API accepted without saying which skill it made is not called a failure to publish', async () => {
    answers = { [POST]: json({}) };
    const { document } = await runOrg(['install', 'sample']);
    expect(document).toEqual(refusal('The API accepted it, so it was probably published'));
  });

  it('that never reached the API says that nothing was created', async () => {
    const { proxy } = host;
    await host.close();
    const { document } = await runOrg(['install', 'sample'], proxy);
    expect(document).toEqual(refusal('Nothing was created, and there is nothing to clean up.'));
    expect(host.received).toEqual([]);
  });
});

describe('delete --all', () => {
  const VERSIONS = 'GET /v1/skills/skill_1/versions';
  const [V1, V2, SKILL] = ['DELETE /v1/skills/skill_1/versions/1', 'DELETE /v1/skills/skill_1/versions/2', 'DELETE /v1/skills/skill_1'];
  const list = json({ data: [{ id: 'a', version: '1' }, { id: 'b', version: '2' }], has_more: false });
  const deleteAll = ['delete', 'skill_1', '--all'] as const;

  it('keeps a version that may be gone apart from one that is still there, and leaves the skill alone', async () => {
    answers = { [VERSIONS]: list, [V1]: broken, [V2]: json({ error: { message: 'no' } }, 403) };
    const { document, requests, log } = await runOrg(deleteAll);
    expect(requests).toEqual([VERSIONS, V1, V2]);
    expect(document).toMatchObject({ deleted: false, unconfirmed: false, deletedVersions: [], unconfirmedVersions: ['1'], failedVersions: ['2'] });
    expect(log).toContain('version 1 may or may not have been deleted');
  });

  it('publishes a refusal when no version can have been deleted', async () => {
    const refused = json({ error: { message: 'no' } }, 403);
    answers = { [VERSIONS]: list, [V1]: refused, [V2]: refused };
    expect((await runOrg(deleteAll)).document).toEqual(refusal('No version of skill_1 could be deleted'));
  });

  it('does not say the skill still exists when the answer to its own delete is lost', async () => {
    const gone = json({ type: 'skill_version_deleted' });
    answers = { [VERSIONS]: list, [V1]: gone, [V2]: gone, [SKILL]: broken };
    const { document } = await runOrg(deleteAll);
    expect(document).toMatchObject({ deleted: false, unconfirmed: true, deletedVersions: ['1', '2'], failedVersions: [], unconfirmedVersions: [], note: expect.stringContaining('is not known') });
  });
});
