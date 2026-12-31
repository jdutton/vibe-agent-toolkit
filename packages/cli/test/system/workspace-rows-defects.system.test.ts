/**
 * Every workspace defect (`WORKSPACE_DEFECTS`, spec 6.4, under the one-finding-per-broken-file
 * ruling), each planted in the pnpm corpus and asserted alike store off, cold, warm, and warm with
 * half the blob tier evicted:
 *
 * - a `<<` read key (`WORKSPACE_MERGE_KEY`), a duplicated read key (`WORKSPACE_DUPLICATE_KEY`), a defective root
 *   input (`WORKSPACE_ROOT_NO_ROWS`) and an excluded `pnpm-workspace.yaml` the pnpm root needs
 *   (`DATA_REQUEST_UNROUTED`): the one root refuses, so the family does, and both workspace checks break with the code
 *   leading their reason and naming the file, while `data__values` (and `data__conditions`) over
 *   the same file answers;
 * - a defective member `package.json`: no refusal; its row is kept with nulls and a
 *   `WORKSPACE_MEMBER_NO_ROWS` condition, and one `WORKSPACE_TARGET_UNKNOWN` for the root at the
 *   root `package.json`;
 * - a workspace root above the analysis root (`WORKSPACE_ROOT_OUTSIDE_ROOT`), a pnpm root with
 *   no `pnpm-workspace.yaml` (`WORKSPACE_NOT_DECLARED`), by `packageManager` or by a `pnpm-lock.yaml`
 *   alone (`WORKSPACE_MANAGER_INFERRED` at the root `package.json` too): no refusal; no members, and one condition
 *   at the manifest that declares the `workspace:` dependency;
 * - a yarn 1 root with `workspaces` and without `private: true`: no refusal, no members, and
 *   `WORKSPACE_NOT_DECLARED` at the root `package.json`.
 *
 * Every defect is one of its repository's root, so each has a tree of its own and none can share.
 * The lane is asked in process: the population, the store, the workspace step and the checks'
 * runner are the CLI's own. `workspace-rows-defects-cli` takes two through the CLI itself. The parse
 * cache is shared by the process, so an arm may be handed a parse an earlier one made.
 */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runProjectChecks } from '../../src/commands/resources/check.js';
import { loadConfigCached } from '../../src/utils/config-loader.js';
import { withQueriedProjection } from '../../src/utils/projection-query.js';
import { evictHalfTheBlobTier } from '../helpers/cache-differential.js';
import { storeFilesUnder } from '../helpers/projection-store-probe.js';
import { queryLaneDirs } from '../helpers/query-lane-asks.js';
import { defectFiles, expectCheckReports, expectValuesHeld, WORKSPACE_DEFECTS, type Finding, type WorkspaceDefect } from '../helpers/workspace-rows.js';

/** The data relations beside the family, by path: a blob's own key is its source's, so it is left out. */
const DATA_ANSWERS = {
  values: 'SELECT path, variant, doc, pointer, type, value, lexeme, line FROM data__values ORDER BY path, variant, doc, pointer',
  routes: 'SELECT path, variant, state, code FROM data__routes ORDER BY path, variant',
  conditions: 'SELECT r.path AS path, c.code AS code FROM data__conditions c JOIN data__routes r ON r.blob = c.blob AND r.variant = c.variant ORDER BY r.path, c.code',
} as const;

/** One arm's answer: what every arm must agree on, and how it was reached. */
interface ArmAnswer {
  readonly findings: readonly Finding[];
  readonly data: Readonly<Record<keyof typeof DATA_ANSWERS, readonly Record<string, unknown>[]>>;
  readonly reached: { readonly population: string; readonly extracted: boolean };
}

/** One run over a defect's tree, as `vat resources check` makes it, the data relations asked beside its checks. */
async function answer(root: string): Promise<ArmAnswer> {
  const checks = loadConfigCached(root, 'source')?.resources?.checks ?? {};
  const noop = (): void => undefined;
  __resetWorkCountersForTest();
  let rowSetFindings: Parameters<NonNullable<Parameters<typeof withQueriedProjection>[0]['onPopulated']>>[0]['rowSetFindings'] = [];
  return withQueriedProjection(
    {
      root,
      verb: 'resources check',
      perFileRows: 'all',
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      statements: [...Object.values(checks).map((check) => check.sql), ...Object.values(DATA_ANSWERS)],
      base: undefined,
      watched: undefined, onPopulated: (populated) => { ({ rowSetFindings } = populated); }, modulesPrinted: undefined,
    },
    (ask, provenance, extent, _projection, columnsOf) => {
      const { issues } = runProjectChecks({ builtins: [], checks, only: undefined, ask, columnsOf, filesReadFor: () => undefined, validation: undefined, ...extent, warn: noop });
      const rows = (sql: string): Record<string, unknown>[] => ask(sql).map((row) => ({ ...row }));
      return {
        findings: [...rowSetFindings, ...issues] as readonly Finding[],
        data: { values: rows(DATA_ANSWERS.values), routes: rows(DATA_ANSWERS.routes), conditions: rows(DATA_ANSWERS.conditions) },
        reached: { population: provenance.population, extracted: readWorkCounters()['rowSet.extracted'] > 0 },
      };
    },
  );
}

/** Every arm's answer over one tree, store off first. */
async function everyArm(root: string, freshCache: () => string): Promise<Record<string, ArmAnswer>> {
  const unused = freshCache();
  vi.stubEnv(PROJECTION_STORE_ENV, 'off');
  const storeOff = await answer(root);
  expect(storeFilesUnder(unused), 'the store-off run opened a store').toEqual([]);
  vi.unstubAllEnvs();
  const primed = freshCache();
  const cold = await answer(root);
  const warm = await answer(root);
  expect(evictHalfTheBlobTier({ store: primed }).length, 'keys evicted').toBeGreaterThan(0);
  return { storeOff, cold, warm, partialEviction: await answer(root) };
}

/** One arm reports the defect: its checks' findings, and what its file still answers. */
function expectReported(arm: string, { findings, data }: ArmAnswer, defect: WorkspaceDefect): void {
  expectCheckReports(arm, findings, defect);
  const { path } = defect.values;
  expectValuesHeld(arm, data.values.filter((row) => row['path'] === path).map((row) => `${String(row['pointer'])} ${JSON.stringify(row['value'])}`), defect);
  if (defect.conditions !== undefined) {
    expect(data.conditions.filter((row) => row['path'] === path).map((row) => row['code']), `${arm}: data__conditions over ${path}`).toEqual(defect.conditions);
  }
}

describe('every workspace defect reports alike in every arm', () => {
  const { plantTree, freshCache, removeAll } = queryLaneDirs();
  afterEach(() => {
    vi.unstubAllEnvs();
    removeAll();
  });

  for (const defect of WORKSPACE_DEFECTS) {
    it(defect.name, async () => {
      const arms = await everyArm(plantTree(defectFiles(defect)), freshCache);
      expect(Object.fromEntries(Object.entries(arms).map(([arm, { reached }]) => [arm, reached])), 'how each arm reached its answer').toEqual({
        storeOff: { population: 'derived', extracted: true },
        cold: { population: 'derived', extracted: true },
        warm: { population: 'store', extracted: false },
        partialEviction: { population: 'derived', extracted: false },
      });
      for (const [arm, answered] of Object.entries(arms)) {
        expectReported(arm, answered, defect);
        expect({ findings: answered.findings, data: answered.data }, `${arm}: answers as store-off does`).toEqual({ findings: arms['storeOff']?.findings, data: arms['storeOff']?.data });
      }
    });
  }
});
