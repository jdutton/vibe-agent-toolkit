import fs from 'node:fs';

import type { ParseDispatcher } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { analyzeCompatibility } from '../src/compatibility-analyzer.js';

import { nothingLeftOut, useSuiteParseDispatcher } from './test-helpers.js';

/** One dispatcher for the whole file, as `vat audit` holds one for a run. */
const parseDispatcher = useSuiteParseDispatcher();

const fixtureDir = (name: string) => safePath.resolve(import.meta.dirname, 'fixtures', name);

/**
 * `analyzeCompatibility` takes a REQUIRED anchor root — the base every emitted
 * evidence `location.file` is relative to — and the run's dispatcher. These
 * single-plugin cases anchor at the plugin itself; `vat audit` passes its
 * invocation scan root instead.
 */
const atFixture = (name: string): [string, string, ParseDispatcher, typeof nothingLeftOut] => {
  const dir = fixtureDir(name);
  return [dir, dir, parseDispatcher(), nothingLeftOut];
};
const PYTHON_SCRIPT_PLUGIN = 'python-script-plugin';
const DESKTOP_INCOMPATIBLE_PLUGIN = 'desktop-incompatible-plugin';
const TARGET_CLAUDE_CODE = 'claude-code' as const;
const TARGET_CLAUDE_CHAT = 'claude-chat' as const;

const scratch = tempDirTracker('compat-null-');
afterEach(scratch.cleanupAll);

describe('analyzeCompatibility', () => {
  it('produces no observations for a pure instruction plugin', async () => {
    const result = await analyzeCompatibility(...atFixture('pure-instruction-plugin'));
    expect(result.plugin).toBe('pure-instruction');
    expect(result.observations).toEqual([]);
    expect(result.evidence).toEqual([]);
    expect(result.verdicts).toEqual([]);
  });

  it('detects local-shell capability for python script plugin', async () => {
    const result = await analyzeCompatibility(...atFixture(PYTHON_SCRIPT_PLUGIN));
    expect(result.evidence.length).toBeGreaterThan(0);
    expect(result.observations.some(o => o.code === 'CAPABILITY_LOCAL_SHELL')).toBe(true);
  });

  it('detects local-shell capability for desktop-incompatible plugin (Bash in allowed-tools)', async () => {
    const result = await analyzeCompatibility(...atFixture(DESKTOP_INCOMPATIBLE_PLUGIN));
    expect(result.evidence.some(e => e.patternId === 'ALLOWED_TOOLS_LOCAL_SHELL')).toBe(true);
    expect(result.observations.some(o => o.code === 'CAPABILITY_LOCAL_SHELL')).toBe(true);
  });

  it('finds nothing in what is left out', async () => {
    const [dir, root, dispatcher] = atFixture(PYTHON_SCRIPT_PLUGIN);
    const result = await analyzeCompatibility(dir, root, dispatcher, (path) => path !== dir);
    expect(result.evidence).toEqual([]);
    expect(result.unchecked ?? []).toEqual([]);
  });

  it('detects HOOK_COMMAND_INVOKES_BINARY for hook-heavy plugin', async () => {
    const result = await analyzeCompatibility(...atFixture('hook-heavy-plugin'));
    expect(result.evidence.some(e => e.patternId === 'HOOK_COMMAND_INVOKES_BINARY')).toBe(true);
    expect(result.observations.some(o => o.code === 'CAPABILITY_LOCAL_SHELL')).toBe(true);
  });

  it('detects MCP_SERVER_COMMAND for an MCP plugin without surfacing local-shell capability', async () => {
    const result = await analyzeCompatibility(...atFixture('mcp-plugin'));
    expect(result.evidence.some(e => e.patternId === 'MCP_SERVER_COMMAND')).toBe(true);
    // MCP-only plugins shouldn't roll up to CAPABILITY_LOCAL_SHELL.
    expect(result.observations.some(o => o.code === 'CAPABILITY_LOCAL_SHELL')).toBe(false);
    // mcp-plugin fixture uses `command: node` — should roll up to CAPABILITY_EXTERNAL_CLI
    // so the plugin produces a meaningful verdict at the marketplace level.
    const externalCli = result.observations.find(o => o.code === 'CAPABILITY_EXTERNAL_CLI');
    expect(externalCli).toBeDefined();
    expect(externalCli?.payload).toEqual({ binary: 'node' });
  });

  it('detects SCRIPT_FILE_NODE for a node-bundled plugin', async () => {
    const result = await analyzeCompatibility(...atFixture('node-bundled-plugin'));
    expect(result.evidence.some(e => e.patternId === 'SCRIPT_FILE_NODE')).toBe(true);
  });

  it('includes the per-kind file counts', async () => {
    const result = await analyzeCompatibility(...atFixture(PYTHON_SCRIPT_PLUGIN));
    expect(result.fileCounts.totalFiles).toBeGreaterThan(0);
    expect(result.fileCounts.scriptFiles).toBeGreaterThan(0);
    expect(result.fileCounts.skillFiles).toBeGreaterThan(0);
  });

  it('throws for directory without plugin.json', async () => {
    const nonexistent = safePath.resolve(import.meta.dirname, 'fixtures', 'nonexistent');
    await expect(analyzeCompatibility(nonexistent, nonexistent, parseDispatcher(), nothingLeftOut))
      .rejects.toThrow();
  });

  it('blames the plugin for a plugin.json that is null', async () => {
    const plugin = scratch.create();
    plantFiles(plugin, { '.claude-plugin/plugin.json': 'null' });
    await expect(analyzeCompatibility(plugin, plugin, parseDispatcher(), nothingLeftOut)).rejects.toMatchObject({
      name: 'SyntaxError', message: '.claude-plugin/plugin.json holds null, not an object', path: safePath.join(plugin, '.claude-plugin/plugin.json'),
    });
  });

  it('names the marketplace.json above the plugin that is a directory', async () => {
    const root = scratch.create();
    plantFiles(root, { 'plug/.claude-plugin/plugin.json': '{ "name": "one" }', '.claude-plugin/marketplace.json/x': '' });
    await expect(analyzeCompatibility(safePath.join(root, 'plug'), root, parseDispatcher(), nothingLeftOut)).rejects.toMatchObject({ path: safePath.join(root, '.claude-plugin/marketplace.json') });
  });

  it.each(['hooks/hooks.json', '.mcp.json'])('calls a %s that is null unchecked, and goes on', async (name) => {
    const plugin = scratch.create();
    plantFiles(plugin, { '.claude-plugin/plugin.json': '{ "name": "one" }', [name]: 'null' });
    const { unchecked } = await analyzeCompatibility(plugin, plugin, parseDispatcher(), nothingLeftOut);
    expect(unchecked).toEqual([expect.objectContaining({ path: name, reason: expect.stringContaining('holds null, not an object') })]);
  });

  it('reads a plugin.json with a byte-order mark, and the targets of a marked marketplace.json above it', async () => {
    const root = scratch.create();
    const plugin = `${root}/plugins/one`;
    plantFiles(root, {
      '.claude-plugin/marketplace.json': '\uFEFF{ "name": "m", "defaults": { "targets": ["claude-code"] } }',
      'plugins/one/.claude-plugin/plugin.json': '\uFEFF{ "name": "one" }',
    });
    const result = await analyzeCompatibility(plugin, root, parseDispatcher(), nothingLeftOut);
    expect([result.plugin, result.declaredTargets]).toEqual(['one', [TARGET_CLAUDE_CODE]]);
  });

  describe('configTargets option', () => {
    it('flows configTargets through when plugin.json declares no targets (claude-code)', async () => {
      // python-script-plugin's plugin.json has no `targets` field and no marketplace.json,
      // so configTargets become the effective declared targets.
      const result = await analyzeCompatibility(
        ...atFixture(PYTHON_SCRIPT_PLUGIN),
        { configTargets: [TARGET_CLAUDE_CODE] },
      );
      expect(result.declaredTargets).toEqual([TARGET_CLAUDE_CODE]);

      // claude-code supports local shell, so no incompat/undeclared verdicts fire.
      const verdictCodes = result.verdicts.map(v => v.code);
      expect(verdictCodes).not.toContain('COMPAT_TARGET_UNDECLARED');
      expect(verdictCodes).not.toContain('COMPAT_TARGET_INCOMPATIBLE');
    });

    it('fires COMPAT_TARGET_INCOMPATIBLE when configTargets do not cover observed capability', async () => {
      // python-script-plugin uses local shell; claude-chat does not provide it.
      const result = await analyzeCompatibility(
        ...atFixture(PYTHON_SCRIPT_PLUGIN),
        { configTargets: [TARGET_CLAUDE_CHAT] },
      );
      expect(result.declaredTargets).toEqual([TARGET_CLAUDE_CHAT]);
      expect(result.verdicts.some(v => v.code === 'COMPAT_TARGET_INCOMPATIBLE')).toBe(true);
    });

    it('ignores configTargets when plugin.json declares targets (plugin wins)', async () => {
      // Build a throwaway plugin dir that explicitly declares targets in plugin.json.
      const tmpBase = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'compat-plugin-wins-'));
      const pluginDir = safePath.join(tmpBase, 'plugin');
      const claudeDir = safePath.join(pluginDir, '.claude-plugin');
      mkdirSyncReal(claudeDir, { recursive: true });
      fs.writeFileSync(
        safePath.join(claudeDir, 'plugin.json'),
        JSON.stringify({ name: 'plugin-wins', version: '1.0.0', targets: [TARGET_CLAUDE_CODE] }),
      );

      try {
        const withConfig = await analyzeCompatibility(pluginDir, pluginDir, parseDispatcher(), nothingLeftOut, { configTargets: [TARGET_CLAUDE_CHAT] });
        const withoutConfig = await analyzeCompatibility(pluginDir, pluginDir, parseDispatcher(), nothingLeftOut);
        // plugin.json targets win; configTargets is ignored.
        expect(withConfig.declaredTargets).toEqual(['claude-code']);
        expect(withConfig.declaredTargets).toEqual(withoutConfig.declaredTargets);
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it('is identity-equivalent to omitting options when no configTargets are passed', async () => {
      const withOpts = await analyzeCompatibility(
        ...atFixture(PYTHON_SCRIPT_PLUGIN),
        {},
      );
      const withoutOpts = await analyzeCompatibility(...atFixture(PYTHON_SCRIPT_PLUGIN));
      expect(withOpts.declaredTargets).toEqual(withoutOpts.declaredTargets);
      const cmp = (a: string, b: string) => a.localeCompare(b);
      expect(withOpts.verdicts.map(v => v.code).sort(cmp)).toEqual(
        withoutOpts.verdicts.map(v => v.code).sort(cmp),
      );
    });
  });
});
