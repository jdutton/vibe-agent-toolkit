/**
 * `skills delete --all` deletes every VERSION before it can delete the skill,
 * and the API refuses the skill while any version remains. So the sweep is the
 * whole command, and what it does when one version refuses is the whole design.
 *
 * 🚨 It used to `return` on the first refusal. The remaining versions were never
 * ATTEMPTED — not "failed", not reported: unexamined — so an operator who hit a
 * single transient refusal was left with a skill that could not be deleted by
 * re-running the command either, because nothing told them which versions were
 * still there. One refusal is a fact about one version; it is not a fact about
 * the ones after it.
 */

import { ApiRequestError, type OrgApiClient } from '@vibe-agent-toolkit/claude-marketplace';
import { describe, expect, it } from 'vitest';

import { buildOrgCommandEnding } from '../src/commands/claude/org/helpers.js';
import {
  deleteEveryVersion,
  describeVersionSweepFailures,
  reportHalfDeleted,
} from '../src/commands/claude/org/skills.js';
import { exitCodeForExternal } from '../src/report-schemas.js';

import { recordingLogger } from './helpers/upload-logger.js';

/**
 * A client that refuses exactly the versions named and accepts the rest,
 * recording every version it was ASKED about — which is the fact these tests
 * turn on, since the defect was versions never being asked about at all.
 */
function clientRefusing(refused: Record<string, string | Error>): {
  client: OrgApiClient;
  attempted: string[];
} {
  const attempted: string[] = [];
  const deleteSkillVersion = (_skillId: string, version: string): Promise<unknown> => {
    attempted.push(version);
    const reason = refused[version];
    if (reason === undefined) return Promise.resolve(undefined);
    return Promise.reject(reason instanceof Error ? reason : new Error(reason));
  };
  return { client: { deleteSkillVersion } as unknown as OrgApiClient, attempted };
}

/** The refusal every fixture in this suite scripts. */
const RATE_LIMITED = 'API error 429: rate limited';

describe('deleteEveryVersion', () => {
  it('attempts every version even after one refuses, and records both outcomes', async () => {
    const { client, attempted } = clientRefusing({ v2: RATE_LIMITED });
    const logger = recordingLogger();

    const sweep = await deleteEveryVersion(client, 'skill_abc', ['v1', 'v2', 'v3'], logger);

    // The loop CONTINUED: v3 was tried, which the old code never did.
    expect(attempted).toEqual(['v1', 'v2', 'v3']);
    expect(sweep.deleted).toEqual(['v1', 'v3']);
    expect(sweep.failures).toEqual([{ version: 'v2', reason: RATE_LIMITED, unconfirmed: false }]);
  });

  it('keeps a version whose delete may have happened apart from one still there', async () => {
    const { client } = clientRefusing({ v2: new ApiRequestError('API error 500: boom', 500, undefined, 'unknown') });
    const logger = recordingLogger();

    const sweep = await deleteEveryVersion(client, 'skill_abc', ['v1', 'v2'], logger);

    expect(sweep.failures).toEqual([{ version: 'v2', unconfirmed: true, reason: expect.stringContaining('`vat claude org skills versions list skill_abc`') }]);
    expect(logger.lines.join('\n')).toContain('version v2 may or may not have been deleted');
    expect(logger.lines.join('\n')).not.toContain('was not deleted');
  });

  it('records the version that WAS deleted when the very first one refuses', async () => {
    const { client, attempted } = clientRefusing({ v1: 'API error 500: boom' });

    const sweep = await deleteEveryVersion(client, 'skill_abc', ['v1', 'v2'], recordingLogger());

    expect(attempted).toEqual(['v1', 'v2']);
    expect(sweep.deleted).toEqual(['v2']);
  });

  it('reports a clean sweep with no failures', async () => {
    const { client } = clientRefusing({});

    const sweep = await deleteEveryVersion(client, 'skill_abc', ['v1', 'v2'], recordingLogger());

    expect(sweep.deleted).toEqual(['v1', 'v2']);
    expect(sweep.failures).toEqual([]);
  });

  it('tells the operator which version failed, as it happens', async () => {
    const { client } = clientRefusing({ v2: RATE_LIMITED });
    const logger = recordingLogger();

    await deleteEveryVersion(client, 'skill_abc', ['v1', 'v2', 'v3'], logger);

    const log = logger.lines.join('\n');
    expect(log).toContain('Deleted version v1');
    expect(log).toContain('v2 was not deleted');
    expect(log).toContain('Deleted version v3');
  });
});

describe('describeVersionSweepFailures', () => {
  it('names every version that failed and why, not just the first', () => {
    const said = describeVersionSweepFailures([
      { version: 'v2', reason: RATE_LIMITED, unconfirmed: false },
      { version: 'v5', reason: 'API error 503: unavailable', unconfirmed: false },
    ]);

    expect(said).toContain('v2');
    expect(said).toContain('v5');
    expect(said).toContain('rate limited');
    expect(said).toContain('unavailable');
  });
});

describe('reportHalfDeleted', () => {
  it('ends partial (exit 2) and publishes both lists, so the operator can finish the job', () => {
    const ending = buildOrgCommandEnding(reportHalfDeleted({
      skillId: 'skill_abc',
      deletedVersions: ['v1', 'v3'],
      failures: [{ version: 'v2', reason: RATE_LIMITED, unconfirmed: false }],
      skill: 'still-there',
      reason: 'v2: API error 429: rate limited',
    }));
    const document = ending.document as Record<string, unknown>;

    // v2 still there, and the skill itself never deleted on this path.
    expect(ending.outcome).toStrictEqual({ kind: 'partial', failed: 2 });
    expect(exitCodeForExternal('claude org skills delete', ending.outcome)).toBe(2);
    expect(document).not.toHaveProperty('status');
    expect(document['deleted']).toBe(false);
    // `error` means `{ code, message }` on this verb's refusal; the half-deleted
    // payload's sentence is `reason`, so one field name keeps one meaning.
    expect(document).not.toHaveProperty('error');
    expect(document['reason']).toBe('v2: API error 429: rate limited');
    // The record of what is already gone — irreversible, and unreconstructable
    // from anywhere else.
    expect(document['deletedVersions']).toEqual(['v1', 'v3']);
    // …and what is still there, which is what a re-run has to deal with.
    expect(document['failedVersions']).toEqual(['v2']);
    expect(String(document['note'])).toContain('still exists');
  });

  it('never says a version, or the skill, is still there when its answer was lost', () => {
    const { document, outcome } = buildOrgCommandEnding(reportHalfDeleted({
      skillId: 'skill_abc',
      deletedVersions: [],
      failures: [{ version: 'v1', reason: 'cut', unconfirmed: true }],
      skill: 'still-there',
      reason: 'cut',
    }));
    expect(document).toMatchObject({ failedVersions: [], unconfirmedVersions: ['v1'], unconfirmed: false });
    expect(outcome).toStrictEqual({ kind: 'partial', failed: 2 });

    const skill = buildOrgCommandEnding(reportHalfDeleted({ skillId: 'skill_abc', deletedVersions: ['v1'], failures: [], skill: 'not-known', reason: 'cut' }));
    expect(skill.document).toMatchObject({ unconfirmed: true, note: expect.stringContaining('not known') });
    expect(String((skill.document as Record<string, unknown>)['note'])).not.toContain('The skill itself still exists');
  });

  it('says a skill the API does not know is not there, and does not send anyone to delete it again', () => {
    const { document, outcome } = buildOrgCommandEnding(reportHalfDeleted({ skillId: 'skill_abc', deletedVersions: ['v1'], failures: [], skill: 'not-found', reason: 'API error 404: x' }));
    expect(document).toMatchObject({ deleted: false, unconfirmed: false, note: expect.stringContaining('The API knows no skill skill_abc') });
    expect(String((document as Record<string, unknown>)['note'])).not.toMatch(/still exists|re-run/iu);
    expect(exitCodeForExternal('claude org skills delete', outcome)).toBe(2);
  });

  it('keeps the failure tag out of the published document', () => {
    const ending = buildOrgCommandEnding(reportHalfDeleted({
      skillId: 'skill_abc',
      deletedVersions: ['v1'],
      failures: [],
      skill: 'still-there',
      reason: 'API error 400: cannot delete',
    }));

    expect(ending.document).not.toHaveProperty('orgCommandFailed');
    expect(ending.document).not.toHaveProperty('document');
  });
});
