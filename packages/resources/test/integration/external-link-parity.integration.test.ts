/**
 * What an external-link check answers, row by row, against what it answered on markdown-link-check.
 *
 * The capture is committed (`external-link-parity-data.ts`). A row that answers differently fails
 * until the data names the difference, and a name whose difference does not occur fails too, so the
 * data is always the full list of what an adopter sees change.
 *
 * Every server is on 127.0.0.1, and a `.invalid` host is only ever named to the local proxy.
 */
import { mkdtempSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { removeScratchDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PARITY_DATA } from '../helpers/external-link-parity-data.js';
import { PARITY_ROWS } from '../helpers/external-link-parity-rows.js';
import { comparesMessage, observe, unexplained, type CapturedRow, type Observation } from '../helpers/external-link-parity.js';

const scratch = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-link-parity-'));
afterAll(async () => {
  await removeScratchDir(scratch);
});

const rows = Object.entries(PARITY_ROWS);
const inProcess = rows.filter(([, row]) => row.ownProcess !== true);
const ownProcess = rows.filter(([, row]) => row.ownProcess === true);

function capturedRow(name: string): CapturedRow {
  const captured = PARITY_DATA[name];
  if (captured === undefined) throw new Error(`no captured data for the row "${name}"`);
  return captured;
}

describe('external-link parity', () => {
  it('has data for every row and no data for any other', () => {
    expect(Object.keys(PARITY_DATA)).toEqual(Object.keys(PARITY_ROWS));
  });

  it.each(inProcess)('%s', async (name, row) => {
    expect(unexplained(capturedRow(name), await observe(row, scratch))).toEqual([]);
  });

  describe('in a process of its own', () => {
    // Started together: most of each one's time is Node starting.
    let observed: Map<string, Observation>;
    beforeAll(async () => {
      observed = new Map(
        await Promise.all(ownProcess.map(async ([name, row]) => [name, await observe(row, scratch)] as const)),
      );
    });

    it.each(ownProcess)('%s', (name) => {
      const now = observed.get(name);
      if (now === undefined) throw new Error(`the row "${name}" did not run`);
      expect(unexplained(capturedRow(name), now)).toEqual([]);
    });
  });
});

it('compares every message on Windows too, except where the system words it', () => {
  const uncompared = Object.entries(PARITY_DATA).filter(([, row]) => !comparesMessage(row, 'win32'));

  expect(uncompared.map(([name]) => name)).toEqual([
    'connection closed',
    'connection reset',
    'connection refused',
    'proxy is down',
  ]);
  expect(Object.values(PARITY_DATA).every((row) => comparesMessage(row, 'linux'))).toBe(true);
});

describe('a difference from the capture', () => {
  const { captured } = capturedRow('status 404');
  const row = (...differences: CapturedRow['differences']): CapturedRow => ({ captured, otherNodeMessage: null, differences });
  const named = { field: 'status', now: 410, because: 'V2' } as const;

  it.each<[keyof Observation, Partial<Observation>]>([
    ['outcome', { outcome: 'rejected' }],
    ['alive', { alive: true }],
    ['status', { status: 410 }],
    ['code', { code: 'EXTERNAL_URL_ERROR' }],
    ['message', { message: 'other words' }],
    ['requests', { requests: ['GET /status/404'] }],
    ['waitsMs', { waitsMs: [60_000] }],
    ['cached', { cached: false }],
  ])('fails when nothing names it: %s', (field, change) => {
    expect(unexplained(row(), { ...captured, ...change })).toEqual([expect.stringContaining(`${field}: unnamed difference`)]);
  });

  it('passes when it is named with its new value', () => {
    expect(unexplained(row(named), { ...captured, status: 410 })).toEqual([]);
  });

  it('fails when it is named with another value', () => {
    expect(unexplained(row(named), { ...captured, status: 500 })).toEqual([expect.stringContaining('expects 410')]);
  });

  it('fails when it is named and does not occur', () => {
    expect(unexplained(row(named), captured)).toEqual([expect.stringContaining('no longer occurs')]);
  });

  it('fails when one field is named twice', () => {
    expect(unexplained(row(named, named), { ...captured, status: 410 })).toEqual(['status: named more than once']);
  });

  it("accepts another Node version's wording and no third one", () => {
    const perNode: CapturedRow = { captured, otherNodeMessage: 'their words', differences: [] };
    expect(unexplained(perNode, { ...captured, message: 'their words' })).toEqual([]);
    expect(unexplained(perNode, captured)).toEqual([]);
    expect(unexplained(perNode, { ...captured, message: 'new words' })).toHaveLength(1);
  });
});
