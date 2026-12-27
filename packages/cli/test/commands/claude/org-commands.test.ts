/**
 * The `vat claude org` read and delete commands from their arguments to the document they publish:
 * which endpoint is asked with which parameters, how pages are followed, what is kept of an answer,
 * and the exit code. The client is a script of answers; no request is made.
 */

import { ApiRequestError, createOrgApiClientFromEnv, type OrgApiClient } from '@vibe-agent-toolkit/claude-marketplace';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOrgApiKeysCommand } from '../../../src/commands/claude/org/api-keys.js';
import { createOrgCodeAnalyticsCommand } from '../../../src/commands/claude/org/code-analytics.js';
import { createOrgCostCommand } from '../../../src/commands/claude/org/cost.js';
import { createOrgInfoCommand } from '../../../src/commands/claude/org/info.js';
import { createOrgInvitesCommand } from '../../../src/commands/claude/org/invites.js';
import { createOrgSkillsCommand } from '../../../src/commands/claude/org/skills.js';
import { createOrgUsageCommand } from '../../../src/commands/claude/org/usage.js';
import { createOrgUsersCommand } from '../../../src/commands/claude/org/users.js';
import { createOrgWorkspacesCommand } from '../../../src/commands/claude/org/workspaces.js';
import { captureCommand, publishedDocument } from '../../helpers/stdout-capture.js';

vi.mock('@vibe-agent-toolkit/claude-marketplace', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createOrgApiClientFromEnv: vi.fn(),
}));

type Params = Record<string, unknown>;

/** Every request the command made, in order: its method on the client, then what it was given. */
let asked: unknown[][];
let answers: unknown[];

/** Answer the next request with the next of `answers`; an `Error` is the request's failure. */
const answer = (method: string) => async (...given: unknown[]): Promise<unknown> => {
  asked.push([method, ...given]);
  const next = answers.shift();
  if (next instanceof Error) throw next;
  if (next === undefined) throw new Error(`no answer scripted for ${method} ${String(given[0])}`);
  return await Promise.resolve(next);
};

beforeEach(() => {
  asked = [];
  answers = [];
  const client = Object.fromEntries(['get', 'getSkills', 'deleteSkill', 'deleteSkillVersion'].map((name) => [name, answer(name)]));
  vi.mocked(createOrgApiClientFromEnv).mockReturnValue(client as unknown as OrgApiClient);
});
afterEach(() => {
  vi.useRealTimers();
});

/** Run `command` with `argv` against `scripted` answers: the document it published and its exit code. */
async function run(command: Command, argv: readonly string[], ...scripted: unknown[]): Promise<{ exitCode: number | undefined; document: Params }> {
  answers = scripted;
  const { stdout, exited } = await captureCommand(async () => {
    await command.parseAsync([...argv], { from: 'user' });
  });
  expect(answers, 'every scripted answer was asked for').toEqual([]);
  return { exitCode: exited, document: publishedDocument(stdout) };
}

const LAST_PAGE = { has_more: false, next_page: null };
const FIRST_PAGE = { limit: '20', after_id: undefined };

describe('a list publishes the fields it names, and whether there is more', () => {
  const user = { id: 'u1', type: 'user', email: 'a@example.test', name: 'A', role: 'admin', added_at: '2026-01-01' };
  const invite = { id: 'i1', type: 'invite', email: 'a@example.test', role: 'user', invited_at: '2026-01-01', expires_at: '2026-02-01', status: 'pending' };
  const workspace = { id: 'w1', type: 'workspace', name: 'W', created_at: '2026-01-01' };
  const member = { user_id: 'u1', workspace_id: 'w1', role: 'workspace_user', created_at: '2026-01-01' };

  it.each([
    ['users', createOrgUsersCommand, ['list'], '/v1/organizations/users', user],
    ['invites', createOrgInvitesCommand, ['list'], '/v1/organizations/invites', invite],
    ['workspaces', createOrgWorkspacesCommand, ['list'], '/v1/organizations/workspaces', workspace],
    ['workspace members', createOrgWorkspacesCommand, ['members', 'list', 'w/1'], '/v1/organizations/workspaces/w%2F1/members', member],
  ] as const)('%s', async (_what, command, argv, path, row) => {
    const { exitCode, document } = await run(command(), argv, { has_more: true, data: [{ ...row, unnamed: 'left out' }] });
    expect(exitCode).toBe(0);
    expect(document).toEqual({ has_more: true, data: [row] });
    expect(asked).toEqual([['get', path, FIRST_PAGE]]);
  });

  it('API keys, narrowed by workspace and status, from a cursor', async () => {
    const key = { id: 'k1', name: 'K', status: 'active' };
    const { document } = await run(
      createOrgApiKeysCommand(),
      ['list', '--workspace-id', 'w1', '--status', 'active', '--limit', '5', '--after-id', 'k0'],
      { has_more: false, data: [key] },
    );
    expect(document).toEqual({ has_more: false, data: [key] });
    expect(asked).toEqual([['get', '/v1/organizations/api_keys', { limit: '5', after_id: 'k0', workspace_id: 'w1', status: 'active' }]]);
  });
});

describe('one of them by id', () => {
  it.each([
    ['a user', createOrgUsersCommand, '/v1/organizations/users/a%2Fb'],
    ['a workspace', createOrgWorkspacesCommand, '/v1/organizations/workspaces/a%2Fb'],
  ] as const)('%s, whose id cannot name another resource', async (_what, command, path) => {
    const { document } = await run(command(), ['get', 'a/b'], { id: 'a/b' });
    expect(document).toEqual({ id: 'a/b' });
    expect(asked).toEqual([['get', path]]);
  });

  it('the organization of the key', async () => {
    const { document } = await run(createOrgInfoCommand(), [], { id: 'o1', type: 'organization', name: 'O', unnamed: 'left out' });
    expect(document).toEqual({ id: 'o1', type: 'organization', name: 'O' });
    expect(asked).toEqual([['get', '/v1/organizations/me']]);
  });
});

describe('a report follows its pages from where the last bucket ended', () => {
  const bucket = (from: number): Params => ({ starting_at: `day-${from}`, ending_at: `day-${from + 1}` });

  it('usage, to the end and no further', async () => {
    const { exitCode, document } = await run(
      createOrgUsageCommand(),
      ['--from', 'day-1', '--to', 'day-9'],
      { data: [bucket(1), bucket(2)], has_more: true, next_page: 'never sent' },
      { data: [bucket(3)], ...LAST_PAGE },
    );
    expect(exitCode).toBe(0);
    expect(document).toEqual({ count: 3, data: [bucket(1), bucket(2), bucket(3)] });
    const path = '/v1/organizations/usage_report/messages';
    expect(asked).toEqual([
      ['get', path, { starting_at: 'day-1', ending_at: 'day-9' }],
      ['get', path, { starting_at: 'day-3', ending_at: 'day-9' }],
    ]);
  });

  it('stops on an empty page that claims there is more', async () => {
    const { document } = await run(createOrgUsageCommand(), ['--from', 'day-1'], { data: [], has_more: true, next_page: null });
    expect(document).toEqual({ count: 0, data: [] });
  });

  it('cost, grouped by every field named', async () => {
    await run(createOrgCostCommand(), ['--from', 'day-1', '--to', 'day-2', '--group-by', 'description, workspace'], { data: [], ...LAST_PAGE });
    expect(asked).toEqual([
      ['get', '/v1/organizations/cost_report?group_by%5B%5D=description&group_by%5B%5D=workspace', { starting_at: 'day-1', ending_at: 'day-2' }],
    ]);
  });

  it('asks for the window each report defaults to', async () => {
    // No clock changes between these dates, whatever the machine's time zone.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
    await run(createOrgUsageCommand(), [], { data: [], ...LAST_PAGE });
    await run(createOrgCostCommand(), [], { data: [], ...LAST_PAGE });
    await run(createOrgCodeAnalyticsCommand(), [], { data: [], ...LAST_PAGE });
    const now = '2026-06-15T12:00:00.000Z';
    expect(asked.map(([, , params]) => params)).toEqual([
      { starting_at: '2026-05-16T12:00:00.000Z', ending_at: now },
      { starting_at: '2026-06-01T12:00:00.000Z', ending_at: now },
      { starting_at: '2026-05-16' },
    ]);
  });
});

describe('skills', () => {
  const skills = createOrgSkillsCommand;
  const VERSIONS = '/v1/skills/s1/versions';
  const versions = (...names: string[]): Params => ({ data: names.map((version) => ({ id: `id-${version}`, version })), ...LAST_PAGE });
  const refused = (status: number): ApiRequestError => new ApiRequestError(`API error ${status}`, status, undefined, 'refused');

  it.each([
    [['list'], '/v1/skills'],
    [['versions', 'list', 's1'], VERSIONS],
  ])('%j follows the cursor of each page', async (argv, path) => {
    const { document } = await run(skills(), argv, { data: ['a'], has_more: true, next_page: 'p2' }, { data: ['b'], ...LAST_PAGE });
    expect(document).toEqual({ count: 2, data: ['a', 'b'] });
    expect(asked).toEqual([
      ['getSkills', path, { next_page: undefined }],
      ['getSkills', path, { next_page: 'p2' }],
    ]);
  });

  it('versions delete names the skill and the version that went', async () => {
    const { exitCode, document } = await run(skills(), ['versions', 'delete', 's1', 'v1'], { id: 'v1', type: 'skill_version_deleted' });
    expect(exitCode).toBe(0);
    expect(document).toMatchObject({ id: 's1', version: 'v1', deleted: true });
    expect(asked).toEqual([['deleteSkillVersion', 's1', 'v1']]);
  });

  it('delete --all deletes every version, then the skill, and lists what went', async () => {
    const gone = { type: 'skill_version_deleted' };
    const { exitCode, document } = await run(skills(), ['delete', 's1', '--all'], versions('v1', 'v2'), gone, gone, { id: 's1', type: 'skill_deleted' });
    expect(exitCode).toBe(0);
    expect(document).toMatchObject({ id: 's1', deleted: true, deletedVersions: ['v1', 'v2'] });
    expect(asked.map(([method, ...given]) => [method, ...given.slice(0, 2)])).toEqual([
      ['getSkills', VERSIONS, { next_page: undefined }],
      ['deleteSkillVersion', 's1', 'v1'],
      ['deleteSkillVersion', 's1', 'v2'],
      ['deleteSkill', 's1'],
    ]);
  });

  it('delete without --all leaves the versions alone', async () => {
    const { document } = await run(skills(), ['delete', 's1'], { id: 's1', type: 'skill_deleted' });
    expect(document).toMatchObject({ id: 's1', deleted: true });
    expect(document).not.toHaveProperty('deletedVersions');
    expect(asked).toEqual([['deleteSkill', 's1']]);
  });

  it('delete --all leaves a skill alone that still has a version', async () => {
    const { exitCode, document } = await run(skills(), ['delete', 's1', '--all'], versions('v1', 'v2'), {}, refused(400));
    expect(exitCode).toBe(2);
    expect(document).toMatchObject({ deleted: false, deletedVersions: ['v1'], failedVersions: ['v2'], unconfirmed: false });
  });

  it.each([
    [400, 'The skill itself still exists'],
    [404, 'The API knows no skill s1'],
  ])('delete --all whose own delete is refused with %i says what is known of the skill', async (status, note) => {
    const { exitCode, document } = await run(skills(), ['delete', 's1', '--all'], versions('v1'), {}, refused(status));
    expect(exitCode).toBe(2);
    expect(document).toMatchObject({ deleted: false, deletedVersions: ['v1'], failedVersions: [], note: expect.stringContaining(note) });
  });

  it.each([
    ['no source', ['install'], 'Provide a <source>'],
    ['two sources', ['install', 'dir', '--from-npm', 'pkg'], 'not both'],
    ['a title for a package of skills', ['install', '--from-npm', 'pkg', '--title', 'T'], '--title'],
    ['a skill name for one directory', ['install', 'dir', '--skill', 'x'], '--skill'],
  ])('install refuses %s before it asks for anything', async (_what, argv, said) => {
    const { exitCode, document } = await run(skills(), argv);
    expect(exitCode).toBe(2);
    expect(document).toEqual({ error: { code: 'USAGE_INVALID', message: expect.stringContaining(said) } });
    expect(asked).toEqual([]);
  });
});

it('a refused request ends the command on 2, with the API\'s own words', async () => {
  const { exitCode, document } = await run(createOrgUsersCommand(), ['list'], new ApiRequestError('API error 403: no access', 403, undefined, 'refused'));
  expect(exitCode).toBe(2);
  expect(document).toEqual({ error: { code: 'EXTERNAL_API_FAILED', message: expect.stringContaining('403: no access') } });
});
