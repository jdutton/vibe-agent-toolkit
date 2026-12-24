import * as fs from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { withSyncFsRefused } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { detectResourceFormat, enumerateSurfaces } from '../../src/validators/format-detection.js';
import type { ResourceFormat } from '../../src/validators/types.js';
import {
	createAmbiguousDirectory,
	createTestPlugin,
	setupTempDir,
} from '../test-helpers.js';

const SURFACE_TYPE_CLAUDE_PLUGIN = 'claude-plugin';
const MARKETPLACE_JSON = 'marketplace.json';
const STANDALONE_SKILL_FIXTURE = 'standalone-skill';
const SURFACE_TYPE_AGENT_SKILL = 'agent-skill';

/** The reason an `unknown` answer carries; any other answer carries none. */
function reasonOf(format: ResourceFormat): string | undefined {
	return format.type === 'unknown' ? format.reason : undefined;
}

describe('detectResourceFormat', () => {
	const { getTempDir } = setupTempDir('format-detection-test-');

	const TEST_PLUGIN_NAME = 'test-plugin';
	const TEST_MARKETPLACE_NAME = 'test-marketplace';
	const CLAUDE_PLUGIN_DIR = '.claude-plugin';

	describe('Plugin detection', () => {
		it('should detect a valid plugin directory', async () => {
			const tempDir = getTempDir();
			const pluginDir = createTestPlugin(tempDir, {
				id: 'test-plugin',
				name: 'Test Plugin',
				version: '1.0.0',
				description: 'Test description',
				skills: [],
			});

			const result = await detectResourceFormat(pluginDir);

			expect(result.type).toBe(SURFACE_TYPE_CLAUDE_PLUGIN);
			expect(result.path).toBe(pluginDir);
		});

		it('should detect directory without .claude-plugin as unknown', async () => {
			const tempDir = getTempDir();
			const emptyDir = safePath.join(tempDir, 'empty');
			mkdirSyncReal(emptyDir);

			const result = await detectResourceFormat(emptyDir);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(emptyDir);
			expect(reasonOf(result)).toContain('no .claude-plugin');
		});
	});

	describe('Marketplace detection', () => {
		it('should detect a valid marketplace directory', async () => {
			const tempDir = getTempDir();
			const marketplaceDir = safePath.join(tempDir, TEST_MARKETPLACE_NAME);
			const claudePluginDir = safePath.join(marketplaceDir, CLAUDE_PLUGIN_DIR);
			mkdirSyncReal(claudePluginDir, { recursive: true });

			const marketplaceData = {
				id: TEST_MARKETPLACE_NAME,
				name: 'Test Marketplace',
				version: '1.0.0',
				description: 'Test marketplace',
				plugins: [],
			};
			fs.writeFileSync(
				safePath.join(claudePluginDir, MARKETPLACE_JSON),
				JSON.stringify(marketplaceData, null, 2),
			);

			const result = await detectResourceFormat(marketplaceDir);

			expect(result.type).toBe('marketplace');
			expect(result.path).toBe(marketplaceDir);
		});
	});

	describe('Ambiguous detection', () => {
		it('should detect co-located plugin as marketplace (valid pattern)', async () => {
			const tempDir = getTempDir();
			const colocatedDir = safePath.join(tempDir, 'colocated-marketplace');
			const claudePluginDir = safePath.join(colocatedDir, CLAUDE_PLUGIN_DIR);
			mkdirSyncReal(claudePluginDir, { recursive: true });

			// Create plugin.json
			const pluginData = {
				name: TEST_PLUGIN_NAME,
				description: 'A test plugin',
				version: '1.0.0',
			};
			fs.writeFileSync(
				safePath.join(claudePluginDir, 'plugin.json'),
				JSON.stringify(pluginData, null, 2),
			);

			// Create marketplace.json with co-located plugin (source: "./")
			const marketplaceData = {
				name: TEST_MARKETPLACE_NAME,
				owner: { name: 'Test' },
				metadata: { description: 'Test', version: '1.0.0' },
				plugins: [
					{
						name: TEST_PLUGIN_NAME,
						description: 'A test plugin',
						source: './', // Co-located plugin
					},
				],
			};
			fs.writeFileSync(
				safePath.join(claudePluginDir, MARKETPLACE_JSON),
				JSON.stringify(marketplaceData, null, 2),
			);

			const result = await detectResourceFormat(colocatedDir);

			expect(result.type).toBe('marketplace');
			expect(result.path).toBe(colocatedDir);
		});

		it('should return unknown when directory has both plugin.json and marketplace.json (not co-located)', async () => {
			const tempDir = getTempDir();
			const ambiguousDir = createAmbiguousDirectory(
				tempDir,
				{ id: 'test' },
				{ id: 'test' },
			);


			const result = await detectResourceFormat(ambiguousDir);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(ambiguousDir);
			expect(reasonOf(result)).toContain('both plugin.json and marketplace.json');
		});

		// The co-located check reads marketplace.json. When that read or parse fails
		// the answer used to fall through to the generic "ambiguous" reason, so a
		// marketplace.json that is not JSON — or one the OS refused — was reported
		// as a LAYOUT problem, sending the author to restructure a directory that
		// only needed one file fixed.
		it('names the marketplace.json failure in the reason when it cannot be read to check co-location', async () => {
			const tempDir = getTempDir();
			const ambiguousDir = createAmbiguousDirectory(tempDir, { id: 'test' }, { id: 'test' }, 'broken-marketplace');
			const marketplaceJson = safePath.join(ambiguousDir, CLAUDE_PLUGIN_DIR, MARKETPLACE_JSON);
			fs.writeFileSync(marketplaceJson, '{ not json');

			const notJson = await detectResourceFormat(ambiguousDir);
			expect(notJson.type).toBe('unknown');
			expect(reasonOf(notJson)).toMatch(/marketplace\.json could not be read.*JSON/);

			fs.writeFileSync(marketplaceJson, '{}');
			const refused = await withSyncFsRefused('openSync', marketplaceJson, 'EACCES', () =>
				detectResourceFormat(ambiguousDir),
			);
			expect(refused.type).toBe('unknown');
			expect(reasonOf(refused)).toMatch(/marketplace\.json could not be read.*EACCES/);
		});
	});

	describe('Registry detection', () => {
		it('should detect installed_plugins.json as installed-plugins-registry', async () => {
			const tempDir = getTempDir();
			const registryPath = safePath.join(tempDir, 'installed_plugins.json');
			fs.writeFileSync(registryPath, JSON.stringify({ plugins: [] }, null, 2));

			const result = await detectResourceFormat(registryPath);

			expect(result.type).toBe('installed-plugins-registry');
			expect(result.path).toBe(registryPath);
			if (result.type === 'installed-plugins-registry') {
				expect(result.filename).toBe('installed_plugins.json');
			}
		});

		it('should detect known_marketplaces.json as known-marketplaces-registry', async () => {
			const tempDir = getTempDir();
			const registryPath = safePath.join(tempDir, 'known_marketplaces.json');
			fs.writeFileSync(
				registryPath,
				JSON.stringify({ marketplaces: [] }, null, 2),
			);

			const result = await detectResourceFormat(registryPath);

			expect(result.type).toBe('known-marketplaces-registry');
			expect(result.path).toBe(registryPath);
			if (result.type === 'known-marketplaces-registry') {
				expect(result.filename).toBe('known_marketplaces.json');
			}
		});

		it('should return unknown for JSON file that is not a recognized registry', async () => {
			const tempDir = getTempDir();
			const jsonPath = safePath.join(tempDir, 'random.json');
			fs.writeFileSync(jsonPath, JSON.stringify({ foo: 'bar' }, null, 2));

			const result = await detectResourceFormat(jsonPath);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(jsonPath);
			expect(reasonOf(result)).toContain('not a recognized registry');
		});

		it('should return unknown for file without .json extension', async () => {
			const tempDir = getTempDir();
			const txtPath = safePath.join(tempDir, 'installed_plugins.txt');
			fs.writeFileSync(txtPath, 'not json');

			const result = await detectResourceFormat(txtPath);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(txtPath);
			expect(reasonOf(result)).toContain('Not a JSON file');
		});

		it('should be case-sensitive for registry filenames', async () => {
			const tempDir = getTempDir();
			const registryPath = safePath.join(tempDir, 'Installed_Plugins.json');
			fs.writeFileSync(registryPath, JSON.stringify({ plugins: [] }, null, 2));

			const result = await detectResourceFormat(registryPath);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(registryPath);
			expect(reasonOf(result)).toContain('not a recognized registry');
		});
	});

	describe('Error handling', () => {
		it('should return unknown for non-existent path', async () => {
			const nonExistentPath = safePath.join(getTempDir(), 'does-not-exist');

			const result = await detectResourceFormat(nonExistentPath);

			expect(result.type).toBe('unknown');
			expect(result.path).toBe(nonExistentPath);
			expect(reasonOf(result)).toContain('does not exist');
		});

		it('should handle permission errors gracefully', async (ctx) => {
			// This test is platform-specific and may not work on all systems
			// Skipping on Windows where permission errors are harder to simulate
			if (process.platform === 'win32') {
				ctx.skip();
			}

			const tempDir = getTempDir();
			const restrictedDir = safePath.join(tempDir, 'restricted');
			mkdirSyncReal(restrictedDir);
			fs.chmodSync(restrictedDir, 0o000);

			try {
				const result = await detectResourceFormat(restrictedDir);

				expect(result.type).toBe('unknown');
				expect(result.path).toBe(restrictedDir);
				expect(reasonOf(result)).toBeDefined();
			} finally {
				// Restore permissions for cleanup
				fs.chmodSync(restrictedDir, 0o755);
			}
		});
	});
});

describe('enumerateSurfaces', () => {
	const { getTempDir } = setupTempDir('enumerate-surfaces-test-');
	const fixturesBase = safePath.join(
		import.meta.dirname,
		'..',
		'fixtures',
		'packaging-shapes',
	);

	it('returns a single agent-skill surface for a standalone skill', async () => {
		const dir = safePath.join(fixturesBase, STANDALONE_SKILL_FIXTURE);
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0]).toEqual({
			type: SURFACE_TYPE_AGENT_SKILL,
			path: safePath.join(dir, 'SKILL.md'),
		});
	});

	it('returns both agent-skill and claude-plugin for a skill-claude-plugin', async () => {
		const dir = safePath.join(fixturesBase, 'skill-claude-plugin-matching');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(2);
		expect(surfaces).toContainEqual({
			type: SURFACE_TYPE_AGENT_SKILL,
			path: safePath.join(dir, 'SKILL.md'),
		});
		expect(surfaces).toContainEqual({ type: SURFACE_TYPE_CLAUDE_PLUGIN, path: dir });
	});

	it('returns only claude-plugin for a canonical plugin layout (no root SKILL.md)', async () => {
		const dir = safePath.join(fixturesBase, 'canonical-plugin');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0]).toEqual({ type: SURFACE_TYPE_CLAUDE_PLUGIN, path: dir });
	});

	it('returns only marketplace when only marketplace.json is present', async () => {
		const dir = safePath.join(fixturesBase, 'marketplace-only');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0]).toEqual({ type: 'marketplace', path: dir });
	});

	it('returns an empty array for an empty directory', async () => {
		const dir = safePath.join(fixturesBase, 'empty-dir');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toEqual([]);
	});

	it('returns an empty array for a nonexistent path', async () => {
		const dir = safePath.join(fixturesBase, 'does-not-exist');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toEqual([]);
	});

	it('returns an empty array for a file (not a directory)', async () => {
		const file = safePath.join(fixturesBase, STANDALONE_SKILL_FIXTURE, 'SKILL.md');
		const surfaces = await enumerateSurfaces(file);
		expect(surfaces).toEqual([]);
	});

	// `[]` is the answer for "nothing here". A directory the OS refused to stat
	// used to get the same answer, so `vat audit` over a tree with one unreadable
	// entry reported it as having no surfaces at all — and exited 0.
	it('rejects when the path is refused rather than reporting no surfaces', async () => {
		const dir = safePath.join(fixturesBase, STANDALONE_SKILL_FIXTURE);
		await withSyncFsRefused('statSync', dir, 'EACCES', async () => {
			await expect(enumerateSurfaces(dir)).rejects.toThrow(/EACCES/);
		});
	});

	it('treats a marketplace.json that is not JSON as not co-located, and rejects one that is refused', async () => {
		const dir = createAmbiguousDirectory(getTempDir(), { id: 'p' }, { plugins: [{ source: './' }] }, 'colocated');
		const marketplaceJson = safePath.join(dir, '.claude-plugin', MARKETPLACE_JSON);
		expect((await enumerateSurfaces(dir)).map((s) => s.type)).toEqual(['marketplace']);

		fs.writeFileSync(marketplaceJson, '{ not json');
		// Not co-located → the plugin surface is NOT collapsed into the marketplace.
		expect((await enumerateSurfaces(dir)).map((s) => s.type)).toEqual([SURFACE_TYPE_CLAUDE_PLUGIN, 'marketplace']);

		await withSyncFsRefused('openSync', marketplaceJson, 'EACCES', async () => {
			await expect(enumerateSurfaces(dir)).rejects.toThrow(/EACCES/);
		});
	});

	it('reads a marketplace.json with a byte-order mark, which Claude loads, as co-located', async () => {
		const dir = createAmbiguousDirectory(getTempDir(), { id: 'p' }, { plugins: [{ source: './' }] }, 'marked-marketplace');
		const marketplaceJson = safePath.join(dir, '.claude-plugin', MARKETPLACE_JSON);
		fs.writeFileSync(marketplaceJson, `\uFEFF${fs.readFileSync(marketplaceJson, 'utf-8')}`);

		expect((await enumerateSurfaces(dir)).map((s) => s.type)).toEqual(['marketplace']);
		expect((await detectResourceFormat(dir)).type).toBe('marketplace');
	});

	it('treats a marketplace.json holding null as not co-located', async () => {
		const dir = createAmbiguousDirectory(getTempDir(), { id: 'p' }, { plugins: [] }, 'null-marketplace');
		fs.writeFileSync(safePath.join(dir, '.claude-plugin', MARKETPLACE_JSON), 'null');

		expect((await enumerateSurfaces(dir)).map((s) => s.type)).toEqual([SURFACE_TYPE_CLAUDE_PLUGIN, 'marketplace']);
		expect(reasonOf(await detectResourceFormat(dir))).not.toContain('Cannot read properties');
	});

	it.each([
		['enumerateSurfaces', enumerateSurfaces],
		['detectResourceFormat', detectResourceFormat],
	] as const)('%s reads marketplace.json once, and no other file', async (_name, detect) => {
		const dir = createAmbiguousDirectory(getTempDir(), { id: 'p' }, { plugins: [{ source: './' }] }, 'read-once');
		const before = readWorkCounters()['io.fs.readBytes'];

		await detect(dir);

		const { size } = fs.statSync(safePath.join(dir, '.claude-plugin', 'marketplace.json'));
		expect(readWorkCounters()['io.fs.readBytes'] - before).toBe(size);
	});

	it('collapses co-located plugin+marketplace to a single marketplace surface', async () => {
		// Mirrors detectResourceFormat's co-located collapse — a marketplace that
		// declares `source: "./"` for its plugin SHOULD NOT produce a parallel
		// claude-plugin surface.
		const dir = safePath.join(fixturesBase, 'colocated-plugin-marketplace');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0]).toEqual({ type: 'marketplace', path: dir });
	});

	it('returns all three surfaces in enumerator-stable order when none collapse', async () => {
		// Non-co-located marketplace + plugin + SKILL.md: audit is expected to
		// emit three independent results; this test documents the ordering
		// contract (skill, plugin, marketplace).
		const dir = safePath.join(fixturesBase, 'three-surface');
		const surfaces = await enumerateSurfaces(dir);
		expect(surfaces).toHaveLength(3);
		expect(surfaces.map((s) => s.type)).toEqual([
			SURFACE_TYPE_AGENT_SKILL,
			SURFACE_TYPE_CLAUDE_PLUGIN,
			'marketplace',
		]);
	});
});
