import type { Dirent } from 'node:fs';

import type {
	ComponentRef,
	DeclaredList,
	HookRef,
	LspRef,
	McpRef,
} from '@vibe-agent-toolkit/agent-skills';
import { type ResourceRegistry, withParseDispatcher, quotableParserError } from '@vibe-agent-toolkit/resources';
import { forEachInOrder, memoized, parseShippedJson, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';

import { type InputPurpose, listInput, readTreeText } from '../input-reads.js';
import { ClaudePluginSchema } from '../schemas/claude-plugin.js';

import {
	extractClaudeSkillInventory,
	type ClaudeSkillInventoryOptions,
	type GitTrackerSource,
	type SharedRegistrySource,
} from './extract-skill.js';
import { type InventoryPopulation, type SharedPopulationSource } from './inventory-population.js';
import { addOnce, presenceOrRecord, recordedFailure, recordOnce } from './recorded-failure.js';
import { ClaudePluginInventory, type ClaudeSkillInventory } from './types.js';

type ParseErrors = ClaudePluginInventory['parseErrors'];

const SKILL_MD = 'SKILL.md';
const PLUGIN_JSON = 'plugin.json';
const SHAPE_SKILL_CLAUDE_PLUGIN = 'skill-claude-plugin' as const;

/**
 * Resolve a {@link SharedRegistrySource} on first use, then reuse that answer — including
 * a rejection.
 *
 * Every skill in the plugin link-walks against the same registry, so the whole-corpus
 * crawl behind it must happen at most once. Caching the rejected promise too means a
 * crawl that failed is not retried once per skill: each skill still reports the failure
 * against its own path (its `files.linked` really is degraded), but the cost is paid once.
 */
function memoizeSharedRegistry(
	source: SharedRegistrySource | undefined,
): () => Promise<ResourceRegistry | undefined> {
	if (typeof source !== 'function') return () => Promise.resolve(source);
	let pending: Promise<ResourceRegistry | undefined> | undefined;
	// A synchronous throw from `source` stays a rejection, and stays uncached.
	return () =>
		new Promise((resolve) => {
			pending ??= source();
			resolve(pending);
		});
}

/**
 * What {@link extractClaudePluginInventory} needs besides the plugin path.
 *
 * The skill extractor's options with ONE member re-typed. Everything this lane
 * does is hand its options down, so it inherits rather than copies — a second
 * declaration of the shared members could only ever drift from the one that
 * actually governs the walk.
 *
 * `sharedPopulation` is the exception, and the divergence is structural rather
 * than stylistic: this layer holds the skill list and so takes a SOURCE, while
 * the skill extractor takes the resolved population. See the member's own note.
 *
 * Its `gitTrackerSource` is REQUIRED for the reason the skill extractor's is —
 * see {@link ClaudeSkillInventoryOptions}. A plugin lane that genuinely has no
 * tracker to offer says {@link NO_GIT_TRACKER}, and the tracker-less walk is
 * then a choice at the call site rather than an omission three functions away.
 */
export interface ClaudePluginInventoryOptions
	extends Omit<ClaudeSkillInventoryOptions, 'sharedPopulation' | 'dispatcher'> {
	/** REQUIRED. Whose files these are: `claudeSettings` for what Claude installed, `operatorPath` for a path the operator gave. */
	purpose: InputPurpose;
	/** Leave `unexpected` empty: for a caller that walks the tree itself, and would search it, and hear what was refused in it, twice. */
	skipUnexpected?: true;
	/**
	 * Optional projection-backed membership lane — see {@link SharedPopulationSource}.
	 *
	 * A SOURCE here, where the skill extractor takes a resolved population: a
	 * population must register one contributor per skill before it runs, and this
	 * is the layer that knows the skill list. The skill extractor never could.
	 */
	sharedPopulation?: SharedPopulationSource | undefined;
}

/**
 * Build a PluginInventory for a directory containing a .claude-plugin/plugin.json manifest
 * and/or a root SKILL.md. A bad or unreadable path is a parseErrors[] row; a skill's failing device throws.
 */
export async function extractClaudePluginInventory(
	pluginPath: string,
	options: ClaudePluginInventoryOptions,
): Promise<ClaudePluginInventory> {
	const { sharedRegistry, sharedPopulation, gitTrackerSource, purpose, skipUnexpected } = options;
	const absolute = safePath.resolve(pluginPath);
	const parseErrors: ParseErrors = [];

	const rootPresence = presenceOrRecord(absolute, absolute, parseErrors);
	if (rootPresence !== 'present') {
		// A refused probe has recorded its own row; only an absence "does not exist".
		if (rootPresence === 'absent') parseErrors.push({ path: absolute, message: `plugin path does not exist: ${absolute}` });
		return new ClaudePluginInventory({
			path: absolute,
			shape: 'claude-plugin',
			manifest: {},
			declared: emptyDeclared(),
			discovered: { skills: [], commands: [], agents: [] },
			references: [],
			unexpected: { skillManifests: [], pluginManifests: [] },
			parseErrors,
		});
	}

	const manifestFilePath = safePath.join(absolute, '.claude-plugin', PLUGIN_JSON);
	const { rawManifest, manifest } = await readManifest(manifestFilePath, absolute, parseErrors, purpose);

	const rootSkillMd = safePath.join(absolute, SKILL_MD);
	const hasRootSkill = presenceOrRecord(rootSkillMd, absolute, parseErrors) === 'present';
	const shape: ClaudePluginInventory['shape'] =
		rawManifest !== undefined && hasRootSkill ? SHAPE_SKILL_CLAUDE_PLUGIN : 'claude-plugin';

	const declared = buildDeclared({ base: absolute, parseErrors }, rawManifest);
	const list = listingsOf(parseErrors, purpose);
	const discovered = await buildDiscovered(
		{ absolute, shape, rootSkillMd, parseErrors, list },
		memoizeSharedRegistry(sharedRegistry),
		gitTrackerSource,
		sharedPopulation,
	);
	const unexpected = skipUnexpected ? { skillManifests: [], pluginManifests: [] } : await buildUnexpected(absolute, shape, list);

	// In order: `parseErrors` order.
	await forEachInOrder(SHIPPED_JSON_FILES, async (file) => {
		for (const row of await shippedJsonErrors(absolute, file, purpose)) addOnce(parseErrors, row);
	});

	return new ClaudePluginInventory({
		path: absolute,
		shape,
		manifest,
		declared,
		discovered,
		references: [], // Reserved for Chunk 3 detectors
		unexpected,
		parseErrors,
	});
}

type ManifestResult = {
	rawManifest: Record<string, unknown> | undefined;
	manifest: ClaudePluginInventory['manifest'];
};

async function readManifest(manifestFilePath: string, pluginRoot: string, parseErrors: ParseErrors, purpose: InputPurpose): Promise<ManifestResult> {
	if (presenceOrRecord(manifestFilePath, pluginRoot, parseErrors) !== 'present') {
		return { rawManifest: undefined, manifest: {} };
	}

	const raw = await readTreeText(purpose, manifestFilePath).catch((e: unknown) => {
		parseErrors.push(recordedFailure(manifestFilePath, (e as Error).message, e));
		return null;
	});
	if (raw === null) return { rawManifest: undefined, manifest: {} };

	let parsed: Record<string, unknown> | null | undefined;
	try {
		parsed = parseShippedJson(raw, 'claude-loads-a-mark') as Record<string, unknown> | null;
	} catch (e) {
		parseErrors.push({ path: manifestFilePath, message: quotableParserError(e, manifestFilePath).message });
	}
	if (parsed === undefined) return { rawManifest: undefined, manifest: {} };

	const result = ClaudePluginSchema.safeParse(parsed);
	if (result.success) {
		const { name, version, description } = result.data;
		return {
			rawManifest: parsed ?? undefined,
			manifest: {
				name,
				...(version !== undefined && { version }),
				...(description !== undefined && { description }),
			},
		};
	}

	parseErrors.push({
		path: manifestFilePath,
		message: `plugin.json schema validation failed: ${result.error.issues.map(i => i.message).join('; ')}`,
	});
	// JSON that is `null` parsed, and holds no fields.
	if (parsed === null) return { rawManifest: undefined, manifest: {} };
	return {
		rawManifest: parsed,
		manifest: {
			...(typeof parsed['name'] === 'string' && { name: parsed['name'] }),
			...(typeof parsed['version'] === 'string' && { version: parsed['version'] }),
			...(typeof parsed['description'] === 'string' && { description: parsed['description'] }),
		},
	};
}

function emptyDeclared(): ClaudePluginInventory['declared'] {
	return {
		skills: null,
		commands: null,
		agents: null,
		hooks: null,
		mcpServers: null,
		outputStyles: null,
		lspServers: null,
	};
}

/** Where a manifest's declared paths resolve from, and where a refused probe of one is recorded. */
interface RefBase {
	base: string;
	parseErrors: ParseErrors;
}

function makeRef({ base, parseErrors }: RefBase, manifestPath: string): ComponentRef {
	const resolved = safePath.resolve(base, manifestPath);
	return { manifestPath, resolvedPath: resolved, exists: presenceOrRecord(resolved, base, parseErrors) === 'present' };
}

function normalizeComponentList(
	base: RefBase,
	raw: unknown,
	keyPresent: boolean,
): DeclaredList<ComponentRef> {
	if (!keyPresent) return null;
	if (typeof raw === 'string') return [makeRef(base, raw)];
	if (Array.isArray(raw)) {
		if (raw.length === 0) return [];
		return raw.map(item => makeRef(base, String(item)));
	}
	// null, undefined, or object shape — treat as explicit empty
	return [];
}

function normalizeHookList<T extends HookRef>(
	base: RefBase,
	raw: unknown,
	keyPresent: boolean,
	makeTyped: (ref: ComponentRef) => T,
): DeclaredList<T> {
	if (!keyPresent) return null;
	if (typeof raw === 'string') return [makeTyped(makeRef(base, raw))];
	if (Array.isArray(raw)) {
		if (raw.length === 0) return [];
		return raw.map(item => makeTyped(makeRef(base, String(item))));
	}
	if (typeof raw === 'object') {
		// Inline config object: manifestPath/resolvedPath empty; inline set on the ref
		const entry = makeTyped({ manifestPath: '', resolvedPath: '', exists: false });
		Object.assign(entry, { inline: raw ?? {} });
		return [entry];
	}
	return [];
}

function buildDeclared(
	base: RefBase,
	raw: Record<string, unknown> | undefined,
): ClaudePluginInventory['declared'] {
	if (raw === undefined) return emptyDeclared();

	const has = (key: string): boolean => Object.hasOwn(raw, key);

	return {
		skills: normalizeComponentList(base, raw['skills'], has('skills')),
		commands: normalizeComponentList(base, raw['commands'], has('commands')),
		agents: normalizeComponentList(base, raw['agents'], has('agents')),
		outputStyles: normalizeComponentList(base, raw['outputStyles'], has('outputStyles')),
		hooks: normalizeHookList<HookRef>(base, raw['hooks'], has('hooks'), ref => ({ ...ref })),
		mcpServers: normalizeHookList<McpRef>(base, raw['mcpServers'], has('mcpServers'), ref => ({ ...ref })),
		lspServers: normalizeHookList<LspRef>(base, raw['lspServers'], has('lspServers'), ref => ({ ...ref })),
	};
}

/** The plugin being read, as every step of discovery needs it. */
interface PluginRead {
	readonly absolute: string;
	readonly shape: ClaudePluginInventory['shape'];
	readonly rootSkillMd: string;
	readonly parseErrors: ParseErrors;
	readonly list: ListDirectory;
}

async function buildDiscovered(
	plugin: PluginRead,
	resolveSharedRegistry: () => Promise<ResourceRegistry | undefined>,
	gitTrackerSource: GitTrackerSource,
	sharedPopulation: SharedPopulationSource | undefined,
): Promise<ClaudePluginInventory['discovered']> {
	const { absolute, parseErrors, list } = plugin;
	const skills = await discoverSkills(
		plugin,
		resolveSharedRegistry,
		gitTrackerSource,
		sharedPopulation,
	);
	const commands = await discoverComponents(safePath.join(absolute, 'commands'), parseErrors, list);
	const agents = await discoverComponents(safePath.join(absolute, 'agents'), parseErrors, list);
	return { skills, commands, agents };
}

async function discoverSkills(
	plugin: PluginRead,
	resolveSharedRegistry: () => Promise<ResourceRegistry | undefined>,
	gitTrackerSource: GitTrackerSource,
	sharedPopulation: SharedPopulationSource | undefined,
): Promise<ClaudeSkillInventory[]> {
	const { absolute, parseErrors } = plugin;
	const skillInventories: ClaudeSkillInventory[] = [];

	// The provider is handed to the skill extractor UNRESOLVED, so the crawl happens
	// inside its link-walk try/catch and an unreadable path degrades to parseErrors
	// instead of escaping this function. It is also only
	// ever reached from inside this loop, so a plugin owning no SKILL.md never asks for
	// a registry: discovery decides, and the caller does not have to predict what
	// discovery will find.
	//
	// `gitTrackerSource` rides the same channel but is NOT memoized here: it is a
	// function of each skill's own project root (skills under one plugin can sit in
	// different repositories), and the caller — not this package — owns the per-root
	// cache behind it.
	//
	// It is passed STRAIGHT THROUGH, with no `?? NO_GIT_TRACKER` behind it: a fallback here would
	// turn a caller's omission into the tracker-less walk without anyone saying so.
	const skillMdPaths = await collectSkillMdPaths(plugin);

	// Resolved ONCE, here, because this is the first layer that knows the whole
	// skill list — and a population must register a contributor per skill before it
	// runs, so unlike the registry it cannot be deferred any further down. Resolved
	// only when discovery actually found a skill, for the same reason the registry
	// provider is handed over unresolved: a plugin of commands/ and agents/ alone
	// must populate nothing.
	//
	// A source that throws degrades to the incumbent rather than failing the
	// plugin — but it SAYS SO, and the difference is not cosmetic.
	//
	// This was a bare `catch { population = undefined; }`, written when the lane
	// was an opt-in second implementation of a question the walk already answers,
	// so its failure was "a missing measurement, not a defect in the subject".
	// That premise expired twice over: the projection is now this command's
	// DEFAULT membership answer, and the source behind it writes a cache that is
	// now DEFAULT-ON too (`VAT_PROJECTION_STORE`, off only when asked). Silence
	// turned a hard
	// store failure into a run that exited 0, cached nothing, and paid the
	// projection AND the walk — on every root shipping a binary file, for as long
	// as the store rejected a declined blob. Measured on a real adopter plugin:
	// 76 s cold, then 76 s again warm, with an empty store; the same run reports
	// 1.3 s warm once the store can actually be written.
	// `cli/src/utils/projection-store.ts` states the standard in its own header:
	// an opted-in cache that quietly does nothing is worse than no cache.
	//
	// A warning and not a `parseErrors` entry, and not a throw:
	//
	// - `parseErrors` is this module's degradation channel for defects in the
	//   SUBJECT, and `audit.ts` renders every entry as an error-severity
	//   `PLUGIN_INVALID_JSON` finding. A cache failure is neither invalid JSON
	//   nor the plugin's fault, and routing it there would fail an audit over it.
	// - A throw would end an inventory the link walk can still answer, and
	//   `audit.ts` depends on that by name: it records the
	//   incident where moving a crawl outside this catch aborted a whole audit
	//   with exit code 2 instead of degrading three link walks.
	//
	// So the failure is loud on stderr and the extraction continues, which is the
	// same posture `projection-store.ts` takes when it cannot key a tree.
	//
	// ⚠️ What the warning BLAMES is load-bearing — see
	// {@link describePopulationFailure}. Two unrelated failures arrive on this one
	// channel, and a message that names the wrong one sends the reader to the wrong
	// file.
	let population: InventoryPopulation | undefined;
	if (sharedPopulation !== undefined && skillMdPaths.length > 0) {
		try {
			population = await sharedPopulation(skillMdPaths);
		} catch (error) {
			population = undefined;
			console.warn(describePopulationFailure(absolute, error));
		}
	}

	// In order: the memoized registry and the tracker cache are shared, and inventory order is report order.
	// One parse dispatcher for every skill's frontmatter decode.
	await withParseDispatcher((dispatcher) =>
		forEachInOrder(skillMdPaths, async (skillMd) => {
			const inv = await extractClaudeSkillInventory(skillMd, {
				sharedRegistry: resolveSharedRegistry,
				gitTrackerSource,
				dispatcher,
				...(population !== undefined && { sharedPopulation: population }),
			});
			for (const err of inv.parseErrors) addOnce(parseErrors, err);
			skillInventories.push(inv);
		}),
	);

	return skillInventories;
}

/**
 * The stderr line for a membership lane that did not run, naming the failure that
 * actually happened.
 *
 * Two unrelated failures reach the one catch above, and until this function
 * existed both were reported as the first:
 *
 * - **The lane itself** — the crawl, the blob stage, or the opted-in projection
 *   store. That is OUR machinery failing on the subject, and the reader's next
 *   move is a vat bug report or `VAT_INVENTORY_CRAWL=walker`.
 * - **The governing config** — the population is typed by the collections
 *   declared in the nearest `vibe-agent-toolkit.config.yaml`, so a config that
 *   will not parse throws before any crawl starts. Nothing about the projection
 *   lane is broken, and the reader's next move is to fix (or delete) that YAML.
 *
 * The second is not hypothetical for someone else's tree: root discovery is
 * config-anchored, so inventorying a THIRD PARTY's plugin can land on a config
 * this vat cannot read — a newer schema, or simply a broken one. A read-only
 * inventory must not die on it (it does not — the caller degrades to the link
 * walk), but it must not blame our own lane for it either.
 *
 * ## Why the error is matched by NAME
 *
 * `ConfigLoadError` is declared in the CLI (`cli/src/utils/config-loader.ts`),
 * which depends on this package — an `instanceof` here would invert the
 * dependency. The class sets `name` explicitly for exactly this kind of
 * cross-boundary read, and the pairing is pinned end to end by
 * `cli/test/integration/config-broken-behavior.integration.test.ts`, which
 * asserts the config-attributed wording from a real `vat inventory` run. Rename
 * the class without renaming it here and that test goes red, rather than the
 * misattribution quietly coming back.
 *
 * @param absolute - The plugin whose skills lost the projection lane
 * @param error - Whatever the population source threw
 * @returns The full `console.warn` line, cause named
 */
function describePopulationFailure(absolute: string, error: unknown): string {
	// Identical in both branches so the two messages can never drift about what
	// the DEGRADATION was; only the cause differs.
	const consequence = `so this plugin's skills fell back to the link walk and nothing was cached`;
	if (error instanceof Error && error.name === 'ConfigLoadError') {
		const root = (error as { projectRoot?: unknown }).projectRoot;
		const at = typeof root === 'string' ? root : absolute;
		return (
			`[vat] Warning: the vibe-agent-toolkit.config.yaml governing ${at} could not be`
			+ ` loaded, ${consequence}. That config belongs to the tree being inventoried, not`
			+ ` to vat — this command reads it only to type the projection: ${String(error)}`
		);
	}
	return (
		`[vat] Warning: the projection membership lane failed for ${absolute}, ${consequence}:`
		+ ` ${String(error)}`
	);
}

/** The entries of a directory, or `[]` when the OS refused it. */
type ListDirectory = (dir: string) => Promise<Dirent<string>[]>;

/**
 * One extraction's directory listings: each directory is listed once, whoever asks. Discovery and the
 * whole-tree crawl behind `unexpected` both walk `skills/`, `commands/` and `agents/`, and read the
 * same listing, so they cannot describe two states of one tree.
 *
 * A listing that failed is recorded against its directory, once, and reads as empty: a `skills/` the
 * OS refused must not look like a plugin with no skills. So is a directory that was there a moment
 * ago and is gone.
 */
function listingsOf(parseErrors: ParseErrors, purpose: InputPurpose): ListDirectory {
	const listings = new Map<string, Promise<Dirent<string>[]>>();
	return (dir) =>
		memoized(listings, dir, async () => {
			try {
				return await listInput(purpose, dir);
			} catch (e) {
				recordOnce(parseErrors, dir, e);
				return [];
			}
		});
}

/**
 * Every SKILL.md this plugin owns, in extraction order: the root skill (skill-claude-plugin
 * shape only) first, then each `skills/<name>/SKILL.md`.
 */
async function collectSkillMdPaths({ absolute, shape, rootSkillMd, parseErrors, list }: PluginRead): Promise<string[]> {
	const paths: string[] = [];
	if (shape === SHAPE_SKILL_CLAUDE_PLUGIN) paths.push(rootSkillMd);

	const skillsDir = safePath.join(absolute, 'skills');
	if (presenceOrRecord(skillsDir, absolute, parseErrors) !== 'present') return paths;

	for (const { name: entry } of await list(skillsDir)) {
		const skillMd = safePath.join(skillsDir, entry, SKILL_MD);
		if (presenceOrRecord(skillMd, absolute, parseErrors) === 'present') paths.push(skillMd);
	}

	return paths;
}

/**
 * Walk a component directory (commands/ or agents/) and return one ComponentRef per .md file,
 * recursing into subdirectories. Every .md file in the tree is treated as a component ref.
 */
async function discoverComponents(dir: string, parseErrors: ParseErrors, list: ListDirectory): Promise<ComponentRef[]> {
	const pluginRoot = safePath.resolve(safePath.join(dir, '..'));
	if (presenceOrRecord(dir, pluginRoot, parseErrors) !== 'present') return [];
	const refs: ComponentRef[] = [];
	await walkComponentDir(dir, pluginRoot, refs, list);
	return refs;
}

async function walkComponentDir(
	currentDir: string,
	pluginRoot: string,
	refs: ComponentRef[],
	list: ListDirectory,
): Promise<void> {
	// In order: `refs` order is listing order, depth-first.
	await forEachInOrder(await list(currentDir), async (entry) => {
		const fullPath = safePath.join(currentDir, entry.name);
		const relPath = './' + safePath.relative(pluginRoot, fullPath);
		if (entry.isFile() && entry.name.endsWith('.md')) {
			refs.push({ manifestPath: relPath, resolvedPath: fullPath, exists: true });
		} else if (entry.isDirectory()) {
			await walkComponentDir(fullPath, pluginRoot, refs, list);
		}
	});
}

async function buildUnexpected(
	absolute: string,
	shape: ClaudePluginInventory['shape'],
	list: ListDirectory,
): Promise<ClaudePluginInventory['unexpected']> {
	const matches = await crawlForFilenames(absolute, [SKILL_MD, PLUGIN_JSON], list);
	const allSkillMds = matches.get(SKILL_MD) ?? [];
	const allPluginJsons = matches.get(PLUGIN_JSON) ?? [];

	const rootSkillMd = safePath.join(absolute, SKILL_MD);
	const rootPluginJson = safePath.join(absolute, '.claude-plugin', PLUGIN_JSON);

	const skillManifests = allSkillMds.filter(p => {
		if (shape === SHAPE_SKILL_CLAUDE_PLUGIN && p === rootSkillMd) return false;
		const rel = toForwardSlash(safePath.relative(absolute, p));
		const parts = rel.split('/');
		return !(parts.length === 3 && parts[0] === 'skills' && parts[2] === SKILL_MD);
	});

	const pluginManifests = allPluginJsons.filter(
		p => p !== rootPluginJson && p.includes('/.claude-plugin/'),
	);

	return { skillManifests, pluginManifests };
}

/** The JSON files a plugin ships as they are, relative to it. With either one broken, Claude does not load the plugin. */
export const SHIPPED_JSON_FILES = ['hooks/hooks.json', '.mcp.json'] as const;

/**
 * What is wrong with one of the plugin's {@link SHIPPED_JSON_FILES}: no row when it is absent or sound,
 * and one when it is there and cannot be read, or is not JSON that Claude loads.
 */
export async function shippedJsonErrors(pluginDir: string, file: typeof SHIPPED_JSON_FILES[number], purpose: InputPurpose): Promise<ParseErrors> {
	const path = safePath.join(pluginDir, file);
	const refused: ParseErrors = [];
	if (presenceOrRecord(path, pluginDir, refused) !== 'present') return refused;
	let raw: string;
	try {
		raw = await readTreeText(purpose, path);
	} catch (e) {
		return [recordedFailure(path, `${file} could not be read: ${(e as Error).message}`, e)];
	}
	try {
		parseShippedJson(raw, 'claude-refuses-a-mark');
		return [];
	} catch (e) {
		return [{ path, message: `${file} is not valid JSON: ${quotableParserError(e, path).message}` }];
	}
}

/**
 * Recursively find all files matching any of `filenames`, keyed by filename. Every key is
 * present in the returned map, mapping to `[]` when nothing matched. Does not follow
 * symlinks. Skips node_modules and .git.
 *
 * One walk answers every filename. The directory entries are already in hand, so matching
 * an extra name is a string comparison — crawling per filename instead read each directory
 * once per pattern, which for the two names below meant reading the entire plugin tree
 * twice. Keep new patterns inside this walk rather than adding a second call.
 */
async function crawlForFilenames(
	dir: string,
	filenames: readonly string[],
	list: ListDirectory,
): Promise<Map<string, string[]>> {
	const results = new Map<string, string[]>(filenames.map(name => [name, []]));
	await crawlForFilenamesInner(dir, results, list);
	return results;
}

async function crawlForFilenamesInner(
	currentDir: string,
	results: Map<string, string[]>,
	list: ListDirectory,
): Promise<void> {
	// In order: each filename's match list is in walk order.
	await forEachInOrder(await list(currentDir), async (entry) => {
		const fullPath = safePath.join(currentDir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.git') return;
			await crawlForFilenamesInner(fullPath, results, list);
		} else if (entry.isFile()) {
			results.get(entry.name)?.push(fullPath);
		}
	});
}
