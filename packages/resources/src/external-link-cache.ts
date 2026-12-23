import { createHash, randomUUID } from 'node:crypto';

import { compareCodeUnits, fsFaultOf, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { outside, renameFileAtomicAs } from '@vibe-agent-toolkit/utils/io';

import {
	type ExternalLinkCacheEntry,
	ExternalLinkCacheEntrySchema,
} from './schemas/external-link-cache.js';
import { isInvalidUrlError } from './url-errors.js';

/**
 * Owner-only mode for the cache directory.
 *
 * `<tmpdir>/.vat-link-cache/` is a world-readable location shared by every user on the
 * host, and this cache holds the set of external URLs a project links to —
 * including private hostnames — while the per-user `auth-<user>/` sibling is
 * scoped by directory NAME alone, with no permission backing it. Creating the
 * directory owner-only is what makes that scoping mean something.
 *
 * ⚠️ POSIX only. On Windows the mode bits reduce to the read-only flag, so this
 * is a real mitigation on Linux and macOS and a no-op there — do not cite it as
 * a cross-platform guarantee.
 */
const CACHE_DIR_MODE = 0o700;

/**
 * Cache entry for external link validation results.
 *
 * Inferred from {@link ExternalLinkCacheEntrySchema}, not declared here: the
 * schema is what the read boundary actually enforces, so a hand-written twin
 * could only ever drift away from the check that matters.
 */
type CacheEntry = ExternalLinkCacheEntry;

/** Entries by {@link requestKey}: a hash of the request, never the request itself. */
type CacheEntries = Map<string, CacheEntry>;

/**
 * How long an entry stays in the file. Every run on the host shares the file, so
 * a run with a shorter lifetime of its own reads less but removes no more.
 */
const FILE_LIFETIME_HOURS = 24;

/**
 * The status of an entry that says a result was dropped, and when. It stays in the file
 * in place of the result, because a process that still holds that result adds it to every
 * write: only something newer in the file keeps it out. It reads as no entry at all.
 */
const DROPPED = 0;

/**
 * Whether `entry` was not checked within the last `hours`: with none, every entry. One
 * dated in the future was not either: a clock was wrong, and its verdict would otherwise
 * answer until that date came.
 */
function isOutside(entry: CacheEntry, hours: number): boolean {
	const age = Date.now() - entry.timestamp;
	return age < 0 || age >= hours * 60 * 60 * 1000;
}

/**
 * Keep only the entries this build can account for.
 *
 * ## Why validation lives at load, not at `get`
 *
 * The alternative — validate the one entry a lookup asks for — leaves every
 * other consumer reading whatever the file happened to hold. `getStats` counts
 * entries and calls `isExpired` on each; a foreign entry with no `timestamp`
 * yields `NaN > ttlMs === false`, so it is silently reported as a *live* cached
 * result, forever, and no lookup ever touches it to find out otherwise.
 * Filtering once, where the bytes enter the process, is what makes
 * {@link CacheEntries}'s type honest for every reader rather than for one of them.
 *
 * ## Per entry, not per file
 *
 * A single unparseable entry must not cost the whole file. `z.record` would
 * reject the map wholesale, which — on a cache shared by every VAT version on
 * the host, none of them namespaced — turns one bad neighbour into a full
 * internet re-fetch. Each entry stands or falls alone; a rejected one is simply
 * absent, and the next `set` for that request rewrites it.
 *
 * ⚠️ Rejected entries are dropped as they are read, not eagerly rewritten to
 * disk: the next write leaves them out, and a read-only run leaves them where
 * they lie, since nothing in this process can see them.
 *
 * A `Map`, deliberately: the keys come from a file any local user can write,
 * and assigning `__proto__` on an object literal mutates the prototype. In a
 * map a hostile key is inert data.
 *
 * @param value - The `JSON.parse` product of the cache file, unvalidated
 * @returns Every well-formed entry, keyed as stored
 */
function readEntries(value: unknown): CacheEntries {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return new Map();
	}

	return new Map(
		Object.entries(value).flatMap(([key, candidate]) => {
			const parsed = ExternalLinkCacheEntrySchema.safeParse(candidate);
			return parsed.success ? [[key, parsed.data] as const] : [];
		}),
	);
}

/**
 * What the file should hold: the newer entry of each key, since another process
 * may have made the same request later than this one did, and none that expired.
 * A drop with nothing to replace is left out, so a dead host adds nothing to the file.
 */
function mergeNewest(stored: CacheEntries, own: CacheEntries): CacheEntries {
	const merged: CacheEntries = new Map();
	for (const [key, entry] of [...stored, ...own]) {
		if (isOutside(entry, FILE_LIFETIME_HOURS)) continue;
		const other = merged.get(key);
		const wins = other === undefined ? entry.statusCode !== DROPPED || stored.has(key) : other.timestamp <= entry.timestamp;
		if (wins) merged.set(key, entry);
	}
	return merged;
}

function areSame(one: CacheEntries, other: CacheEntries): boolean {
	return (
		one.size === other.size &&
		[...one].every(([key, { statusCode, timestamp }]) => {
			const match = other.get(key);
			return match?.statusCode === statusCode && match.timestamp === timestamp;
		})
	);
}

/**
 * The URL as it is requested: spelled by the URL parser, without its fragment.
 * Nothing else is dropped, since two URLs that make different requests, such as
 * `/docs` and `/docs/`, can have different answers.
 */
function requestedUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.hash = '';
		return parsed.href;
	} catch (error) {
		// Not a URL the parser accepts: key it as written.
		if (!isInvalidUrlError(error)) throw error;
		return url;
	}
}

/** What an answer depends on. Links that agree on both can share one. */
export interface LinkRequest {
	readonly url: string;
	/** The headers a `linkAuth` provider sends, its login included; `null` for an anonymous request. */
	readonly headers: Readonly<Record<string, string>> | null;
}

/**
 * The key of a request: a SHA-256 hash of its URL and headers, so that neither can be read
 * back. They are hashed together, because a hash of a login alone would be the same in
 * every entry it was used for.
 *
 * The spelling of a header's name and the order of the headers do not change the key.
 */
export function requestKey({ url, headers }: LinkRequest): string {
	const requested = requestedUrl(url);
	// JSON, so that no header's text can be taken for another header.
	const request = headers === null ? requested : JSON.stringify([requested, sortedHeaders(headers)]);
	return createHash('sha256').update(request).digest('hex');
}

function sortedHeaders(headers: Readonly<Record<string, string>>): Array<[string, string]> {
	return Object.entries(headers)
		.map(([name, value]): [string, string] => [name.toLowerCase(), value])
		.toSorted(([one], [other]) => compareCodeUnits(one, other));
}

/** Remove a temporary file after a failed write, whose own fault is the one that matters. */
async function removeTempQuietly(path: string): Promise<void> {
	try {
		await outside.rm('vatState', path, { force: true });
	} catch (error) {
		if (fsFaultOf(error) === undefined) throw error;
	}
}

/**
 * External link validation cache
 *
 * Stores results of external URL checks to minimize redundant network requests.
 * Uses file-based storage for persistence across runs.
 *
 * Entries are filed under {@link requestKey}, so the file never spells out a URL or a
 * header, which may carry a login or a token.
 *
 * Many checks finish at once, and other processes share the file. So one load
 * serves every caller, one write runs at a time and takes every result waiting
 * for it, and each write replaces the file in one step.
 *
 * No lock keeps two processes apart: one that replaces the file between another's
 * read and its replacement has its changes lost. So every write adds all this
 * process has stored or dropped, not only what is new, to what the file holds by then,
 * and the next write puts back what was lost. Only changes no later write follows can
 * stay lost, those of a run's last moments. A lost result costs one repeated request;
 * a lost drop leaves the older result, until it expires or a later one replaces it.
 *
 * Example:
 * ```typescript
 * const cache = new ExternalLinkCache('/tmp/cache', 24);
 *
 * // Store a result
 * const request = { url: 'https://example.com', headers: null };
 * await cache.set(request, 200);
 *
 * // Retrieve a result
 * const result = await cache.get(request);
 * if (result) {
 *   console.log(`Status: ${result.statusCode}`);
 * }
 * ```
 */
export class ExternalLinkCache {
	private readonly cacheDir: string;
	private readonly ttlHours: number;
	private readonly cacheFile: string;
	private readonly entries: CacheEntries = new Map();
	private loading: Promise<void> | null = null;
	/** Everything stored or dropped through this instance since the last `clear`, written or not. */
	private readonly own: CacheEntries = new Map();
	/** True after a `clear`: the next write starts from nothing instead of from the file. */
	private replacesFile = false;
	/** The write that has not begun, which later changes can still join. */
	private waitingWrite: Promise<void> | null = null;
	private lastWrite: Promise<void> = Promise.resolve();

	/**
	 * Create a new external link cache
	 *
	 * @param cacheDir - Directory to store cache files
	 * @param ttlHours - Oldest result this run may read, in hours: at most 24, the default,
	 *   since the file keeps none longer
	 */
	constructor(cacheDir: string, ttlHours = FILE_LIFETIME_HOURS) {
		this.cacheDir = cacheDir;
		this.ttlHours = ttlHours;
		this.cacheFile = safePath.join(cacheDir, 'external-links.json');
	}

	/**
	 * Load the file into memory, once: every caller shares the one load, since a
	 * second one finishing late would discard what was stored in between.
	 */
	private load(): Promise<void> {
		this.loading ??= this.fillFromFile();
		return this.loading;
	}

	/**
	 * Fail-soft: a filesystem fault leaves the cache empty instead of throwing. A
	 * missing cache costs an extra network round-trip, an exception costs the
	 * whole run. A bug in this class is not a fault, and stays loud.
	 */
	private async fillFromFile(): Promise<void> {
		try {
			for (const [key, entry] of await this.readFile()) {
				if (entry.statusCode !== DROPPED) this.entries.set(key, entry);
			}
		} catch (error) {
			if (fsFaultOf(error) === undefined) throw error;
		}
	}

	/**
	 * What the file holds now. No file, or one that is not JSON, holds nothing;
	 * a file that cannot be read is the caller's to judge.
	 */
	private async readFile(): Promise<CacheEntries> {
		try {
			const bytes = await outside.readFile('vatState', this.cacheFile);
			// eslint-disable-next-line local/no-raw-text-decode -- reading back this cache's own JSON, written as UTF-8 by `replaceFile()` below
			return readEntries(JSON.parse(bytes.toString('utf-8')));
		} catch (error) {
			if (isPathAbsentError(error) || error instanceof SyntaxError) return new Map();
			throw error;
		}
	}

	/**
	 * Write this instance's results, after any write already running.
	 *
	 * @returns A promise that settles when the write holding them has finished
	 */
	private save(): Promise<void> {
		this.waitingWrite ??= this.writeAfter(this.lastWrite);
		this.lastWrite = this.waitingWrite;
		return this.waitingWrite;
	}

	/** The previous write's own callers hear how it ended; this one only waits its turn. */
	private async writeAfter(previous: Promise<void>): Promise<void> {
		await Promise.allSettled([previous]);
		this.waitingWrite = null;
		await this.writeOwn();
	}

	/**
	 * Fail-soft like the load. What could not be written goes with the next write,
	 * as everything does, and a `clear` that could not be is still to be done.
	 */
	private async writeOwn(): Promise<void> {
		const { replacesFile } = this;
		this.replacesFile = false;
		try {
			// A file that cannot be read fails the write: replacing it would drop
			// entries this process never saw.
			const stored = replacesFile ? new Map<string, ExternalLinkCacheEntry>() : await this.readFile();
			const merged = mergeNewest(stored, this.own);
			if (!replacesFile && areSame(stored, merged)) return;
			await outside.mkdir('vatState', this.cacheDir, { recursive: true, mode: CACHE_DIR_MODE });
			await this.replaceFile(JSON.stringify(Object.fromEntries(merged), null, 2));
		} catch (error) {
			this.replacesFile ||= replacesFile;
			if (fsFaultOf(error) === undefined) throw error;
		}
	}

	/** Replace the file in one step, so no reader ever sees half of it. */
	private async replaceFile(json: string): Promise<void> {
		const tempPath = `${this.cacheFile}.${randomUUID()}.tmp`;
		try {
			await outside.writeFile('vatState', tempPath, json, { encoding: 'utf-8' });
			await renameFileAtomicAs('vatState', tempPath, this.cacheFile);
		} catch (error) {
			await removeTempQuietly(tempPath);
			throw error;
		}
	}

	/**
	 * Check if cache entry is expired.
	 *
	 * The TTL and the schema are orthogonal gates and neither subsumes the
	 * other: the schema asks whether the entry is a *shape* this build can
	 * read, the TTL asks whether the world has had time to move under it. A
	 * schema-valid entry can be a year stale; a five-second-old entry can be
	 * written by a foreign build.
	 *
	 * The TTL does, however, carry one job the schema hands it. Because this
	 * tenant lives outside the version namespace on purpose (see
	 * `schemas/external-link-cache.ts`), the shape changes a validator cannot
	 * see — an added *optional* field — have no directory rename to hide behind
	 * here. `ttlHours` is what bounds them: the affected entries age out within
	 * a day rather than being detected. Bounded, not immediate.
	 */
	private isExpired(entry: CacheEntry): boolean {
		return isOutside(entry, this.ttlHours);
	}

	/**
	 * Get the stored result of a request.
	 *
	 * There is no version field to check. Shape is settled before an entry ever
	 * reaches here — {@link readEntries} ran at load, so anything still in
	 * `entries` is an entry this build can account for, and the only question
	 * left at lookup time is age. Ordering the two that way is deliberate: a
	 * foreign entry is not merely unusable for *this* request, it is unusable for
	 * every reader, so rejecting it per-lookup would have been the narrower fix.
	 *
	 * @param request - The request to look up
	 * @returns Cache entry or null if not found/expired
	 */
	async get(request: LinkRequest): Promise<CacheEntry | null> {
		await this.load();
		const key = requestKey(request);
		const entry = this.entries.get(key);

		if (!entry) {
			return null;
		}

		if (this.isExpired(entry)) {
			// From memory only: what leaves the file is decided at the next write.
			this.entries.delete(key);
			return null;
		}

		return entry;
	}

	/**
	 * Store validation result in cache. Resolves when a write holding the result
	 * has finished, or the disk has refused it.
	 *
	 * @param request - The request that was answered
	 * @param statusCode - HTTP status code
	 */
	async set(request: LinkRequest, statusCode: number): Promise<void> {
		await this.load();
		const key = requestKey(request);
		const entry: CacheEntry = { statusCode, timestamp: Date.now() };

		this.entries.set(key, entry);
		this.own.set(key, entry);

		await this.save();
	}

	/**
	 * Drop the stored result of a request that was made again and whose new answer is not
	 * to be stored: the older one would otherwise answer the next run. A result another
	 * process stores later than this is kept.
	 *
	 * @param request - The request whose stored result no longer holds
	 */
	async drop(request: LinkRequest): Promise<void> {
		await this.load();
		const key = requestKey(request);

		this.entries.delete(key);
		this.own.set(key, { statusCode: DROPPED, timestamp: Date.now() });

		await this.save();
	}

	/**
	 * Clear all cache entries, those other processes stored included
	 */
	async clear(): Promise<void> {
		// Loaded first, so a load in progress cannot bring entries back.
		await this.load();
		this.entries.clear();
		this.own.clear();
		this.replacesFile = true;
		await this.save();
	}

	/**
	 * Get cache statistics
	 */
	async getStats(): Promise<{ total: number; expired: number }> {
		await this.load();
		const entries = [...this.entries.values()];

		return {
			total: entries.length,
			expired: entries.filter((entry) => this.isExpired(entry)).length,
		};
	}
}
