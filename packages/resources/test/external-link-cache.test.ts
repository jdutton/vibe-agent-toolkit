import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ExternalLinkCache, type LinkRequest } from '../src/external-link-cache.js';
import { ExternalLinkCacheEntrySchema } from '../src/schemas/external-link-cache.js';
import { schemaShapeSource } from '../src/schemas/parse-facts.js';

import { setupTempDirTestSuite } from './test-helpers.js';

const EXAMPLE_URL = 'https://example.com';
const GITHUB_URL = 'https://github.com';
const BROKEN_URL = 'https://broken.com';
const CACHE_FILE = 'external-links.json';

/** The request for `url` that sends no provider's headers. */
const anonymous = (url: string): LinkRequest => ({ url, headers: null });

/** The key `ExternalLinkCache` files an anonymous request under: SHA-256 of the URL as it is requested. */
function entryKey(url: string): string {
	return createHash('sha256').update(new URL(url).href).digest('hex');
}

/**
 * Write the cache file directly, bypassing `set()`.
 *
 * Every test that pins the read boundary needs bytes the writer cannot
 * produce — that is what a read-boundary check is for — so going through the
 * public API would prove nothing.
 */
async function writeRawCache(dir: string, contents: unknown): Promise<void> {
	await fs.writeFile(safePath.join(dir, CACHE_FILE), JSON.stringify(contents));
}

const RUN_SIZE = 200;
const RUN_URLS = Array.from({ length: RUN_SIZE }, (_, index) => `https://site-${String(index)}.example.com`);

/** Store every URL at once, the way a run of link checks does. */
async function setAll(target: ExternalLinkCache): Promise<void> {
	await Promise.all(RUN_URLS.map((url) => target.set(anonymous(url), 200)));
}

/** How many of the run's URLs a cache that starts from the file can answer. */
async function countOnDisk(dir: string): Promise<number> {
	const { total } = await new ExternalLinkCache(dir, 24).getStats();
	return total;
}

/** What a new reader of `dir` finds once {@link EXAMPLE_URL}'s result was taken out and {@link GITHUB_URL}'s stored. */
async function expectOnlyGithubStored(dir: string): Promise<void> {
	const reader = new ExternalLinkCache(dir, 24);
	expect(await reader.get(anonymous(EXAMPLE_URL))).toBeNull();
	expect(await reader.get(anonymous(GITHUB_URL))).not.toBeNull();
}

/** A cache that starts from the file can answer for both of the tests' own URLs. */
async function expectBothStored(dir: string): Promise<void> {
	const reader = new ExternalLinkCache(dir, 24);
	expect(await reader.get(anonymous(EXAMPLE_URL))).not.toBeNull();
	expect(await reader.get(anonymous(GITHUB_URL))).not.toBeNull();
}

/** Hold the first file write open until `release`, and say when it has begun. */
function holdFirstWrite(): { begun: Promise<void>; release: () => void; calls: () => number; restore: () => void } {
	const begun = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const original = fs.writeFile.bind(fs);
	const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
		begun.resolve();
		await held.promise;
		await original(...args);
	});
	return {
		begun: begun.promise,
		release: () => held.resolve(),
		calls: () => spy.mock.calls.length,
		restore: () => spy.mockRestore(),
	};
}

describe('ExternalLinkCache', () => {
	let tempDir: string;
	const suite = setupTempDirTestSuite('link-cache-test-');
	let cache: ExternalLinkCache;

	beforeEach(async () => {
		await suite.beforeEach();
		tempDir = suite.tempDir;
		cache = new ExternalLinkCache(tempDir, 24);
	});

	afterEach(suite.afterEach);

	it('should store and retrieve link status', async () => {
		await cache.set(anonymous(EXAMPLE_URL), 200);

		const result = await cache.get(anonymous(EXAMPLE_URL));
		expect(result).toEqual({
			statusCode: 200,
			timestamp: expect.any(Number),
		});
	});

	it('should return null for non-existent links', async () => {
		const result = await cache.get(anonymous('https://nonexistent.com'));
		expect(result).toBeNull();
	});

	it.each([
		['a trailing slash', 'https://example.com/docs', 'https://example.com/docs/'],
		['a slash that ends the query', 'https://example.com/docs?next=', 'https://example.com/docs?next=/'],
		['the case of the path', 'https://example.com/docs', 'https://example.com/Docs'],
		['an escape', 'https://example.com/a/b', 'https://example.com/a%2Fb'],
		['the scheme', `${'http'}://example.com/docs`, 'https://example.com/docs'],
	])('keeps apart two URLs that differ in %s', async (_label, one, other) => {
		await cache.set(anonymous(one), 404);

		expect(await cache.get(anonymous(other))).toBeNull();
		expect(await cache.get(anonymous(one))).not.toBeNull();
	});

	it.each([
		['a fragment', 'https://example.com/docs#part'],
		['the case of the host', 'https://EXAMPLE.com/docs'],
		['the default port', 'https://example.com:443/docs'],
		['dot segments', 'https://example.com/a/../docs'],
	])('shares one entry between URLs that differ only in %s, which make one request', async (_label, url) => {
		await cache.set(anonymous('https://example.com/docs'), 200);

		expect(await cache.get(anonymous(url))).not.toBeNull();
	});

	it.each<[string, LinkRequest['headers'], LinkRequest['headers']]>([
		['no headers and some', null, { Accept: 'a' }],
		['the value of one', { Accept: 'a', 'X-Key': 'one' }, { Accept: 'a', 'X-Key': 'two' }],
		['the case of a value', { 'X-Key': 'one' }, { 'X-Key': 'One' }],
		['one header more', { Accept: 'a' }, { Accept: 'a', 'X-Key': '' }],
		['whose value is whose', { Accept: 'a', 'X-Key': 'b' }, { Accept: 'b', 'X-Key': 'a' }],
		['a value that spells out another header', { Accept: 'a', 'X-Key': 'b' }, { Accept: 'a","x-key":"b' }],
	])('keeps apart two requests for one URL that differ in %s', async (_label, one, other) => {
		await cache.set({ url: EXAMPLE_URL, headers: one }, 404);

		expect(await cache.get({ url: EXAMPLE_URL, headers: other })).toBeNull();
		expect(await cache.get({ url: EXAMPLE_URL, headers: one })).not.toBeNull();
	});

	it('shares one entry between requests whose headers differ only in order and in the case of the names', async () => {
		await cache.set({ url: EXAMPLE_URL, headers: { Accept: 'a', 'X-Key': 'b' } }, 200);

		expect(await cache.get({ url: `${EXAMPLE_URL}/#part`, headers: { 'x-key': 'b', accept: 'a' } })).not.toBeNull();
	});

	it('should expire old entries', async () => {
		vi.useFakeTimers();
		try {
			const shortLivedCache = new ExternalLinkCache(tempDir, 0); // 0 hours TTL

			await shortLivedCache.set(anonymous(EXAMPLE_URL), 200);

			// Advance time by 1ms to ensure TTL=0 entry expires
			vi.advanceTimersByTime(1);

			const result = await shortLivedCache.get(anonymous(EXAMPLE_URL));
			expect(result).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it('should not expire fresh entries', async () => {
		await cache.set(anonymous(EXAMPLE_URL), 200);

		const result = await cache.get(anonymous(EXAMPLE_URL));
		expect(result).not.toBeNull();
	});

	it('should handle error status codes', async () => {
		await cache.set(anonymous(BROKEN_URL), 404);

		const result = await cache.get(anonymous(BROKEN_URL));
		expect(result).toEqual({
			statusCode: 404,
			timestamp: expect.any(Number),
		});
	});

	it('should overwrite existing entries', async () => {
		await cache.set(anonymous(EXAMPLE_URL), 200);
		await cache.set(anonymous(EXAMPLE_URL), 404);

		const result = await cache.get(anonymous(EXAMPLE_URL));
		expect(result).toEqual({
			statusCode: 404,
			timestamp: expect.any(Number),
		});
	});

	it('should handle multiple links', async () => {
		await cache.set(anonymous(EXAMPLE_URL), 200);
		await cache.set(anonymous(GITHUB_URL), 200);
		await cache.set(anonymous(BROKEN_URL), 404);

		const result1 = await cache.get(anonymous(EXAMPLE_URL));
		const result2 = await cache.get(anonymous(GITHUB_URL));
		const result3 = await cache.get(anonymous(BROKEN_URL));

		expect(result1).not.toBeNull();
		expect(result2).not.toBeNull();
		expect(result3).not.toBeNull();
	});

	it('should persist cache to disk', async () => {
		await cache.set(anonymous(EXAMPLE_URL), 200);

		// Create new cache instance with same directory
		const newCache = new ExternalLinkCache(tempDir, 24);
		const result = await newCache.get(anonymous(EXAMPLE_URL));

		expect(result).not.toBeNull();
		expect(result?.statusCode).toBe(200);
	});

	describe('the removed cache version', () => {
		it('exports no hand-bumped version constant', async () => {
			// An absence pin, not decoration. `CACHE_VERSION = 1` never moved off
			// 1 and was checked INSTEAD OF the entry's own fields, so it
			// certified a shape it had not looked at. What replaced it is
			// `ExternalLinkCacheEntrySchema` at the read boundary. The guard
			// names the SHAPE rather than the symbol on purpose:
			// `CACHE_VERSION_2` would pass a symbol-only check.
			const modules = await Promise.all([
				import('../src/external-link-cache.js'),
				import('../src/schemas/external-link-cache.js'),
			]);
			const versionish = modules.flatMap((module) =>
				Object.keys(module).filter((name) => /VERSION|REVISION/u.test(name)),
			);

			expect(versionish).toStrictEqual([]);
		});

		it('writes no version field to disk', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 200);

			const cacheFile = safePath.join(tempDir, CACHE_FILE);
			const written: unknown = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
			const entries = Object.values(written as Record<string, Record<string, unknown>>);

			expect(entries).toHaveLength(1);
			expect(entries[0]).not.toHaveProperty('version');
		});

		it('reads an entry another version wrote with fields this one lacks, and drops them', async () => {
			const url = 'https://versioned.example.com';
			const timestamp = Date.now();
			await writeRawCache(tempDir, {
				[entryKey(url)]: { statusCode: 200, statusMessage: 'OK', timestamp, version: 1 },
			});

			expect(await cache.get(anonymous(url))).toEqual({ statusCode: 200, timestamp });

			await cache.set(anonymous(EXAMPLE_URL), 200);
			const written = JSON.parse(await fs.readFile(safePath.join(tempDir, CACHE_FILE), 'utf-8')) as Record<string, unknown>;
			expect(written[entryKey(url)]).toEqual({ statusCode: 200, timestamp });
		});
	});

	describe('what decides validity, now that no integer does', () => {
		// The half the existing cases above do not cover. They prove the schema
		// MOVES when the stored shape moves — a foreign type, a missing field
		// are misses. This block adds the other half of
		// the derivation contract: the decision must be keyed on the SHAPE and
		// nothing else, so rewording a `.describe()` must not silently cool every
		// adopter's cache. A hand-bumped integer had neither property — it moved
		// only when a human moved it, which is why it never moved at all.
		//
		// `schemaShapeSource` is the repo's existing prose-stripped rendering of a
		// schema's structure (the input to `parseFactsShapeSource`). Used here as
		// the observable for "did the shape move?", not as a stored value: this
		// cache deliberately lives outside the version namespace, so nothing
		// persists a digest and nothing should start.

		/** The live schema's two fields, re-declared so a test can move one. */
		const twin = (fields: z.ZodRawShape): z.ZodTypeAny => z.object(fields);

		const LIVE_FIELDS = {
			statusCode: z.number().int().nonnegative(),
			timestamp: z.number().int().nonnegative(),
		};

		it('does not move when only the prose is reworded', () => {
			// Every `.describe()` replaced, including the object's own. If this
			// reddens, an editor fixing a typo has invalidated stored data.
			const reworded = z
				.object({
					statusCode: z.number().int().nonnegative().describe('totally different words'),
					timestamp: z.number().int().nonnegative().describe('reworded as well'),
				})
				.describe('a rewritten summary of the very same entry');

			expect(schemaShapeSource(reworded)).toBe(schemaShapeSource(ExternalLinkCacheEntrySchema));
		});

		it.each([
			['a field is renamed', { ...LIVE_FIELDS, status: LIVE_FIELDS.statusCode, statusCode: undefined }],
			['a field changes type', { ...LIVE_FIELDS, statusCode: z.string() }],
			['a required field is added', { ...LIVE_FIELDS, redirectedTo: z.string() }],
			['an optional field is added', { ...LIVE_FIELDS, redirectedTo: z.string().optional() }],
			['a field is removed', { timestamp: LIVE_FIELDS.timestamp }],
		])('moves when %s', (_label, fields) => {
			const moved = twin(
				Object.fromEntries(
					Object.entries(fields).filter(([, value]) => value !== undefined),
				) as z.ZodRawShape,
			);

			expect(schemaShapeSource(moved)).not.toBe(schemaShapeSource(ExternalLinkCacheEntrySchema));
		});

		it('accepts and rejects by the shape, not by the prose', async () => {
			// The observable above tied back to the behaviour it stands for: the
			// entry a reworded build wrote is still a hit, and an entry whose field
			// has another type is a miss — with no integer consulted either way.
			// A fresh instance per read: `ExternalLinkCache` memoizes the parsed
			// file on first load, so a second raw write is invisible to a reader
			// that has already looked.
			const url = 'https://shape-not-prose.example.com';

			await writeRawCache(tempDir, {
				[entryKey(url)]: { statusCode: 200, timestamp: Date.now() },
			});
			expect(await new ExternalLinkCache(tempDir, 24).get(anonymous(url))).not.toBeNull();

			await writeRawCache(tempDir, {
				[entryKey(url)]: { statusCode: 200, timestamp: 'today' },
			});
			expect(await new ExternalLinkCache(tempDir, 24).get(anonymous(url))).toBeNull();
		});
	});

	describe('the read boundary', () => {
		it('treats a foreign statusCode type as a miss, not a broken link', async () => {
			// The failure the removed constant permitted: `version: 1` passed and
			// nothing looked at `statusCode`, so a string reached `isAliveStatus`
			// — a `Set<number>.has`, which no string is ever a member of. The
			// link would have been reported broken at full confidence.
			const url = 'https://stringly.example.com';
			await writeRawCache(tempDir, {
				[entryKey(url)]: { statusCode: '200', timestamp: Date.now() },
			});

			expect(await cache.get(anonymous(url))).toBeNull();
		});

		it('treats an entry missing a required field as a miss', async () => {
			const url = 'https://truncated.example.com';
			await writeRawCache(tempDir, { [entryKey(url)]: { statusCode: 200 } });

			expect(await cache.get(anonymous(url))).toBeNull();
		});

		it('does not count a timestamp-less entry as a live cached result', async () => {
			// Why the schema runs at load rather than per-lookup: `getStats`
			// never calls `get`, so an entry with no `timestamp` would give
			// `NaN > ttlMs === false` and be reported live forever, with no
			// lookup able to evict it.
			await writeRawCache(tempDir, {
				[entryKey('https://ageless.example.com')]: { statusCode: 200 },
			});

			expect(await cache.getStats()).toEqual({ total: 0, expired: 0 });
		});

		it('keeps well-formed neighbours of a rejected entry', async () => {
			// Per-entry, not per-file. `z.record` would reject the map wholesale
			// and — on a cache deliberately shared across VAT versions — turn one
			// bad neighbour into a full internet refetch.
			await writeRawCache(tempDir, {
				[entryKey(EXAMPLE_URL)]: { statusCode: 200, timestamp: Date.now() },
				[entryKey(BROKEN_URL)]: { statusCode: 404, timestamp: 'yesterday' },
			});

			expect(await cache.get(anonymous(EXAMPLE_URL))).not.toBeNull();
			expect(await cache.get(anonymous(BROKEN_URL))).toBeNull();
		});

		it('degrades a non-object cache file to an empty cache', async () => {
			await writeRawCache(tempDir, ['not', 'a', 'map']);

			expect(await cache.get(anonymous(EXAMPLE_URL))).toBeNull();
			expect(await cache.getStats()).toEqual({ total: 0, expired: 0 });
		});
	});

	it('should handle corrupted cache file gracefully', async () => {
		// Write invalid JSON to cache file
		const cacheFile = safePath.join(tempDir, CACHE_FILE);
		await fs.writeFile(cacheFile, 'invalid json {{{');

		// Should handle gracefully and return null
		const result = await cache.get(anonymous(EXAMPLE_URL));
		expect(result).toBeNull();

		// Should be able to write after corruption
		await cache.set(anonymous(EXAMPLE_URL), 200);
		const newResult = await cache.get(anonymous(EXAMPLE_URL));
		expect(newResult).not.toBeNull();
	});

	// chmod modes used to simulate IO failures. Named for documentation; the
	// `sonarjs/file-permissions` warning fires on the chmod call sites (where
	// the literal is "applied"), so the per-call eslint-disable comments at
	// each `await fs.chmod(...)` are what actually silence it.
	const MODE_NO_PERMS = 0o000;
	const MODE_RO_OWNER = 0o500;
	const MODE_RW_OWNER = 0o700;
	const MODE_RW_FILE = 0o644;

	it.skipIf(process.platform === 'win32')(
		'treats EACCES on cache file as a cache miss (fail-soft IO; POSIX-only)',
		async () => {
			// Per #125 review: cache IO must degrade, not abort the whole run.
			// Seed an entry, then revoke read permission on the cache file —
			// the next get() call should return null rather than throw EACCES.
			await cache.set(anonymous(EXAMPLE_URL), 200);
			const cacheFile = safePath.join(tempDir, CACHE_FILE);
			await fs.chmod(cacheFile, MODE_NO_PERMS);
			try {
				// Fresh instance to force re-read from disk.
				const newCache = new ExternalLinkCache(tempDir, 24);
				const result = await newCache.get(anonymous(EXAMPLE_URL));
				expect(result).toBeNull();
			} finally {
				// Restore perms so afterEach cleanup succeeds.
				await fs.chmod(cacheFile, MODE_RW_FILE);
			}
		},
	);

	it.skipIf(process.platform === 'win32')(
		'treats EACCES on cache directory as a no-op set (fail-soft IO; POSIX-only)',
		async () => {
			// Read-only parent dir → mkdir/writeFile fail with EACCES. set()
			// must complete without throwing; the in-memory cache still holds
			// the entry for the rest of this run, but the disk write is lost.
			await fs.chmod(tempDir, MODE_RO_OWNER);
			try {
				await expect(cache.set(anonymous(EXAMPLE_URL), 200)).resolves.toBeUndefined();
			} finally {
				await fs.chmod(tempDir, MODE_RW_OWNER);
			}
		},
	);

	// The `no-blind-catch` split: fail-soft covers the FILESYSTEM refusing and a
	// corrupt file (pinned above). A `TypeError` from inside the load or save
	// path is a bug, and a bug absorbed as an empty cache re-fetches the
	// internet on every run while reporting nothing.
	it('propagates a non-filesystem error from the load rather than reading it as an empty cache', async () => {
		const bug = new TypeError('simulated defect inside readFile');
		const readFile = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(bug);
		try {
			await expect(cache.get(anonymous(EXAMPLE_URL))).rejects.toBe(bug);
		} finally {
			readFile.mockRestore();
		}
	});

	it('propagates a non-filesystem error from the save rather than dropping the write', async () => {
		const bug = new TypeError('simulated defect inside writeFile');
		const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(bug);
		try {
			await expect(cache.set(anonymous(EXAMPLE_URL), 200)).rejects.toBe(bug);
		} finally {
			writeFile.mockRestore();
		}
	});

	describe('results that overlap', () => {
		it('keeps every result of overlapping writes on disk', async () => {
			await cache.getStats(); // Loaded already, so only the writes overlap.

			await setAll(cache);

			expect(await countOnDisk(tempDir)).toBe(RUN_SIZE);
		});

		it('keeps a later result when an earlier write is slow', async () => {
			const write = holdFirstWrite();
			try {
				const slow = cache.set(anonymous(EXAMPLE_URL), 200);
				await write.begun;
				const later = cache.set(anonymous(GITHUB_URL), 200);
				// Give a writer that does not wait its turn every chance to finish first.
				for (let turn = 0; turn < 50; turn += 1) await fs.stat(tempDir);
				write.release();
				await Promise.all([slow, later]);
			} finally {
				write.restore();
			}

			expect(await countOnDisk(tempDir)).toBe(2);
		});

		it('never has two writes of the file in flight', async () => {
			await cache.getStats();
			const original = fs.writeFile.bind(fs);
			let inFlight = 0;
			let most = 0;
			const writeFile = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
				inFlight += 1;
				most = Math.max(most, inFlight);
				await original(...args);
				inFlight -= 1;
			});
			try {
				await setAll(cache);
			} finally {
				writeFile.mockRestore();
			}

			expect(most).toBe(1);
		});

		it('keeps every result in memory when the first lookups overlap', async () => {
			await setAll(cache);

			expect(await cache.getStats()).toEqual({ total: RUN_SIZE, expired: 0 });
		});

		it('reads the file once for lookups that overlap', async () => {
			const readFile = vi.spyOn(fs, 'readFile');
			try {
				await Promise.all(RUN_URLS.map((url) => cache.get(anonymous(url))));
				expect(readFile).toHaveBeenCalledTimes(1);
			} finally {
				readFile.mockRestore();
			}
		});

		it('writes a burst of results once', async () => {
			const writeFile = vi.spyOn(fs, 'writeFile');
			try {
				await setAll(cache);
				expect(writeFile).toHaveBeenCalledTimes(1);
			} finally {
				writeFile.mockRestore();
			}
		});

		it('combines results that arrive during a write into the next one', async () => {
			const write = holdFirstWrite();
			try {
				const first = cache.set(anonymous(EXAMPLE_URL), 200);
				await write.begun;
				const later = setAll(cache);
				write.release();
				await Promise.all([first, later]);
				expect(write.calls()).toBe(2);
			} finally {
				write.restore();
			}

			expect(await countOnDisk(tempDir)).toBe(RUN_SIZE + 1);
		});

		it('keeps the entries of another instance on the same file', async () => {
			const other = new ExternalLinkCache(tempDir, 24);
			await Promise.all([cache.getStats(), other.getStats()]);

			await cache.set(anonymous(EXAMPLE_URL), 200);
			await other.set(anonymous(GITHUB_URL), 200);

			await expectBothStored(tempDir);
		});

		it('stores again what another process overwrote', async () => {
			const other = new ExternalLinkCache(tempDir, 24);
			const write = holdFirstWrite();
			try {
				// The other one has read the file and not yet replaced it when this one stores.
				const overwriting = other.set(anonymous(GITHUB_URL), 200);
				await write.begun;
				await cache.set(anonymous(EXAMPLE_URL), 200);
				write.release();
				await overwriting;
			} finally {
				write.restore();
			}
			expect(await countOnDisk(tempDir)).toBe(1);

			await cache.set(anonymous(BROKEN_URL), 404);

			await expectBothStored(tempDir);
			expect(await countOnDisk(tempDir)).toBe(3);
		});

		it('does not store again what it cleared', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 200);
			await cache.clear();
			await cache.set(anonymous(GITHUB_URL), 200);

			await expectOnlyGithubStored(tempDir);
		});

		it('clears a result whose write is still in flight', async () => {
			const write = holdFirstWrite();
			try {
				const storing = cache.set(anonymous(EXAMPLE_URL), 200);
				await write.begun;
				const clearing = cache.clear();
				write.release();
				await Promise.all([storing, clearing]);
			} finally {
				write.restore();
			}

			expect(await cache.get(anonymous(EXAMPLE_URL))).toBeNull();
			expect(await countOnDisk(tempDir)).toBe(0);
		});

		it('clears what another instance stored since this one loaded', async () => {
			await cache.getStats();
			await new ExternalLinkCache(tempDir, 24).set(anonymous(EXAMPLE_URL), 200);

			await cache.clear();

			expect(await countOnDisk(tempDir)).toBe(0);
		});
	});

	describe('a dropped result', () => {
		const at = (milliseconds: number): void => { vi.setSystemTime(milliseconds); };
		const START = Date.UTC(2026, 0, 1);
		const freshRead = (): ReturnType<ExternalLinkCache['get']> => new ExternalLinkCache(tempDir, 24).get(anonymous(EXAMPLE_URL));

		beforeEach(() => {
			vi.useFakeTimers({ toFake: ['Date'] });
			at(START);
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it('answers neither this run nor the next, and leaves the others', async () => {
			await setAll(cache);
			await cache.set(anonymous(EXAMPLE_URL), 200);
			at(START + 1);

			await cache.drop(anonymous(EXAMPLE_URL));

			expect(await cache.get(anonymous(EXAMPLE_URL))).toBeNull();
			expect(await freshRead()).toBeNull();
			expect(await countOnDisk(tempDir)).toBe(RUN_SIZE);
		});

		it('is one another instance stored after this one loaded', async () => {
			await cache.getStats();
			await new ExternalLinkCache(tempDir, 24).set(anonymous(EXAMPLE_URL), 200);
			at(START + 1);

			await cache.drop(anonymous(EXAMPLE_URL));

			expect(await freshRead()).toBeNull();
		});

		it('is not stored again by the instance that stored it', async () => {
			const other = new ExternalLinkCache(tempDir, 24);
			await other.set(anonymous(EXAMPLE_URL), 200);
			at(START + 1);
			await cache.drop(anonymous(EXAMPLE_URL));

			// Each write adds all its instance has stored, the dropped result included.
			await other.set(anonymous(GITHUB_URL), 200);

			expect(await freshRead()).toBeNull();
			expect(await countOnDisk(tempDir)).toBe(1);
		});

		it('leaves a newer result of another instance, whichever writes last', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 404);
			at(START + 1);
			await cache.drop(anonymous(EXAMPLE_URL));
			at(START + 2);
			await new ExternalLinkCache(tempDir, 24).set(anonymous(EXAMPLE_URL), 200);

			await cache.set(anonymous(GITHUB_URL), 200);

			expect((await freshRead())?.statusCode).toBe(200);
		});

		it('can be stored again, at the same moment too', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 200);
			await cache.drop(anonymous(EXAMPLE_URL));

			await cache.set(anonymous(EXAMPLE_URL), 404);

			expect((await freshRead())?.statusCode).toBe(404);
		});

		it('writes nothing when there is none', async () => {
			await cache.drop(anonymous(EXAMPLE_URL));
			expect(await fs.readdir(tempDir)).toEqual([]);

			await cache.set(anonymous(GITHUB_URL), 200);
			const writeFile = vi.spyOn(fs, 'writeFile');
			try {
				await cache.drop(anonymous(EXAMPLE_URL));
				expect(writeFile).not.toHaveBeenCalled();
			} finally {
				writeFile.mockRestore();
			}
		});
	});

	describe('a write that fails', () => {
		const refusal = (): Error => Object.assign(new Error('refused'), { code: 'ENOSPC', syscall: 'write' });

		it.each([
			['a clear', (): Promise<void> => cache.clear()],
			['a drop', (): Promise<void> => cache.drop(anonymous(EXAMPLE_URL))],
		])('leaves %s to the next write', async (_label, change) => {
			await cache.set(anonymous(EXAMPLE_URL), 200);
			const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(refusal());
			try {
				await change();
				expect(writeFile).toHaveBeenCalledTimes(1);
				expect(await countOnDisk(tempDir)).toBe(1);

				await cache.set(anonymous(GITHUB_URL), 200);
			} finally {
				writeFile.mockRestore();
			}

			await expectOnlyGithubStored(tempDir);
		});

		it('resolves, and a later write stores its result too', async () => {
			const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(refusal());
			try {
				await cache.set(anonymous(EXAMPLE_URL), 200);
				await cache.set(anonymous(GITHUB_URL), 200);
			} finally {
				writeFile.mockRestore();
			}

			await expectBothStored(tempDir);
		});

		it('does not stop the writes waiting behind a defect', async () => {
			const bug = new TypeError('simulated defect inside writeFile');
			const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(bug);
			try {
				const failing = cache.set(anonymous(EXAMPLE_URL), 200);
				await expect(failing).rejects.toBe(bug);
				await cache.set(anonymous(GITHUB_URL), 200);
			} finally {
				writeFile.mockRestore();
			}

			expect(await new ExternalLinkCache(tempDir, 24).get(anonymous(GITHUB_URL))).not.toBeNull();
		});

		it('keeps the newer result another instance stored in the meantime', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const writeFile = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(refusal());
			try {
				await cache.set(anonymous(EXAMPLE_URL), 404);
				vi.setSystemTime(Date.now() + 1000);
				await new ExternalLinkCache(tempDir, 24).set(anonymous(EXAMPLE_URL), 200);
				await cache.set(anonymous(GITHUB_URL), 200);

				const stored = await new ExternalLinkCache(tempDir, 24).get(anonymous(EXAMPLE_URL));
				expect(stored?.statusCode).toBe(200);
			} finally {
				writeFile.mockRestore();
				vi.useRealTimers();
			}
		});

		it('leaves the file whole and no temporary file behind', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 200);
			const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(refusal());
			try {
				await cache.set(anonymous(GITHUB_URL), 200);
				expect(rename).toHaveBeenCalledTimes(1);
			} finally {
				rename.mockRestore();
			}

			expect(await fs.readdir(tempDir)).toEqual([CACHE_FILE]);
			expect(await new ExternalLinkCache(tempDir, 24).get(anonymous(EXAMPLE_URL))).not.toBeNull();
		});

		it('does not replace a file it could not read back', async () => {
			await cache.set(anonymous(EXAMPLE_URL), 200);
			const refused = Object.assign(new Error('refused'), { code: 'EACCES', syscall: 'open' });
			const readFile = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(refused);
			try {
				await cache.set(anonymous(GITHUB_URL), 200);
				expect(readFile).toHaveBeenCalledTimes(1);
			} finally {
				readFile.mockRestore();
			}

			expect(await new ExternalLinkCache(tempDir, 24).get(anonymous(EXAMPLE_URL))).not.toBeNull();
		});
	});

	it('drops an expired entry without a write, and the next write leaves it out', async () => {
		const hour = 60 * 60 * 1000;
		await writeRawCache(tempDir, {
			[entryKey(BROKEN_URL)]: { statusCode: 404, timestamp: Date.now() - 25 * hour },
		});
		const writeFile = vi.spyOn(fs, 'writeFile');
		try {
			expect(await cache.get(anonymous(BROKEN_URL))).toBeNull();
			expect(await cache.getStats()).toEqual({ total: 0, expired: 0 });
			expect(writeFile).not.toHaveBeenCalled();
		} finally {
			writeFile.mockRestore();
		}

		await cache.set(anonymous(EXAMPLE_URL), 200);
		expect(await new ExternalLinkCache(tempDir, 24).getStats()).toEqual({ total: 1, expired: 0 });
	});

	it('leaves the entries a zero-lifetime run may not read, and stores its own results', async () => {
		const hour = 60 * 60 * 1000;
		const fresh = { statusCode: 200, timestamp: Date.now() - hour };
		const old = { ...fresh, timestamp: Date.now() - 25 * hour };
		await writeRawCache(tempDir, {
			[entryKey(EXAMPLE_URL)]: fresh,
			[entryKey(GITHUB_URL)]: fresh,
			[entryKey('https://old.example.com')]: old,
		});
		const uncached = new ExternalLinkCache(tempDir, 0);

		expect(await uncached.get(anonymous(EXAMPLE_URL))).toBeNull();
		expect(await uncached.get(anonymous(GITHUB_URL))).toBeNull();
		await uncached.set(anonymous(EXAMPLE_URL), 404);

		expect(await cache.get(anonymous(GITHUB_URL))).toEqual(fresh);
		expect((await cache.get(anonymous(EXAMPLE_URL)))?.statusCode).toBe(404);
		expect(await cache.getStats()).toEqual({ total: 2, expired: 0 });
	});

	it('does not read an entry dated in the future, and counts it as expired', async () => {
		const checked = { statusCode: 404, timestamp: Date.now() + 1e9 };
		await writeRawCache(tempDir, { [entryKey(EXAMPLE_URL)]: checked });

		expect(await cache.getStats()).toEqual({ total: 1, expired: 1 });
		expect(await cache.get(anonymous(EXAMPLE_URL))).toBeNull();

		await cache.set(anonymous(GITHUB_URL), 200);
		expect(await countOnDisk(tempDir)).toBe(1);
	});

	it('replaces a stored entry dated in the future', async () => {
		// Newest wins, but a wrong clock must not pin a verdict no later check can replace.
		await writeRawCache(tempDir, {
			[entryKey(EXAMPLE_URL)]: { statusCode: 404, timestamp: Date.now() + 1e9 },
		});

		await cache.set(anonymous(EXAMPLE_URL), 200);

		const stored = await new ExternalLinkCache(tempDir, 24).get(anonymous(EXAMPLE_URL));
		expect(stored?.statusCode).toBe(200);
	});

	it('should clear all cache entries', async () => {
		// Add some entries
		await cache.set(anonymous(EXAMPLE_URL), 200);
		await cache.set(anonymous(GITHUB_URL), 200);

		// Clear cache
		await cache.clear();

		// All entries should be gone
		expect(await cache.get(anonymous(EXAMPLE_URL))).toBeNull();
		expect(await cache.get(anonymous(GITHUB_URL))).toBeNull();
	});

	it('should get cache statistics', async () => {
		// Initially empty
		let stats = await cache.getStats();
		expect(stats.total).toBe(0);
		expect(stats.expired).toBe(0);

		// Add fresh entries
		await cache.set(anonymous(EXAMPLE_URL), 200);
		await cache.set(anonymous(GITHUB_URL), 200);

		stats = await cache.getStats();
		expect(stats.total).toBe(2);
		expect(stats.expired).toBe(0);

		// Add expired entry using fake timers for deterministic expiry
		vi.useFakeTimers();
		try {
			const shortCache = new ExternalLinkCache(tempDir, 0);
			await shortCache.set(anonymous(BROKEN_URL), 404);

			// Advance time by 1ms to ensure TTL=0 entry expires
			vi.advanceTimersByTime(1);

			stats = await shortCache.getStats();
			expect(stats.total).toBeGreaterThan(0);
			expect(stats.expired).toBeGreaterThan(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('should handle cache directory creation', async () => {
		// Test with non-existent directory
		const newDir = safePath.join(tempDir, 'nested', 'cache');
		const newCache = new ExternalLinkCache(newDir, 24);

		// Should create directory and work normally
		await newCache.set(anonymous(EXAMPLE_URL), 200);
		const result = await newCache.get(anonymous(EXAMPLE_URL));

		expect(result).not.toBeNull();
		expect(result?.statusCode).toBe(200);
	});
});
