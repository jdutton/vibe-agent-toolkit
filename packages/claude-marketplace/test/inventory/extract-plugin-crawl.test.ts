import type * as Fs from 'node:fs';
import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { extractClaudePluginInventory } from '../../src/inventory/extract-plugin.js';
import { NO_GIT_TRACKER } from '../../src/inventory/extract-skill.js';
import type { ClaudePluginInventory } from '../../src/inventory/types.js';

/**
 * Every directory `readdir` was asked for, in call order — one entry per call, so a
 * directory read twice appears twice. Counts, not a set: the defect this file exists to
 * catch is a *repeat* of a read that already happened, which a set cannot see.
 *
 * The module is replaced, `default` included, since that is the binding the io module reads it by.
 */
const readdirCalls = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async importOriginal => {
	const actual = await importOriginal<typeof Fs>();
	const readdir = (...args: Parameters<typeof actual.promises.readdir>): unknown => {
		readdirCalls.push(String(args[0]));
		return actual.promises.readdir(...args);
	};
	const counted = { ...actual, promises: { ...actual.promises, readdir } };
	return { ...counted, default: counted };
});

const SKILL_MD = 'SKILL.md';
const PLUGIN_JSON = 'plugin.json';
const CLAUDE_PLUGIN_DIR = '.claude-plugin';

function skillMd(name: string): string {
	return `---\nname: ${name}\ndescription: ${name} skill, used by the crawl-redundancy fixture.\n---\n\n# ${name}\n`;
}

function writeAt(dir: string, file: string, content: string): void {
	mkdirSyncReal(dir, { recursive: true });
	writeFileSync(safePath.join(dir, file), content);
}

/**
 * A plugin whose tree can tell "listed once" apart from "listed twice".
 *
 * Skill discovery lists `skills/`, component discovery walks `commands/` and `agents/`, and the
 * whole-tree crawl behind `unexpected` meets all three again; the rest is reached by the crawl
 * alone, at four depths, holding both filenames it looks for. Returns every directory.
 */
function buildFixture(root: string): string[] {
	const claudePluginDir = safePath.join(root, CLAUDE_PLUGIN_DIR);
	const alpha = safePath.join(root, 'skills', 'alpha');
	const beta = safePath.join(root, 'skills', 'beta');
	const docs = safePath.join(root, 'docs');
	const nested = safePath.join(docs, 'nested');
	const nestedManifestDir = safePath.join(nested, CLAUDE_PLUGIN_DIR);

	writeAt(claudePluginDir, PLUGIN_JSON, JSON.stringify({ name: 'crawl-fixture', version: '1.0.0' }));
	writeAt(alpha, SKILL_MD, skillMd('alpha'));
	writeAt(beta, SKILL_MD, skillMd('beta'));
	writeAt(safePath.join(root, 'commands'), 'foo.md', '# foo\n');
	writeAt(safePath.join(root, 'agents', 'team'), 'bar.md', '# bar\n');
	writeAt(nested, SKILL_MD, skillMd('stray'));
	writeAt(nestedManifestDir, PLUGIN_JSON, JSON.stringify({ name: 'stray-nested' }));

	const listedByDiscovery = ['skills', 'commands', 'agents', 'agents/team'].map(dir => safePath.join(root, dir));
	return [root, claudePluginDir, alpha, beta, docs, nested, nestedManifestDir, ...listedByDiscovery];
}

/**
 * The tracker-less walk, said out loud.
 *
 * These fixtures have no git repository behind them, so no tracker could
 * answer for them and none of these assertions is about gitignore. Naming the
 * choice is the point: the extractors REQUIRE a source precisely so a suite
 * cannot land in the tracker-less state by leaving an argument off, which is how
 * the walker/closure divergence stayed invisible for three commits.
 */
describe('extractClaudePluginInventory whole-tree crawl', () => {
	const suite = setupAsyncTempDirSuite('extract-plugin-crawl');
	let root = '';
	let directories: string[] = [];
	let inventory: ClaudePluginInventory;

	beforeAll(suite.beforeAll);
	afterAll(suite.afterAll);

	beforeEach(async () => {
		await suite.beforeEach();
		root = safePath.join(suite.getTempDir(), 'plugin');
		directories = buildFixture(root);
		readdirCalls.length = 0;
		inventory = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });
	});

	it('lists every directory of the plugin exactly once', () => {
		const counts = directories.map(dir => ({
			dir: safePath.relative(root, dir) || '.',
			reads: readdirCalls.filter(seen => seen === dir).length,
		}));

		expect(counts).toEqual(directories.map(dir => ({
			dir: safePath.relative(root, dir) || '.',
			reads: 1,
		})));
	});

	it('still reports the stray SKILL.md as an unexpected skill manifest', () => {
		expect(inventory.unexpected.skillManifests).toEqual([
			safePath.join(root, 'docs', 'nested', SKILL_MD),
		]);
	});

	it('still reports the stray nested plugin.json as an unexpected plugin manifest', () => {
		expect(inventory.unexpected.pluginManifests).toEqual([
			safePath.join(root, 'docs', 'nested', CLAUDE_PLUGIN_DIR, PLUGIN_JSON),
		]);
	});

	it('discovers both declared skills and the command', () => {
		expect(inventory.discovered.skills.map(s => s.manifest.name)).toEqual(['alpha', 'beta']);
		expect(inventory.discovered.commands).toHaveLength(1);
		expect(inventory.discovered.agents.map(a => a.manifestPath)).toEqual(['./agents/team/bar.md']);
	});
});
