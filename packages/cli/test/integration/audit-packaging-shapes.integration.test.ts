import { cpSync } from 'node:fs';

import type { ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import { safePath } from '@vibe-agent-toolkit/utils';
import { createTempDir, removeTempDir } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commitTestFixture, runAudit } from '../test-helpers.js';

const COMMITTED_FIXTURES = safePath.join(import.meta.dirname, '../../../agent-skills/test/fixtures/packaging-shapes');
const MISMATCH_CODE = 'SKILL_CLAUDE_PLUGIN_NAME_MISMATCH';
const SURFACE_TYPE_CLAUDE_PLUGIN = 'claude-plugin';

function expectNoMismatchOnPlugin(results: ValidationResult[]): void {
  const pluginResult = results.find((r) => r.type === SURFACE_TYPE_CLAUDE_PLUGIN);
  expect(pluginResult).toBeDefined();
  expect(
    pluginResult?.issues.find((i) => i.code === MISMATCH_CODE),
  ).toBeUndefined();
}

describe('audit: packaging shapes (integration)', () => {
  // A repository of their own: audited in place, the run would first read this whole checkout.
  let fixturesBase = '';
  beforeAll(() => {
    fixturesBase = createTempDir('vat-packaging-shapes-');
    cpSync(COMMITTED_FIXTURES, fixturesBase, { recursive: true });
    commitTestFixture(fixturesBase);
  });
  afterAll(() => removeTempDir(fixturesBase));

  it('standalone-skill fixture produces one agent-skill result', async () => {
    const dir = safePath.join(fixturesBase, 'standalone-skill');
    const results = await runAudit(dir, { recursive: false });
    expect(results).toHaveLength(1);
    expect(results[0]?.type).toBe('agent-skill');
  });

  it('skill-claude-plugin-matching fixture produces two results (skill + plugin), no mismatch issue', async () => {
    const dir = safePath.join(fixturesBase, 'skill-claude-plugin-matching');
    const results = await runAudit(dir, { recursive: false });
    expect(results).toHaveLength(2);
    const types = results.map((r) => r.type).sort((a, b) => a.localeCompare(b));
    expect(types).toEqual(['agent-skill', SURFACE_TYPE_CLAUDE_PLUGIN]);
    expectNoMismatchOnPlugin(results);
  });

  it('skill-claude-plugin-mismatch fixture produces two results with SKILL_CLAUDE_PLUGIN_NAME_MISMATCH on the plugin', async () => {
    const dir = safePath.join(fixturesBase, 'skill-claude-plugin-mismatch');
    const results = await runAudit(dir, { recursive: false });
    expect(results).toHaveLength(2);
    const pluginResult = results.find((r) => r.type === SURFACE_TYPE_CLAUDE_PLUGIN);
    expect(pluginResult).toBeDefined();
    const issue = pluginResult?.issues.find((i) => i.code === MISMATCH_CODE);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warning');
  });

  it('canonical-plugin fixture produces one claude-plugin result (no skill at root)', async () => {
    const dir = safePath.join(fixturesBase, 'canonical-plugin');
    const results = await runAudit(dir, { recursive: false });
    expect(results.some((r) => r.type === SURFACE_TYPE_CLAUDE_PLUGIN)).toBe(true);
    expectNoMismatchOnPlugin(results);
  });

  it('colocated-plugin-marketplace fixture produces one marketplace result and one for the plugin it is', async () => {
    const dir = safePath.join(fixturesBase, 'colocated-plugin-marketplace');
    const results = await runAudit(dir, { recursive: false });
    expect(results.map(({ type }) => type)).toEqual(['marketplace', SURFACE_TYPE_CLAUDE_PLUGIN]);
  });

  it.each([
    ['three-surface', ['marketplace', SURFACE_TYPE_CLAUDE_PLUGIN, 'agent-skill']],
    ['marketplace-only', ['marketplace']],
    ['empty-dir', []],
  ])('%s fixture produces a result for each thing it is, in order', async (fixture, types) => {
    const results = await runAudit(safePath.join(fixturesBase, fixture), { recursive: false });
    expect(results.map(({ type }) => type)).toEqual(types);
  });
});
