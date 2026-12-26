import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { extractClaudePluginInventory } from '../../src/inventory/extract-plugin.js';
import { NO_GIT_TRACKER } from '../../src/inventory/extract-skill.js';

const FIXTURE_BASE = safePath.resolve(__dirname, '../fixtures/inventory-plugin');
const SKILL_CLAUDE_PLUGIN_FIXTURE = 'skill-claude-plugin';
const MALFORMED_ASSETS_FIXTURE = 'malformed-assets';
const CLAUDE_PLUGIN_DIR = '.claude-plugin';
const PLUGIN_JSON = 'plugin.json';

/** Create a plugin root with .claude-plugin/plugin.json containing the given content. */
function makePluginWithManifest(root: string, content: string): string {
	const dir = safePath.join(root, CLAUDE_PLUGIN_DIR);
	mkdirSyncReal(dir, { recursive: true });
	writeFileSync(safePath.join(dir, PLUGIN_JSON), content);
	return root;
}

/**
 * Extract a plugin whose manifest fails `ClaudePluginSchema`, and return the two
 * things every such case asserts about.
 *
 * The cases differ only in the raw manifest: the extractor's fallback is a
 * `typeof x === 'string'` test per field, so the axis worth varying is which
 * fields happen to be strings. Shared rather than repeated because with the
 * manifest inline the two bodies were byte-identical apart from that literal.
 *
 * @param tempDir - The suite's temp root
 * @param fixtureName - A directory name under it, unique per case
 * @param manifest - The raw manifest to write
 * @returns The schema error, if one was recorded, and the manifest that survived
 */
async function afterSchemaFailure(
	tempDir: string,
	fixtureName: string,
	manifest: unknown,
): Promise<{
	schemaErr: { path: string; message: string } | undefined;
	manifest: Awaited<ReturnType<typeof extractClaudePluginInventory>>['manifest'];
}> {
	const root = makePluginWithManifest(
		safePath.join(tempDir, fixtureName),
		JSON.stringify(manifest),
	);
	const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });
	return {
		schemaErr: inv.parseErrors.find(e => e.message.includes('schema validation failed')),
		manifest: inv.manifest,
	};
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
describe('extractClaudePluginInventory', () => {
	describe('canonical fixture', () => {
		it('returns correct kind, vendor, shape', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.kind).toBe('plugin');
			expect(inv.vendor).toBe('claude-code');
			expect(inv.shape).toBe('claude-plugin');
		});

		it('populates manifest from plugin.json', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.manifest.name).toBe('canonical');
			expect(inv.manifest.version).toBe('1.0.0');
		});

		it('builds declared.skills as a 1-element array with correct ref', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(Array.isArray(inv.declared.skills)).toBe(true);
			expect(inv.declared.skills).toHaveLength(1);
			const skills = inv.declared.skills ?? [];
			const ref = skills[0];
			expect(ref?.manifestPath).toBe('./skills/foo');
			expect(ref?.exists).toBe(true);
		});

		it('returns null for undeclared component fields', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.commands).toBeNull();
			expect(inv.declared.agents).toBeNull();
			expect(inv.declared.hooks).toBeNull();
			expect(inv.declared.mcpServers).toBeNull();
			expect(inv.declared.lspServers).toBeNull();
		});

		it('discovers the foo skill', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.discovered.skills).toHaveLength(1);
			const firstSkill = inv.discovered.skills[0];
			expect(firstSkill?.manifest.name).toBe('foo');
		});

		it('has no parse errors', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'canonical'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.parseErrors).toEqual([]);
		});
	});

	describe('skill-claude-plugin fixture', () => {
		it('detects skill-claude-plugin shape', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, SKILL_CLAUDE_PLUGIN_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.shape).toBe(SKILL_CLAUDE_PLUGIN_FIXTURE);
		});

		it('includes root SKILL.md in discovered.skills', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, SKILL_CLAUDE_PLUGIN_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.discovered.skills.length).toBeGreaterThanOrEqual(1);
			const rootSkillPath = safePath.join(FIXTURE_BASE, SKILL_CLAUDE_PLUGIN_FIXTURE, 'SKILL.md');
			expect(inv.discovered.skills.some(s => s.path === rootSkillPath)).toBe(true);
		});

		it('returns null for declared.skills when manifest has no skills key', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, SKILL_CLAUDE_PLUGIN_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.skills).toBeNull();
		});
	});

	describe('tri-state fixture', () => {
		it('returns [] for explicit empty array (skills: [])', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'tri-state'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.skills).toEqual([]);
		});

		it('returns 1-element array for string path (commands: "./commands/cmd1.md")', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'tri-state'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(Array.isArray(inv.declared.commands)).toBe(true);
			expect(inv.declared.commands).toHaveLength(1);
			const commands = inv.declared.commands ?? [];
			const ref = commands[0];
			expect(ref?.manifestPath).toBe('./commands/cmd1.md');
			expect(ref?.exists).toBe(true);
		});

		it('returns null for absent agents field', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'tri-state'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.agents).toBeNull();
		});
	});

	describe('unexpected fixture', () => {
		it('reports unexpected skillManifests for SKILL.md outside skills/<name>/', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'unexpected'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			const extraPath = safePath.join(FIXTURE_BASE, 'unexpected', 'extra', 'SKILL.md');
			expect(inv.unexpected.skillManifests).toContain(extraPath);
		});

		it('reports unexpected pluginManifests for nested .claude-plugin/plugin.json', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'unexpected'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			const nestedPath = safePath.join(FIXTURE_BASE, 'unexpected', 'nested', CLAUDE_PLUGIN_DIR, PLUGIN_JSON);
			expect(inv.unexpected.pluginManifests).toContain(nestedPath);
		});
	});

	describe('missing plugin path edge case', () => {
		it('returns inventory with empty manifest and a parse error for non-existent path', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, 'does-not-exist'), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.kind).toBe('plugin');
			expect(inv.manifest).toEqual({});
			expect(inv.declared.skills).toBeNull();
			expect(inv.parseErrors.length).toBeGreaterThanOrEqual(1);
		});
	});

	describe('malformed-assets fixture (hooks.json + .mcp.json parse errors)', () => {
		it('populates parseErrors for malformed hooks/hooks.json', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			const hooksPath = safePath.join(FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE, 'hooks', 'hooks.json');
			const hookErr = inv.parseErrors.find(e => e.path === hooksPath);
			expect(hookErr).toBeDefined();
			expect(hookErr?.message).toContain('hooks/hooks.json is not valid JSON');
		});

		it('populates parseErrors for malformed .mcp.json', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			const mcpPath = safePath.join(FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE, '.mcp.json');
			const mcpErr = inv.parseErrors.find(e => e.path === mcpPath);
			expect(mcpErr).toBeDefined();
			expect(mcpErr?.message).toContain('.mcp.json is not valid JSON');
		});

		it('has no parse errors from plugin.json (which is valid)', async () => {
			const inv = await extractClaudePluginInventory(safePath.join(FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE), { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			const pluginJsonPath = safePath.join(
				FIXTURE_BASE, MALFORMED_ASSETS_FIXTURE, CLAUDE_PLUGIN_DIR, PLUGIN_JSON,
			);
			const pluginJsonErr = inv.parseErrors.find(e => e.path === pluginJsonPath);
			expect(pluginJsonErr).toBeUndefined();
		});
	});

	describe('synthetic-fixture edge cases', () => {
		let tempDir = '';

		beforeAll(() => {
			tempDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-plugin-test-'));
		});

		afterAll(() => {
			rmSync(tempDir, { recursive: true, force: true });
		});

		it('returns empty manifest when plugin dir has no plugin.json (and no SKILL.md)', async () => {
			const root = safePath.join(tempDir, 'no-manifest');
			mkdirSyncReal(root, { recursive: true });

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.shape).toBe('claude-plugin');
			expect(inv.manifest).toEqual({});
			expect(inv.declared.skills).toBeNull();
			expect(inv.parseErrors).toEqual([]);
		});

		it('records JSON parse error when plugin.json is malformed', async () => {
			const root = makePluginWithManifest(safePath.join(tempDir, 'bad-json'), '{ not valid');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.parseErrors.length).toBeGreaterThanOrEqual(1);
			expect(inv.parseErrors[0]?.path).toContain('plugin.json');
		});

		it('reads a plugin.json with a byte-order mark, which Claude loads', async () => {
			const root = makePluginWithManifest(safePath.join(tempDir, 'marked-manifest'), '\uFEFF{"name":"p"}');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.parseErrors).toEqual([]);
			expect(inv.manifest.name).toBe('p');
		});

		it('names the encoding of a hooks.json with a byte-order mark, which Claude does not load', async () => {
			const root = makePluginWithManifest(safePath.join(tempDir, 'marked-hooks'), '{"name":"p"}');
			const file = safePath.join(root, 'hooks', 'hooks.json');
			mkdirSyncReal(safePath.join(root, 'hooks'), { recursive: true });
			writeFileSync(file, '\uFEFF{"hooks":{}}');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.parseErrors).toEqual([{ path: file, message: expect.stringContaining('it is written as UTF-8 with a byte-order mark, which Claude does not load') }]);
		});

		it('records a plugin.json that is null as one of the wrong shape', async () => {
			const root = makePluginWithManifest(safePath.join(tempDir, 'null-manifest'), 'null');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.manifest).toEqual({});
			expect(inv.parseErrors.map(({ message }) => message)).toEqual([expect.stringContaining('schema validation failed')]);
		});

		it('declares nothing of a plugin.json, or a field of one, of the wrong type, and says it is of the wrong shape', async () => {
			for (const [name, manifest] of [['list', [{ skills: './s' }]], ['number', 7], ['fields', { name: 'p', skills: { a: './s' }, commands: 7, hooks: 7, agents: null }]] as const) {
				const root = makePluginWithManifest(safePath.join(tempDir, `wrong-${name}`), JSON.stringify(manifest));

				const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

				expect(inv.parseErrors.map(({ message }) => message)).toEqual([expect.stringContaining('schema validation failed')]);
				expect(Object.values(inv.declared).flat().filter((ref) => ref !== null)).toEqual([]);
			}
		});

		it('records schema validation error and falls back to raw fields', async () => {
			// `name` is required to be a string — make it a number.
			// Other fields (version, description) are also numbers to exercise the typeof guards.
			const { schemaErr, manifest } = await afterSchemaFailure(tempDir, 'schema-fail', {
				name: 42,
				version: 7,
				description: false,
			});

			expect(schemaErr).toBeDefined();
			// None of the typeof-string checks pass, so manifest stays empty.
			expect(manifest).toEqual({});
		});

		it('records schema validation error but keeps string fields from raw manifest', async () => {
			// `ClaudePluginSchema` requires `name: string`, so a numeric `name` fails the
			// parse — but `version` and `description` are strings here, which is what the
			// typeof-string fallback is supposed to keep.
			const { schemaErr, manifest } = await afterSchemaFailure(
				tempDir,
				'schema-fail-keep-strings',
				{ name: 0, version: '1.0.0', description: 'desc' },
			);

			expect(schemaErr).toBeDefined();
			expect(manifest.version).toBe('1.0.0');
			expect(manifest.description).toBe('desc');
		});

		it('normalizes commands: null treated as explicit empty array', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'commands-null'),
				JSON.stringify({ name: 'p', commands: null }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.commands).toEqual([]);
		});

		it('normalizes hooks: string entry produces single-element list', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'hooks-string'),
				JSON.stringify({ name: 'p', hooks: './hooks/hook.json' }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.hooks).toHaveLength(1);
			expect(inv.declared.hooks?.[0]?.manifestPath).toBe('./hooks/hook.json');
		});

		it('normalizes hooks: empty array stays empty', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'hooks-empty'),
				JSON.stringify({ name: 'p', hooks: [] }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.hooks).toEqual([]);
		});

		it('normalizes hooks: array of strings produces refs for each', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'hooks-array'),
				JSON.stringify({ name: 'p', hooks: ['./a.json', './b.json'] }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.hooks).toHaveLength(2);
		});

		it('normalizes hooks: inline object becomes single ref with inline payload', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'hooks-inline'),
				JSON.stringify({ name: 'p', hooks: { PreToolUse: [{ matcher: '*' }] } }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.hooks).toHaveLength(1);
			const ref = inv.declared.hooks?.[0];
			expect(ref?.manifestPath).toBe('');
			expect(ref?.exists).toBe(false);
			expect((ref as { inline?: unknown })?.inline).toEqual({ PreToolUse: [{ matcher: '*' }] });
		});

		it('normalizes mcpServers: inline object becomes single ref with inline payload', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'mcp-inline'),
				JSON.stringify({ name: 'p', mcpServers: { someServer: { command: 'foo' } } }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.mcpServers).toHaveLength(1);
			const ref = inv.declared.mcpServers?.[0];
			expect((ref as { inline?: unknown })?.inline).toEqual({ someServer: { command: 'foo' } });
		});

		it('normalizes hooks: number value produces empty list (fallthrough branch)', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'hooks-number'),
				JSON.stringify({ name: 'p', hooks: 42 }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.declared.hooks).toEqual([]);
		});

		it('skips a non-directory `skills` entry without throwing', async () => {
			// Make `skills` a regular file (not a directory) so readdir throws.
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'skills-file'),
				JSON.stringify({ name: 'p' }),
			);
			writeFileSync(safePath.join(root, 'skills'), 'not a directory');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.discovered.skills).toEqual([]);
		});

		it('discovers commands recursively (walks subdirectories)', async () => {
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'nested-commands'),
				JSON.stringify({ name: 'p' }),
			);
			const subDir = safePath.join(root, 'commands', 'sub');
			mkdirSyncReal(subDir, { recursive: true });
			writeFileSync(safePath.join(root, 'commands', 'top.md'), '# top');
			writeFileSync(safePath.join(subDir, 'nested.md'), '# nested');

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.discovered.commands).toHaveLength(2);
			const paths = inv.discovered.commands
				.map(c => c.manifestPath)
				.sort((a, b) => a.localeCompare(b));
			expect(paths[0]).toBe('./commands/sub/nested.md');
			expect(paths[1]).toBe('./commands/top.md');
		});

		it('handles non-existent commands subdirectory in walker via crawlForPattern', async () => {
			// Create a plugin with .claude-plugin nested but no commands dir; ensures crawlForPattern
			// silently handles missing subdirectories (covered indirectly via walkComponentDir's
			// catch when a subdirectory disappears under it).
			const root = makePluginWithManifest(
				safePath.join(tempDir, 'no-components'),
				JSON.stringify({ name: 'p' }),
			);

			const inv = await extractClaudePluginInventory(root, { gitTrackerSource: NO_GIT_TRACKER, purpose: 'operatorPath' });

			expect(inv.discovered.commands).toEqual([]);
			expect(inv.discovered.agents).toEqual([]);
			expect(inv.unexpected.skillManifests).toEqual([]);
		});
	});
});

/**
 * The projection-backed membership lane failing, and what the plugin extractor
 * is allowed to do about it.
 *
 * `discoverSkills` used to hold a **bare** `catch { population = undefined; }`
 * here, and that one line converted a hard failure into an invisible one: the
 * store write throwing (which it did on every root shipping a binary file) left
 * `vat inventory` exiting 0 with an empty cache, having paid the projection AND
 * the walk. `cli/src/utils/projection-store.ts` states the standard this
 * violates in its own header — *an opted-in cache that quietly does nothing is
 * worse than no cache* — so a failure on this lane must be observable.
 *
 * It must also stay a *degradation*: `extractClaudePluginInventory` files an
 * unreadable path as a parseErrors[] row (a failing device throws), and `audit.ts`
 * relies on that (its `pluginInventoryAt` docstring records the incident where
 * one unreadable file aborted a whole audit with exit code 2). So both halves
 * are asserted: it says so, and it carries on.
 */
/**
 * A plugin with one skill, so the extractor actually reaches its population
 * source — it asks for one only when discovery found a `SKILL.md`.
 *
 * @param root - The plugin root to create
 * @returns That same root
 */
function pluginWithOneSkill(root: string): string {
	makePluginWithManifest(root, JSON.stringify({ name: 'p' }));
	const skillDir = safePath.join(root, 'skills', 'alpha');
	mkdirSyncReal(skillDir, { recursive: true });
	writeFileSync(
		safePath.join(skillDir, 'SKILL.md'),
		'---\nname: alpha\ndescription: A skill the population source is asked about.\n---\n\n# Alpha\n',
	);
	return root;
}

describe('a shared population source that throws', () => {
	let tempDir: string;
	let warnings: string[];
	let warnSpy: MockInstance<typeof console.warn>;

	beforeAll(() => {
		tempDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-inv-population-failure-'));
	});

	afterAll(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	beforeEach(() => {
		warnings = [];
		warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
			warnings.push(args.map(arg => String(arg)).join(' '));
		});
	});

	afterEach(() => {
		warnSpy.mockRestore();
	});

	it('reports the failure rather than swallowing it', async () => {
		const root = pluginWithOneSkill(safePath.join(tempDir, 'reported'));

		await extractClaudePluginInventory(root, {
			gitTrackerSource: NO_GIT_TRACKER,
			purpose: 'operatorPath',
			sharedPopulation: () => {
				throw new Error('blob_conditions carries a row for content key "x"');
			},
		});

		expect(warnings).toHaveLength(1);
		// The cause has to survive: "the projection lane failed" without the
		// reason is the same dead end as silence, one step further along.
		expect(warnings[0]).toContain('blob_conditions carries a row for content key "x"');
		expect(warnings[0]).toContain(root);
	});

	it('still returns a usable inventory, degraded to the link walk', async () => {
		const root = pluginWithOneSkill(safePath.join(tempDir, 'degraded'));

		const inv = await extractClaudePluginInventory(root, {
			gitTrackerSource: NO_GIT_TRACKER,
			purpose: 'operatorPath',
			sharedPopulation: () => {
				throw new Error('store unavailable');
			},
		});

		expect(inv.discovered.skills.map(skill => skill.manifest.name)).toEqual(['alpha']);
		// NOT a parse error: `audit.ts` turns every one of those into an
		// error-severity `PLUGIN_INVALID_JSON` finding, so routing a cache
		// failure there would both mislabel it and fail an audit over a cache.
		expect(inv.parseErrors).toEqual([]);
	});
});
