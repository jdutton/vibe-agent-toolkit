/**
 * One writer process, for the cross-process arms of the store integration test.
 *
 * A separate **process**, not a worker thread, on purpose: POSIX advisory locks
 * are held per process, and SQLite arbitrates two connections inside one process
 * through its own machinery rather than through the file locks a second process
 * would take. A thread-based harness would exercise a different code path and
 * report a pass that says nothing about the claim being tested.
 *
 * Imports the built packages rather than the source, because this runs under
 * plain `node` with no TypeScript loader — which is why the package's own
 * `build` is a dependency of `test:integration` (see `turbo.json`).
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> <mode> <iterations> [retention]
 *   mode `distinct`  — write `iterations` blobs and one extent, all this
 *                      writer's own, so the parent can count for loss
 *   mode `contended` — rewrite ONE shared extent `iterations` times, so a
 *                      concurrent reader can look for a torn read
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> covering <blobTierBudgetBytes> <barrier> <peers> <keys>
 *   mode `covering`  — one run's blob write: read the tier for `keys` (comma
 *                      separated) and call each key with a `blobs` row covered,
 *                      wait until `peers` writers have read (a `<writerId>.ready`
 *                      file each under `barrier`), then write every key through
 *                      the port with that coverage
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> covering-rowsets <rowSetTierBudgetBytes> <barrier> <peers> <coverable> <extracted>
 *   mode `covering-rowsets` — one run's row-set write: read the tier for the
 *                      contract row sets of `coverable` (comma-separated seeds),
 *                      call the present ones covered, wait for `peers` writers as
 *                      `covering` does, then write a covered one's head row and
 *                      every other row set whole, `extracted` included
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> rowsets-killed|blobs-killed <rows> <statement>
 *   mode `rowsets-killed` - write four row sets of `rows` nodes each twice, the process killed
 *                      (SIGKILL) inside the second write's transaction, halfway through the runs of
 *                      the SQL starting with `statement`
 *   mode `blobs-killed` - the same of four content keys of `rows` references each
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> extents-killed <rows> <statement>
 *   mode `extents-killed` - write four trees of `rows` rows a table, each half of the one before,
 *                      one write each, the process killed (SIGKILL) inside the last one's
 *                      transaction, halfway through the runs of the SQL starting with `statement`
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> reduces <answers>
 *   mode `reduces`   - write `answers` stored reduce answers, one write each, keys `shared-<n>`
 *                      (the same keys in every writer, so the writers overlap on them) and
 *                      `own-<writerId>-<n>`, all over the same shared subjects
 *
 * Usage: node store-writer-child.mjs <directory> <writerId> reduces-killed
 *   mode `reduces-killed` - write answer `whole` normally, then answer `torn` with the process
 *                      killed (SIGKILL, from the writer's own `afterRows` hook) after the `torn`
 *                      rows are inserted and before its document and ledger row are
 *
 * `retention` is `retainedExtentsPerRoot`, and it is a parameter because the
 * `distinct` arm writes one tree PER WRITER under a single root. That arm asks
 * whether a concurrent write LOSES rows — the failure that rejected `pglite`,
 * where four writers dropped 100–150 of 250 rows and every process exited 0 —
 * and eviction dropping the oldest tree on purpose is a different event with the
 * same shape from the outside. The parent hands a retention that admits every
 * writer so the arm keeps measuring contention rather than retention; the
 * retention policy itself is pinned in `test/store.test.ts`.
 */

import { readdirSync, writeFileSync } from 'node:fs';
import { StatementSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

import { DEFAULT_BLOB_TIER_BUDGET_BYTES, DEFAULT_REDUCE_TIER_BUDGET_BYTES, DEFAULT_ROW_SET_TIER_BUDGET_BYTES, openSqliteFactStore } from '@vibe-agent-toolkit/projection-sqlite';
import { writeReducesForTest } from '@vibe-agent-toolkit/projection-sqlite/testing';
import { rowSetIdText } from '@vibe-agent-toolkit/resources';
import { contractReduceSubject, contractReduceWrite, contractRowSet, contractRowSetId, testContentKey } from '@vibe-agent-toolkit/resources/testing';
import { forEachInOrder, safePath } from '@vibe-agent-toolkit/utils';

const [directory, writerId, mode, iterationsRaw, retentionRaw] = process.argv.slice(2);
const iterations = Number(iterationsRaw);

/** How long a `covering` writer waits for its peers before giving up. */
const BARRIER_DEADLINE_MS = 15_000;

/** This writer's `index`th content key; the parent derives the same keys to count them. */
function key(writer, index) {
  return testContentKey('markdown', `${writer}${index}`);
}

/** One key's rows: a `blobs` row and one `claude-code` harness pair; the other blob tables stay empty. */
function blobBundle(contentKey) {
  return {
    blobs: [{
      contentKey,
      bytes: 1,
      encoding: 'utf-8',
      encodingSource: 'assumed',
      replacementCharacters: 0,
      tokenEstimate: 1,
      frontmatter: null,
      frontmatterValue: null,
      frontmatterError: null,
      frontmatterNotAMapping: false,
      anchors: [],
      wordCount: 1,
      proseCodeUnits: 1,
      codeBlockCodeUnits: 0,
      linkCount: 0,
      headingCount: 0,
      sectionCount: 0,
      findingCount: 0,
    }],
    blobReferences: [],
    blobSections: [],
    blobConditions: [],
    harnessBlobFacts: [{ blob: contentKey, harness: 'claude-code', injectedBytes: 1, injectedTokens: 1, paths: null }],
    harnessBlobImports: [],
  };
}

/**
 * An extent whose two tables always carry the SAME number of rows.
 *
 * That equality is what a torn read breaks: a reader seeing one table replaced
 * and the other not observes a count mismatch, which no committed state can
 * produce.
 */
function extentBundle(rootId, count) {
  return {
    roots: Array.from({ length: count }, (_, index) => ({ id: `${rootId}-${index}`, path: `/corpus/${index}` })),
    resources: [],
    resourceRealizations: [],
    resourceExtents: [],
    resourceTags: [],
    realizationConditions: [],
    resolutionContexts: [],
    zoneProvenance: Array.from({ length: count }, (_, index) => ({
      contextId: `ctx-${index}`,
      contributorId: `contributor-${index}`,
      parameterSet: null,
      extentDigest: `digest-${index}`,
    })),
  };
}

/** The rows of several keys as one bundle. */
function mergedBundle(contentKeys) {
  const merged = {};
  for (const contentKey of contentKeys) {
    for (const [table, rows] of Object.entries(blobBundle(contentKey))) merged[table] = [...(merged[table] ?? []), ...rows];
  }
  return merged;
}

/** Wait until `peers` writers have each left a ready file under `barrier`. */
async function awaitPeers(barrier, peers, deadline = Date.now() + BARRIER_DEADLINE_MS) {
  if (readdirSync(barrier).filter((name) => name.endsWith('.ready')).length >= peers) return;
  if (Date.now() > deadline) throw new Error(`writer ${writerId}: the barrier never filled`);
  await sleep(2);
  await awaitPeers(barrier, peers, deadline);
}

/** One run's blob write against a store other writers share: read, decide coverage, barrier, write. */
async function coveringWrite() {
  const [, , , budget, barrier, peers, keysRaw] = process.argv.slice(2);
  const held = keysRaw.split(',');
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: Number(budget), rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  try {
    const read = (await store.readBlobFacts(held, { tables: ['blobs'], referenceForms: 'all' })).rows;
    const covered = read.blobs.map((row) => row.contentKey);
    writeFileSync(safePath.join(barrier, `${writerId}.ready`), '');
    await awaitPeers(barrier, Number(peers));
    await store.writeBlobFacts({
      rows: mergedBundle(held),
      coveredAtRead: covered,
      narrowAtRead: [],
      settledAtRead: covered.map((contentKey) => ({ contentKey, harness: 'claude-code' })),
    });
  } finally {
    await store.close();
  }
}

/** Several members' rows as one bundle, table by table. */
function mergedTables(bundles) {
  const merged = {};
  for (const bundle of bundles) {
    for (const [table, rows] of Object.entries(bundle)) {
      merged[table] ??= [];
      merged[table].push(...rows);
    }
  }
  return merged;
}

/**
 * One run's row-set write against a store other writers share: read the row sets it may serve,
 * call the held ones covered, barrier, then write the rest and the row sets it extracted, whole.
 */
async function coveringRowSetWrite() {
  const [, , , budget, barrier, peers, coverableRaw, extractedRaw] = process.argv.slice(2);
  const coverable = coverableRaw.split(',').map((seed) => contractRowSetId(seed));
  const extracted = extractedRaw.split(',').map((seed) => contractRowSetId(seed));
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: Number(budget), reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  try {
    const held = await store.readRowSets(coverable, { tables: ['dataFiles'] });
    const covered = coverable.filter((id) => held.has(rowSetIdText(id)));
    const absent = coverable.filter((id) => !held.has(rowSetIdText(id)));
    writeFileSync(safePath.join(barrier, `${writerId}.ready`), '');
    await awaitPeers(barrier, Number(peers));
    await store.writeRowSets({ sets: [...absent, ...extracted].map((id) => contractRowSet(id)), coveredAtRead: covered, restampsCovered: true });
  } finally {
    await store.close();
  }
}

/** One row set of `nodes` string nodes: the contract row set, its one node repeated by ordinal. */
function wideRowSet(id, nodes) {
  const { rows } = contractRowSet(id);
  const [template] = rows.dataNodes;
  return {
    id,
    rows: {
      ...rows,
      dataFiles: rows.dataFiles.map((row) => ({ ...row, nodeCount: nodes })),
      dataNodes: Array.from({ length: nodes }, (_, ordinal) => ({ ...template, ordinal })),
    },
  };
}

/**
 * Count the runs of the SQL starting with `statement`, and kill the process inside a later write.
 *
 * @returns `reset` starts a count; `killAtHalf` arms the kill halfway through as many runs as were counted since
 */
function killerOf(statement) {
  let runs = 0;
  let killAt = Infinity;
  // `get` too: a write that answers a row (`RETURNING`) runs through it.
  for (const method of ['run', 'get']) {
    const original = StatementSync.prototype[method];
    StatementSync.prototype[method] = function counted(...values) {
      const result = original.apply(this, values);
      if (this.sourceSQL.startsWith(statement)) {
        runs += 1;
        if (runs >= killAt) process.kill(process.pid, 'SIGKILL');
      }
      return result;
    };
  }
  return {
    reset: () => { runs = 0; },
    killAtHalf: () => {
      killAt = Math.ceil(runs / 2);
      runs = 0;
    },
  };
}

/** One blob's bundle with `count` references: one repeated by ordinal. */
function wideBlob(contentKey, count) {
  const reference = {
    blob: contentKey, rawRef: './a.md', text: null, line: 1, column: null, startOffset: 0, endOffset: 1, astIndex: 0, syntacticForm: 'markdown-link',
    hasExtension: true, leadingAt: false, slashCount: 1, variableExpansion: null, inCodeSpan: false, inFence: false,
  };
  return { ...blobBundle(contentKey), blobReferences: Array.from({ length: count }, (_, ordinal) => ({ ...reference, ordinal })) };
}

/**
 * Write four members twice, the process dying inside the second write.
 *
 * @param write - Writes the members of four seeds, each of `iterations` rows, as one write
 */
async function membersKilled(write) {
  const killer = killerOf(process.argv[6]);
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  const seeds = (name) => [0, 1, 2, 3].map((slot) => `${writerId}-${name}-${slot}`);
  await write(store, seeds('whole'));
  killer.killAtHalf();
  await write(store, seeds('torn'));
}

const writeWideRowSets = (store, seeds) => store.writeRowSets({
  sets: seeds.map((seed) => wideRowSet(contractRowSetId(seed), iterations)), coveredAtRead: [], restampsCovered: true,
});

const writeWideBlobs = (store, seeds) => store.writeBlobFacts({
  rows: mergedTables(seeds.map((seed) => wideBlob(testContentKey('markdown', seed), iterations))), coveredAtRead: [], narrowAtRead: [], settledAtRead: [],
});

/** The one root every extent writer files its trees under. */
const SHARED_ROOT = 'root-shared';

/**
 * File four trees, the process dying inside the fourth write. Each tree is a window half a tree
 * further along the same rows, so the fourth adds rows, shares some and evicts the oldest tree.
 *
 * The third write says how often the statement runs in one; the fourth is killed at half of that,
 * or at the first run of a statement only an evicting write makes.
 */
async function extentsKilled() {
  const killer = killerOf(process.argv[6]);
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  const file = async (write) => {
    const from = Math.floor((iterations * write) / 2);
    const all = extentBundle('r', from + iterations);
    const rows = { ...all, roots: all.roots.slice(from), zoneProvenance: all.zoneProvenance.slice(from) };
    await store.writeExtent({ rootId: SHARED_ROOT, treeHash: `tree-${writerId}-${write}` }, rows);
  };
  await file(0);
  await file(1);
  killer.reset();
  await file(2);
  killer.killAtHalf();
  await file(3);
}

/** The subjects every reduce writer answers: few, so the writers' answers share them. */
const REDUCE_SUBJECTS = [0, 1, 2].map((slot) => contractReduceSubject(`packages/p${slot}/tsconfig.json`, 'shared-anchor'));

/** Write `answers` reduce answers, one transaction each: some keys every writer writes, some only this one. */
async function reduceWrites() {
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  try {
    const indexes = Array.from({ length: iterations }, (_, index) => index);
    await forEachInOrder(indexes, async (index) => {
      const subject = REDUCE_SUBJECTS[index % REDUCE_SUBJECTS.length];
      await store.writeReduces([contractReduceWrite(`shared-${index}`, subject, `shared-${index}`)], []);
      await store.writeReduces([contractReduceWrite(`own-${writerId}-${index}`, subject)], []);
    });
  } finally {
    await store.close();
  }
}

/** One answer whole, then one the process dies in the middle of writing. */
async function reducesKilled() {
  const store = openSqliteFactStore({ directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined });
  await store.writeReduces([contractReduceWrite('whole', REDUCE_SUBJECTS[0])], []);
  writeReducesForTest(store, [contractReduceWrite('torn', REDUCE_SUBJECTS[1])], { afterRows: () => process.kill(process.pid, 'SIGKILL') });
}

/** The `distinct` and `contended` arms: `iterations` writes, in order. */
async function repeatedWrites() {
  const store = openSqliteFactStore(
    retentionRaw === undefined
      ? { directory, blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined }
      : { directory, retainedExtentsPerRoot: Number(retentionRaw), blobTierBudgetBytes: DEFAULT_BLOB_TIER_BUDGET_BYTES, rowSetTierBudgetBytes: DEFAULT_ROW_SET_TIER_BUDGET_BYTES, reduceTierBudgetBytes: DEFAULT_REDUCE_TIER_BUDGET_BYTES, onTierPastBudget: () => undefined },
  );
  try {
    // In order: each write is one transaction, and the contention under test is between processes, not
    // between this writer's own writes — overlapping them would measure something else.
    const indexes = Array.from({ length: iterations }, (_, index) => index);
    if (mode === 'distinct') {
      await forEachInOrder(indexes, (index) =>
        store.writeBlobFacts({ rows: blobBundle(key(writerId, index)), coveredAtRead: [], narrowAtRead: [], settledAtRead: [] }),
      );
      await store.writeExtent({ rootId: SHARED_ROOT, treeHash: `tree-${writerId}` }, extentBundle('r', 1));
    } else {
      // Alternate the row count so a stale half is detectable rather than
      // accidentally matching the fresh half.
      await forEachInOrder(indexes, (index) =>
        store.writeExtent({ rootId: SHARED_ROOT, treeHash: 'tree-contended' }, extentBundle('r', (index % 3) + 1)),
      );
    }
  } finally {
    await store.close();
  }
}

if (mode === 'covering') await coveringWrite();
else if (mode === 'covering-rowsets') await coveringRowSetWrite();
else if (mode === 'reduces') await reduceWrites();
else if (mode === 'reduces-killed') await reducesKilled();
else if (mode === 'rowsets-killed') await membersKilled(writeWideRowSets);
else if (mode === 'blobs-killed') await membersKilled(writeWideBlobs);
else if (mode === 'extents-killed') await extentsKilled();
else await repeatedWrites();
