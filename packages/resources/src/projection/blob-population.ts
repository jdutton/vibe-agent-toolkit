/**
 * The blob-derivation stage: the step that turns the base stratum's
 * `contentKey` columns into the blob-keyed tables.
 *
 * ## Why this exists as its own stage
 *
 * `blobRowFor`, `blobConditionsFor`, `blobSectionsFor` and `blobReferencesFor`
 * are pure assemblers over one `ParseResult`, and `ProjectionBuilder` has an
 * `add*` for each of their outputs — but nothing joined the two. Without this
 * stage `populate()` returns a projection whose `blobs`, `blob_references`,
 * `blob_sections` and `blob_conditions` tables are **empty**, and that is not
 * merely incomplete: `ClosureExtentContributor` defines an extent by walking
 * `blob_references` joined through realizations, so every closure extent would
 * be its declared root and nothing else, the fixpoint would converge on
 * iteration one, and `populate()` would report success. A skill extent would
 * contain its `SKILL.md` and none of the files it links to.
 *
 * ## Why between the strata, and not inside either one
 *
 * The base contributors are what enumerate realizations, and a realization is
 * what carries a `contentKey`. The closure stratum is what *reads*
 * `blob_references`. A stage between them is the only position that has the
 * inputs and precedes the consumers. It is deliberately **not** a contributor:
 * it declares no extent, so it has no `resolution_contexts` row to attach a
 * `zone_provenance` digest to, and inventing one would claim an extent that
 * does not exist.
 *
 * It runs **once per closure iteration — never**. A closure contributor only
 * ever re-realizes paths the base already realized (`{...first, extentId}`), so
 * it cannot introduce a content key this stage has not already seen.
 *
 * The merge driver does run it a **second** time, strictly after the fixpoint
 * has converged, and only when something promoted a `deferred` realization
 * during the closure stratum. That is the one way a content key can appear
 * after the first run, and running the stage again is safe for the same reason
 * running it twice always was: a blob already present is skipped outright. See
 * `merge.ts` for why the two runs are reported separately rather than summed.
 *
 * ## Keyed on the blob, never on the path
 *
 * Derivation is once per distinct `contentKey`. That is the whole point of a
 * content-addressed blob layer — a file bundled into three skills is one blob
 * and four realizations — and deriving per realization would re-read and
 * re-parse the same bytes once per extent that realizes them.
 *
 * ## What is NOT re-observed
 *
 * The skip rules read the realization row's own columns (`contentState`, then
 * `isDirectory`, `exists`, `symlinkResolves`) rather than issuing a fresh
 * `stat`. A second `stat` could legitimately disagree with the row the base
 * already carries, and two answers for one path is worse than either.
 *
 * `contentState` is read **first**, and is the reason the column exists: a
 * null `contentKey` used to be re-explained here by reconstructing the cause
 * from three other columns, which meant "the read threw" and "nobody asked for
 * these bytes" were the same residue bucket. The base already decided; this
 * stage reports its decision instead of re-deriving it.
 *
 * ## Every keyed blob is derived — including the ones no parser reads
 *
 * There is no extension allowlist. `parserKindForPath` is VAT's single parser
 * discriminator and the base already ran it; its answer is recorded in the
 * content key's own prefix, so this stage reads the prefix rather than
 * re-deriving the routing (running the discriminator twice is exactly how the
 * parse route and the key's parse-route component drift apart).
 *
 * Since `mime-type.ts` began typing paths, that prefix has THREE values, and the
 * third — `none` — names the ABSENCE of a document parser. It is a third shape
 * here, not a fourth refusal:
 *
 * ```text
 *                      blobs row   estimateTokens   lexer   unified()
 *  markdown / html        yes           yes         yes*      yes
 *  none                   YES           YES         YES       no
 *  refused (NOT_TEXT…)    no            no          no        no
 *                                                   * markdown only; see blob-references.ts
 * ```
 *
 * ### Why a `none` blob still earns a row
 *
 * Because a refusal's shape is "no `blobs` row at all" — {@link prepareBlob}
 * answers with a {@link RefusedBlob} on every refusal path, and
 * {@link emitPreparedBlob} then records only its condition — and copying that
 * shape here would break accounting on the majority of files in a repository.
 * With no row there is no `tokenEstimate`; `whatLoadsAt` then reports
 * `tokens: null` and `sizeCliffOf` answers `unmeasured`. That is a live state,
 * reached the moment a CLAUDE.md imports a `.ts` file.
 *
 * ### Why it still runs the LEXER — the constraint that decides correctness
 *
 * **Route away from the PARSER, never from the lexer.** Measured on this
 * repository: of 51,783 `blob_references`, 2,432 are AST rows and ~46,600 are
 * `at-prefixed` (24,918), `bare-token` (21,687) and `env-anchored` (2,746) —
 * every one of them produced by `findLexicalReferences` over RAW SOURCE, with no
 * AST anywhere in the derivation. `reference-lexer.ts` exists precisely to find
 * the tokens a markdown AST is structurally blind to, and those live in scripts
 * far more than in prose.
 *
 * So dropping the lexer for `none` would decide, silently and permanently, that
 * a skill's bundled scripts can never be closure members — the exact
 * `files:`-blindness failure family the projection exists to make queryable.
 * What the `none` route drops instead is `remark-parse`, which over a `.ts` file
 * was never telling the truth anyway: 5,329 TypeScript and 713 JSON files parsed
 * as CommonMark produced 64.7% of one adopter tree's reference rows and **100%**
 * of its dangling-reference warnings. Deciding a blob is uninteresting is a
 * lens's job; this layer records shape.
 */

import { compareCodeUnits, countWork, safePath } from '@vibe-agent-toolkit/utils';
import type { TextProvenance } from '@vibe-agent-toolkit/utils/text';

import {
  type ContentKey,
  contentKeyParts,
  isWithheldKey,
  type KeyedContent,
  orderContentKeys,
  type ParsableContent,
} from '../content-key.js';
import type { ParseResult } from '../link-parser.js';
import { parseRefusal } from '../not-admitted.js';
import { type ParseDispatcher, driveInOrder, tallyParsable } from '../parse-dispatcher.js';
import { isParseLimitError, isParserThrewError, isPerRunParseRefusal, type PerRunParseRefusal } from '../parse-limits.js';
import type { BlobConditionRow } from '../schemas/projection-blobs.js';
import type { ResourceRealizationRow } from '../schemas/projection-resources.js';

import { BLOB_UNREADABLE, BLOB_CONTENT_CHANGED, BLOB_PARSE_FAILED, BLOB_PARSE_LIMIT_EXCEEDED, BLOB_PARSE_WORKER_DIED, BLOB_NOT_TEXT, BLOB_TEXT_WITHHELD } from './blob-condition-codes.js';
import { blobConditionsFor, blobRowFor, skillTextRowsFor } from './blob-facts.js';
import { blobReferencesFor } from './blob-references.js';
import { type BlobKeyRows, blobRowsByKey } from './blob-resource-facts.js';
import { blobSectionsFor } from './blob-sections.js';
import { isProjectionTable, storedRelationSpecs } from './derived-table-registry.js';
import { contentRoute, NOT_TEXT_MESSAGE } from './document-facts.js';
import { errorLabel } from './error-label.js';
import { parseFailedMessage } from './parse-failure.js';
import type { ProjectionBase, ProjectionBuilder } from './projection.js';
import type { RunContentSource } from './run-population.js';
import type { StoredBlobTier } from './store-hydration.js';
import type { BlobScopedRows } from './store.js';
import { fileTextColumns, isOfWithheldFile, refuseFileText } from './withheld-rows.js';

/**
 * What one run of {@link populateBlobs} did, and what it declined to do.
 *
 * Counters rather than a boolean, because the interesting claim about this
 * stage is quantitative. A heading or link with no position is never skipped
 * and never defaulted to line 1: it is a row with a null position, so nothing
 * about it needs counting here.
 */
export interface BlobPopulationResult {
  /** Distinct content keys that produced a `blobs` row in this run. */
  readonly blobsDerived: number;
  /**
   * Distinct content keys already present in the builder, left untouched.
   *
   * Non-zero only when the stage is run twice against one builder, which must
   * be a no-op: the closure stratum re-runs to a fixpoint and would never settle
   * if blob rows churned.
   */
  readonly blobsAlreadyPresent: number;
  /**
   * Distinct content keys the stored tier covers, whose stored rows were emitted
   * with no read and no parse (`BlobPopulationOptions.stored`). Disjoint from
   * {@link blobsDerived} and from every refusal bucket: a served refusal is the
   * stored one, re-emitted.
   */
  readonly blobsServed: number;
  /** Blobs whose bytes could not be read now — a {@link BLOB_UNREADABLE} row each. */
  readonly blobsUnreadable: number;
  /** Blobs whose bytes changed since enumeration — a {@link BLOB_CONTENT_CHANGED} row each. */
  readonly blobsContentChanged: number;
  /** Blobs the parser threw on — a {@link BLOB_PARSE_FAILED} row each. */
  readonly blobsParseFailed: number;
  /** Blobs whose parse was stopped at a limit — a {@link BLOB_PARSE_LIMIT_EXCEEDED} row each, never stored. */
  readonly blobsParseLimited: number;
  /** Blobs whose parse worker died holding them — a {@link BLOB_PARSE_WORKER_DIED} row each, never stored. */
  readonly blobsParseWorkerDied: number;
  /**
   * Blobs declined as binary before any parse — a {@link BLOB_NOT_TEXT} row each.
   *
   * Expected to be NON-zero on any real corpus that ships an image, an archive
   * or a PDF, and that is the point: this counter is what makes the refusal
   * auditable rather than a quiet speed-up. A corpus of pure text reports zero.
   */
  readonly blobsNotText: number;
  /**
   * Blobs derived with no document parser behind them — a `none.` key each.
   *
   * A **subset of {@link blobsDerived}**, never a peer of the four refusal
   * buckets above: these blobs have a row, a real `tokenEstimate`, real content
   * measures and their full complement of lexical `blob_references`. The only
   * thing they lack is the one thing a `text/x-typescript` file was never going
   * to yield honestly — an mdast.
   *
   * ## Why this is a COUNTER and not a `blob_conditions` row
   *
   * Because every column such a row could carry is a function of the key it
   * would be filed under. `blob` *is* the `none.<digest>` key, whose prefix
   * already says no parser ran; `code` and `severity` would be constants; `line`
   * is null; and `message` could only restate the code. "Which blobs did not get
   * a document parse" is answered exactly, per blob, by `contentKey LIKE
   * 'none.%'` — and answered better than a row could, because the prefix is the
   * same value that selected the route and is part of the key's identity
   * (content-key.ts), so it cannot drift from the routing the way a
   * separately-emitted row can.
   *
   * The "and WHY" half is the stronger argument. The interesting reason is the
   * MIME type — `mime-type.ts` exists so that 6,000 `.ts` files and 40
   * `.fraud-ingest-job` files do not read as "6,040 unparsed" — and a blob does
   * not have one. A blob has no path; the same bytes are legitimately realized
   * at `x.ts` and at `x.fraud-ingest-job`. A per-blob row asserting a type would
   * be a claim this layer is in no position to make, which is the argument
   * `mime-type.ts` itself opens with about `application/octet-stream`. Typing
   * belongs to the realization, which has a path.
   *
   * Volume then makes the `warning`-versus-`info` question moot rather than
   * close. Measured on this repository, 6,967 of 8,713 documents route to `none`
   * — a ratio that moves with every file added and has never been near a
   * minority. A `warning` on four documents in five is wallpaper within a day,
   * and it trains readers to ignore the table the four genuine refusal codes
   * depend on being read; an `info` row is the same five columns of restated key,
   * merely quieter. `describeBlobRefusals` deliberately does not report it
   * either, for the reason that module already gives about the `deferred`
   * content state: a line that fires on every run over every repository is not
   * a signal.
   */
  readonly blobsWithoutParser: number;
  /**
   * `contentState: 'none'` rows that name a directory.
   *
   * The three `none` sub-buckets below are still derived from the row's own
   * `isDirectory` / `exists` / `symlinkResolves` columns — `none` says *there
   * are no bytes here*, and which of the three shapes produced it is a real
   * distinction those columns already carry.
   */
  readonly realizationsSkippedDirectory: number;
  /** `contentState: 'none'` rows whose path does not exist. */
  readonly realizationsSkippedAbsent: number;
  /** `contentState: 'none'` rows whose symlink dangles. */
  readonly realizationsSkippedDanglingSymlink: number;
  /**
   * `contentState: 'unreadable'` rows — the read was attempted and it threw.
   *
   * The only bucket here that indicates something went **wrong** rather than
   * something is not a blob or was not asked for. Read off the state column
   * rather than reconstructed from the absence of the other three explanations,
   * which is what it used to be.
   */
  readonly realizationsSkippedUnkeyed: number;
  /**
   * `contentState: 'oversize'` rows — a file too large to decode into a JS
   * string, refused by size and never read.
   *
   * Its own bucket rather than a share of {@link realizationsSkippedUnkeyed}: the
   * file is readable, and reporting it as "unreadable" would send a reader to
   * check permissions on a file whose only problem is its size. A refusal all
   * the same — the file is in the corpus and has no blob — so
   * `describeBlobRefusals` reports it beside the unreadable count.
   */
  readonly realizationsSkippedOversize: number;
  /**
   * `contentState: 'deferred'` rows — bytes that exist and were deliberately
   * **not** read.
   *
   * Not a skip and not a warning: a nonzero value here is the demand-driven
   * keying design doing its job. `FilesystemExtentContributor` passes
   * `contentDemand: 'deferGitignored'` precisely so a gitignored path gets a
   * realization row without anyone paying to SHA-256 it — measured at 1.19 GB
   * of ignored tree against 40.8 MB of tracked source on a large adopter, which
   * is the whole cost this counter reports as avoided.
   *
   * It is named apart from the `realizationsSkipped*` family on purpose: those
   * describe bytes that could not be keyed, this describes bytes nobody has
   * asked for **yet**. A consumer that wants them calls
   * {@link ProjectionBuilder.ensureContentKey}, which promotes the row to
   * `keyed`; a second {@link populateBlobs} then derives its blob. Folding this
   * into a skip bucket would restore exactly the ambiguity `contentState` was
   * added to remove.
   */
  readonly realizationsContentDeferred: number;
  /**
   * Blobs whose decode produced at least one U+FFFD.
   *
   * The one counter here that describes a blob the stage **derived** rather than
   * one it declined, and it is here for that reason: a refusal is at least
   * visible as a missing row, while a mis-decode produces a complete, plausible,
   * queryable row whose text is garbage. Nothing else in this result set would
   * ever go non-zero for it.
   *
   * Counted at row-emission time, deliberately **after** the not-text
   * refusal (`looksBinary`, `document-facts.ts`). Counting it at read time would count every PNG, zip and PDF in the
   * corpus — their bytes are invalid UTF-8 by the megabyte — and a warning that
   * fires on every repository containing an image is wallpaper. What survives to
   * here is the population that actually reached the index.
   */
  readonly blobsDecodedWithReplacements: number;
  /**
   * Of those, how many had **no BOM**, so the encoding was a guess.
   *
   * The distinction that decides what a reader should do. With a BOM the
   * encoding is a fact and the replacements mean the file is genuinely corrupt;
   * without one they mean VAT probably read a windows-1252 or BOM-less UTF-16
   * document as UTF-8, and the remedy is to re-encode the source rather than to
   * repair it.
   */
  readonly blobsAssumedEncodingWithReplacements: number;
  /**
   * Total U+FFFD across those blobs — characters, not malformed byte runs.
   *
   * The magnitude, which the blob count alone cannot give: one replacement in a
   * 40 KB document is a stray byte, and 3,200 in the same document is a file
   * that was never UTF-8 at all.
   */
  readonly replacementCharacters: number;
}

/** The accumulator behind {@link BlobPopulationResult}. */
type MutableCounts = { -readonly [K in keyof BlobPopulationResult]: BlobPopulationResult[K] };

/** Options for {@link populateBlobs}. */
export interface BlobPopulationOptions {
  /**
   * The run's dispatcher: every blob parses on it, and its owner shuts it down.
   * Required, so no population opens a pool beside its run's. The parse cache
   * and the pool policy are the dispatcher's own.
   *
   * This stage deliberately adds **no** caching layer of its own: `ParseCache`
   * is already keyed on exactly the pair a parse is a function of (the bytes and
   * the parser), which is the same key this stage derives per blob, and it
   * outlives the process — the property that matters, since `vat validate`,
   * `vat verify` and `vat build` each spawn the binary once per phase. A second
   * in-process memo stacked on top would also hide the lower layer's hit rate,
   * making the cache's own correctness unobservable.
   */
  dispatcher: ParseDispatcher;
  /**
   * Where an uncovered blob's bytes are read: the run's one content source, the
   * one the harness pass reads through too.
   */
  content: RunContentSource;
  /**
   * What the store already holds for this run's keys. A key it covers is emitted
   * from its stored rows, in target order and through the same `builder.add*`
   * calls a parse would make, and is never read or parsed; every other key is.
   * Required: a run with no store passes `EMPTY_STORED_TIER`, and nothing defaults
   * to it.
   */
  stored: StoredBlobTier;
}

/** One blob to derive, and the path its bytes are read from. */
interface BlobTarget {
  /** The blob's content key, exactly as the realization row carries it. */
  contentKey: ContentKey;
  /** Root-relative path of the realization chosen to supply the bytes. */
  path: string;
}

/**
 * Derive every blob-keyed table from the realizations the base contributed.
 *
 * ## Deterministic, and idempotent
 *
 * Blobs are derived in **content-key order** and each blob's bytes are read
 * from the lexicographically first path that realizes it — never in enumeration
 * order. `crawlDirectory`'s directory route returns filesystem order, which
 * differs between ext4, APFS and NTFS, so letting it reach the row order would
 * make two machines produce two different (but equally "correct") projections.
 * Within a blob the assemblers' own ordinal contracts decide.
 *
 * Running it twice against one builder changes nothing: a blob whose row is
 * already present is skipped outright, and every `add*` de-duplicates anyway.
 *
 * **Concurrency does not weaken any of that.** Reading and parsing happen with a
 * bounded fan-out ({@link driveInOrder}) and may finish in any order; every
 * `builder.*` call happens afterwards, in target order, from
 * {@link emitPreparedBlob}. The row order is a function of the corpus and of
 * nothing else — not of the fan-out width, not of which worker answered first,
 * not of whether a pool ran at all.
 *
 * ## A failure is a row, never an abort
 *
 * A file readable at enumeration time can be unreadable now, and a blob routed
 * to the markdown parser can be anything at all. Either one produces a
 * `blob_conditions` row and the run continues — one permissions quirk on one
 * host must not destroy a whole population. But it is a *row*, not a silence:
 * a blob with no rows and no condition would be indistinguishable from a blob
 * that genuinely has nothing to say.
 *
 * @param builder - The builder to read realizations from and add blob rows to
 * @param options - The run's dispatcher, every blob's parse runs on
 * @returns What was derived and what was skipped, with a reason per bucket
 */
export async function populateBlobs(
  builder: ProjectionBuilder,
  options: BlobPopulationOptions,
): Promise<BlobPopulationResult> {
  const base = builder.base();
  const { dispatcher, content } = options;
  const counts = emptyCounts();

  for (const row of base.resourceRealizations) {
    if (row.contentKey === null) countUnkeyedRealization(row, counts);
  }

  const pending = pendingTargets(base, counts);
  const served = servedBlobs(options.stored, pending);
  // The run's dispatcher (a population's, shut down by it). A covered key goes
  // through the same ordered drive as a parsed one, so its rows land in target
  // order — the order a run that never read the store emits them in.
  await driveInOrder(
    pending,
    dispatcher,
    (target) => {
      const held = served.get(target.contentKey);
      return held === undefined ? prepareBlob(target, base, { dispatcher, content }) : Promise.resolve(held);
    },
    (prepared) => emitPreparedBlob(builder, prepared, counts),
    // The key's own parser kind is the routing record — see `contentKeyParts`,
    // the single authority so this cannot drift from what `prepareBlob`
    // decides, and which answers without touching the file. A served key reaches
    // no parser, so it is tallied as one that has none.
    tallyParsable(pending, (target) => (served.has(target.contentKey) ? 'none' : contentKeyParts(target.contentKey).parserKind)),
  );

  return counts;
}

/** A covered key: its stored rows, each table in the order a parse would emit them. */
interface ServedBlob {
  readonly outcome: 'served';
  readonly rows: BlobKeyRows;
}

/**
 * The stored rows of every pending key the tier covers, grouped and ordered by the one
 * {@link blobRowsByKey}.
 *
 * @param stored - What the run read of the stored tier
 * @param pending - The targets this run must emit
 * @returns The covered pending keys' rows, by key
 */
function servedBlobs(stored: StoredBlobTier, pending: readonly BlobTarget[]): Map<string, ServedBlob> {
  const byKey = blobRowsByKey(stored.rows);
  const served = new Map<string, ServedBlob>();
  for (const { contentKey } of pending) {
    const rows = byKey.get(contentKey);
    if (rows !== undefined && stored.covered.has(contentKey)) served.set(contentKey, { outcome: 'served', rows });
  }
  return served;
}

/**
 * Emit a covered key's stored rows, through the same calls and in the same order
 * as {@link emitBlobRows}, and count it served.
 *
 * @param builder - The builder to add rows to
 * @param held - The key's stored rows
 * @param counts - The accumulator
 */
function emitServedBlob(builder: ProjectionBuilder, { rows }: ServedBlob, counts: MutableCounts): void {
  if (rows.blob !== undefined) builder.addBlob(rows.blob);
  for (const row of rows.conditions) builder.addBlobCondition(row);
  for (const row of rows.sections) builder.addBlobSection(row);
  for (const row of rows.references) builder.addBlobReference(row);
  for (const row of rows.skillTextFacts) builder.addSkillTextFacts(row);
  for (const row of rows.skillTextMatches) builder.addSkillTextMatch(row);
  counts.blobsServed += 1;
  countWork('blob.storeServed', 1);
}

/**
 * The targets this run must actually derive, charging the ones it need not.
 *
 * Split out of the loop so the loop below receives a plain list: the drive claims
 * targets by INDEX and emits by index, and a `continue` in the middle of the
 * enumeration would make "the target at position n" a different blob on the two
 * sides.
 *
 * @param base - The projection built so far
 * @param counts - The accumulator; charges {@link BlobPopulationResult.blobsAlreadyPresent}
 * @returns The targets with no `blobs` row yet, in content-key order
 */
function pendingTargets(base: ProjectionBase, counts: MutableCounts): BlobTarget[] {
  const alreadyPresent = new Set(base.blobs.map((row) => row.contentKey));
  const pending: BlobTarget[] = [];

  for (const target of blobTargets(base)) {
    if (alreadyPresent.has(target.contentKey)) {
      counts.blobsAlreadyPresent += 1;
      continue;
    }
    pending.push(target);
  }

  return pending;
}

/** A zeroed accumulator — one place that knows every bucket. */
function emptyCounts(): MutableCounts {
  return {
    blobsDerived: 0,
    blobsAlreadyPresent: 0,
    blobsServed: 0,
    blobsUnreadable: 0,
    blobsContentChanged: 0,
    blobsParseFailed: 0,
    blobsParseLimited: 0,
    blobsParseWorkerDied: 0,
    blobsNotText: 0,
    blobsWithoutParser: 0,
    realizationsSkippedDirectory: 0,
    realizationsSkippedAbsent: 0,
    realizationsSkippedDanglingSymlink: 0,
    realizationsSkippedUnkeyed: 0,
    realizationsSkippedOversize: 0,
    realizationsContentDeferred: 0,
    blobsDecodedWithReplacements: 0,
    blobsAssumedEncodingWithReplacements: 0,
    replacementCharacters: 0,
  };
}

/**
 * Attribute one derived blob's decode to the encoding buckets.
 *
 * A no-op for a clean decode, which is nearly every blob — the point of these
 * counters is that they stay at zero until something is actually wrong, so a
 * clean corpus produces exactly the silence it did before.
 *
 * @param decoding - What the decode of this blob's bytes knew, guessed and lost
 * @param counts - The accumulator to attribute it to
 */
function countDecoding(decoding: TextProvenance, counts: MutableCounts): void {
  if (decoding.replacementCharacters === 0) return;
  counts.blobsDecodedWithReplacements += 1;
  counts.replacementCharacters += decoding.replacementCharacters;
  if (decoding.encodingSource === 'assumed') {
    counts.blobsAssumedEncodingWithReplacements += 1;
  }
}

/**
 * Attribute one content-key-less realization to the reason it has no blob.
 *
 * A `switch` on `contentState`, not a reconstruction: the base already decided
 * why this row carries no key, and that decision is a column. The previous
 * implementation re-derived it from `isDirectory`/`exists`/`symlinkResolves`
 * and put everything it could not explain into one residue bucket — which meant
 * a file the run failed to read and a file the run deliberately did not read
 * were counted as the same thing.
 *
 * @param row - A realization whose `contentKey` is null
 * @param counts - The accumulator to attribute it to
 */
function countUnkeyedRealization(row: ResourceRealizationRow, counts: MutableCounts): void {
  switch (row.contentState) {
    case 'none': {
      countBytelessRealization(row, counts);
      break;
    }
    case 'unreadable': {
      counts.realizationsSkippedUnkeyed += 1;
      break;
    }
    case 'oversize': {
      counts.realizationsSkippedOversize += 1;
      break;
    }
    case 'deferred': {
      counts.realizationsContentDeferred += 1;
      break;
    }
    case 'keyed': {
      // Filtered out by the caller: the schema pins keyed ⟺ a non-null key in
      // both directions, so a keyed row cannot reach a null-key counter.
      break;
    }
  }
}

/**
 * Split a `contentState: 'none'` row into the three shapes that produce it.
 *
 * `keyOrState` emits `none` exactly when `lstat` said there are no bytes —
 * absent, a directory, or a dangling symlink — so these three exhaust it. They
 * stay separate because "the corpus has 2,000 directories" and "the corpus
 * names 2,000 paths that are not there" are different facts about a run.
 *
 * @param row - A realization whose `contentState` is `none`
 * @param counts - The accumulator to attribute it to
 */
function countBytelessRealization(row: ResourceRealizationRow, counts: MutableCounts): void {
  if (row.isDirectory) {
    counts.realizationsSkippedDirectory += 1;
  } else if (row.exists) {
    // Present, not a directory, and still byteless: the remaining shape
    // `keyOrState` calls `none` is a symlink whose target does not resolve.
    counts.realizationsSkippedDanglingSymlink += 1;
  } else {
    counts.realizationsSkippedAbsent += 1;
  }
}

/**
 * The distinct blobs the base realizes, in a machine-independent order.
 *
 * The chosen path is the lexicographically first realization of the blob, by
 * UTF-16 code unit. Which realization supplies the bytes is unobservable in the
 * output — the rows are keyed on content, and the content key is what selected
 * the path — but *choosing* it by enumeration order would make a read failure
 * on one of two identical copies depend on crawl order.
 *
 * The filter is on `contentState === 'keyed'`, not on `contentKey !== null`.
 * The schema's `superRefine` makes the two equivalent **today**, which is
 * exactly why the choice has to be deliberate: a fourth null state added later
 * would slip through a null check silently and become a blob target that has no
 * bytes, whereas it cannot slip through a state check. (The `contentKey === null`
 * arm below is the type system's requirement, not a second rule — the row type
 * cannot express the invariant.)
 *
 * @param base - The projection built so far
 * @returns One target per distinct content key, ordered by content key
 */
function blobTargets(base: ProjectionBase): BlobTarget[] {
  const pathByKey = new Map<ContentKey, string>();

  for (const row of base.resourceRealizations) {
    if (row.contentState !== 'keyed' || row.contentKey === null) continue;
    const chosen = pathByKey.get(row.contentKey);
    if (chosen === undefined || compareCodeUnits(row.path, chosen) < 0) {
      pathByKey.set(row.contentKey, row.path);
    }
  }

  return [...pathByKey]
    .map(([contentKey, path]): BlobTarget => ({ contentKey, path }))
    .sort((left, right) => orderContentKeys(left.contentKey, right.contentKey));
}

/**
 * Which refusal counter a {@link RefusedBlob} charges.
 *
 * A key of {@link MutableCounts} rather than a private enum, so the bucket and
 * the counter cannot drift: a renamed counter stops this compiling, whereas a
 * `switch` mapping one to the other would happily keep charging the old one.
 */
type RefusalBucket =
  | 'blobsUnreadable'
  | 'blobsContentChanged'
  | 'blobsNotText'
  | 'blobsParseFailed'
  | 'blobsParseLimited'
  | 'blobsParseWorkerDied';

/** A blob the stage declined, with the row and the bucket that say why. */
interface RefusedBlob {
  outcome: 'refused';
  bucket: RefusalBucket;
  row: BlobConditionRow;
}

/** A blob whose facts are ready to be written into the builder. */
interface DerivedBlob {
  outcome: 'derived';
  target: BlobTarget;
  keyed: KeyedContent;
  parsed: ParseResult;
  /** A `none.` or `withheld.` key — charges {@link BlobPopulationResult.blobsWithoutParser}. */
  withoutParser: boolean;
}

/**
 * Everything {@link prepareBlob} can conclude, as a VALUE.
 *
 * The whole point of the type: preparation runs concurrently, so anything it
 * decided has to be carried back to the sequential half rather than written
 * where it was decided. A prepare that recorded its own condition row would put
 * `blob_conditions` in completion order while `blobs` stayed in target order —
 * two tables from one run disagreeing about what "first" means.
 */
type PreparedBlob = RefusedBlob | DerivedBlob | ServedBlob;

/**
 * Read and parse one blob, deciding everything and recording nothing.
 *
 * ⛔ It must stay free of side effects on the builder and the counters. This is
 * the half that runs concurrently — see {@link driveInOrder} — so a
 * `builder.*` call here would order rows by which read finished first.
 *
 * @param target - The blob and the path its bytes come from
 * @param base - Supplies the corpus root
 * @param lanes - The run's dispatcher, which decides whether the parse runs here
 *   or on a worker, and its content source, which the bytes are read through
 * @returns What this blob turned out to be, for the caller to emit in order
 * @throws {ParserUnavailableError} If the parser module cannot be loaded — a
 *   broken install fails the run rather than accusing the corpus
 */
async function prepareBlob(
  target: BlobTarget,
  base: ProjectionBase,
  lanes: { readonly dispatcher: ParseDispatcher; readonly content: RunContentSource },
): Promise<PreparedBlob> {
  const keyed = await readTarget(target, base, lanes.content);
  if ('outcome' in keyed) return keyed;

  // Before the parse, never after: the whole cost this refuses IS the parse.
  // And after the DECODE, never before — see `looksBinary` (document-facts.ts) for why a sniff
  // over raw bytes refuses every UTF-16 document, and for why the test is on the
  // content rather than on the extension. Ahead of the kind split below, because
  // a `none`-routed binary is just as much a waste as a markdown-routed one.
  // THE route, one rule for both lanes (`document-facts.ts`): not text, withheld,
  // no parser, or a parse.
  const route = contentRoute(keyed);
  if (route.kind === 'not-text') {
    return refused('blobsNotText', condition(target.contentKey, BLOB_NOT_TEXT, NOT_TEXT_MESSAGE));
  }
  if (route.kind !== 'parse') {
    return { outcome: 'derived', target, keyed, parsed: route.facts, withoutParser: true };
  }

  const parsed = await parseTarget(target, route.content, lanes.dispatcher);
  if ('outcome' in parsed) return parsed;
  return { outcome: 'derived', target, keyed, parsed, withoutParser: false };
}

/**
 * A refusal, paired with the counter it charges.
 *
 * @param bucket - Which counter emission should charge
 * @param row - The condition row emission should add
 * @returns The refusal, for {@link emitPreparedBlob} to record in order
 */
function refused(bucket: RefusalBucket, row: BlobConditionRow): RefusedBlob {
  return { outcome: 'refused', bucket, row };
}

/**
 * Write one prepared blob into the builder, and charge what it cost.
 *
 * THE sequential half. Every mutation this stage performs happens here, and it
 * is called in target order, which is what makes the row order a function of the
 * corpus rather than of the machine.
 *
 * The counters are charged here too, though every one of them is a pure sum:
 * charging them in preparation would work today and would silently stop working
 * the first time a counter cares about order.
 *
 * @param builder - The builder to add rows to
 * @param prepared - What preparation concluded about one blob
 * @param counts - The accumulator
 */
function emitPreparedBlob(
  builder: ProjectionBuilder,
  prepared: PreparedBlob,
  counts: MutableCounts,
): void {
  if (prepared.outcome === 'served') {
    emitServedBlob(builder, prepared, counts);
    return;
  }
  if (prepared.outcome === 'refused') {
    counts[prepared.bucket] += 1;
    builder.addBlobCondition(prepared.row);
    return;
  }

  if (prepared.withoutParser) counts.blobsWithoutParser += 1;
  emitBlobRows(builder, prepared.target, prepared.keyed, prepared.parsed, counts);
  counts.blobsDerived += 1;
}

/**
 * Read a target's bytes and confirm they still key to the blob the base named.
 *
 * The confirmation is not defensive padding: filing a fresh parse under a key
 * it is not a function of is the one failure the parse cache's fail-soft
 * handling explicitly does not cover, and joining rows derived from *these*
 * bytes onto a realization that names *those* bytes is the same mistake one
 * layer up.
 *
 * ## The read goes through the run's cache, so it is the base's read
 *
 * `content-cache.ts` answers for this path what it answered the base, asked by
 * `(path, parserKind)` — and the caller got `parserKind` from
 * `contentKeyParts`, which reads the routing back off the content key, the
 * same answer `collectRealization` recorded it from. So inside `populate()` this
 * is the held read of a file on disk, or git's bytes for the object id the base keyed.
 *
 * That makes both failure branches below **unreachable for a path this run
 * already read**: the bytes are by construction the bytes the key names,
 * and a file deleted mid-run is still answered. Deliberate — see
 * `RunContentCache.read`, which owns that decision and the argument for it. The
 * branches stay because `populateBlobs` is also reachable from a builder with no
 * cache, where the read is genuinely fresh and can genuinely disagree.
 *
 * **Demand promotion does not change that argument.** A row promoted by
 * `ProjectionBuilder.ensureContentKey` had its key minted through this same run
 * cache, so when this stage then reads the promoted path it is served the very
 * bytes that key names — the identical position a row keyed at enumeration time
 * is in, reached one stage later.
 *
 * @param target - The blob and its path
 * @param base - Supplies the absolute corpus root
 * @param content - The run's content source, which keys the read under the
 *   parser kind the target's key names
 * @returns The read, or the refusal to emit in its place
 */
async function readTarget(
  target: BlobTarget,
  base: ProjectionBase,
  content: RunContentSource,
): Promise<KeyedContent | RefusedBlob> {
  let keyed: KeyedContent | null;
  try {
    keyed = await content.read({ absolutePath: safePath.join(base.root, target.path), contentKey: target.contentKey });
  } catch (error) {
    return unreadable(target, errorLabel(error));
  }
  if (keyed === null) return unreadable(target, 'the file is gone');

  if (keyed.key !== target.contentKey) {
    return refused('blobsContentChanged', condition(
      target.contentKey,
      BLOB_CONTENT_CHANGED,
      `"${target.path}" now keys to ${keyed.key}, so its current bytes are not this blob's;`
      + ' deriving from them would file one blob\'s facts under another blob\'s key',
    ));
  }

  return keyed;
}

/**
 * @param target - The blob whose bytes could not be read
 * @param why - What stopped the read, path-free
 * @returns The {@link BLOB_UNREADABLE} refusal
 */
function unreadable(target: BlobTarget, why: string): RefusedBlob {
  return refused('blobsUnreadable', condition(
    target.contentKey,
    BLOB_UNREADABLE,
    `The bytes for "${target.path}" could not be read during blob derivation (${why});`
    + ' this blob has no rows because it could not be observed, not because it has nothing to say',
  ));
}

/**
 * Parse a blob, recording a condition instead of propagating a throw.
 *
 * Reachable rather than defensive, and MIME routing did not make it less so. A
 * `.md` file may hold anything at all; `text/plain` — a `.txt`, an extensionless
 * `README` — routes to the markdown parser deliberately (see
 * `parserKindForMimeType`); and typing is by NAME, so a renamed archive that
 * survives the binary sniff still reaches a parser. One document failing must
 * not abort a whole population.
 *
 * ⚠️ A broken INSTALL must not be reported as a broken DOCUMENT. The parser
 * arrives by `import()` inside the parse worker, so a module that cannot be
 * loaded — a half-extracted tarball, a quarantined or `chmod 000` file — lands in
 * this very catch, and unguarded was reported as
 * `The markdown parser threw on these bytes (code EACCES)`, once per
 * document, blaming every innocent file in the corpus while the exit code stayed
 * 0.
 *
 * The guard is the error's PROVENANCE, not the load's position. Hoisting the
 * load above this `try` also closes the load case, and was tried — it costs
 * every fully warm population the ~730 ms remark load for parses that never
 * happen. Instead only a throw `isParserThrewError` accepts — the brand the worker sets around
 * the parser's own call over the bytes, and nowhere else — is a fact about the
 * document. Everything else is VAT's or the install's and is rethrown loud: a
 * parser module that cannot load (`ParserUnavailableError`), a worker entry that
 * cannot be found or spawned, a reply the parent cannot rebuild
 * (`ParseDecodeDefectError`), a reply the worker could not post. That is an
 * allowlist of one constructed type, so a failure class nobody has met yet
 * fails loud rather than being filed under the bytes' key; nothing reads a
 * message or guesses an errno.
 *
 * @param target - The blob and its path
 * @param keyed - The confirmed read, narrowed to a kind that HAS a parser. The
 *   narrowing is the caller's, and it is why no branch in here has to invent an
 *   answer for a blob nothing parses.
 * @param dispatcher - Decides whether the parse runs here or on a worker
 * @returns The parse, or the refusal to emit in its place
 * @throws {ParserUnavailableError} If the parser module cannot be loaded — a
 *   broken install fails the run rather than accusing the corpus
 */
async function parseTarget(
  target: BlobTarget,
  keyed: ParsableContent,
  dispatcher: ParseDispatcher,
): Promise<ParseResult | RefusedBlob> {
  try {
    return await dispatcher.parse(keyed);
  } catch (error) {
    // 🔑 The message is the refusal's REASON, path-free: the row is keyed by the
    // blob, and a blob two files share is one row — a path in it named the first
    // realization for both. `notAdmittedRealizations` hands each realization
    // this reason under its own path, and every lane says it in the one sentence.
    if (isPerRunParseRefusal(error)) {
      return refused(isParseLimitError(error) ? 'blobsParseLimited' : 'blobsParseWorkerDied', parseRefusalCondition(target.contentKey, error));
    }
    // Not the parser's throw from these bytes, so not the document's: see the
    // ⚠️ block above. Loud, and never a stored row.
    if (!isParserThrewError(error)) throw error;

    return refused('blobsParseFailed', condition(
      target.contentKey,
      BLOB_PARSE_FAILED,
      parseFailedMessage(keyed.parserKind, error),
    ));
  }
}

/**
 * Add every row one parse yields.
 *
 * Nothing is dropped: every heading is a section row and every link a
 * reference row, positioned or not, so `blobs.headingCount` and
 * `blobs.linkCount` count the rows a reader rebuilds the resource from, and the
 * reader checks them against each other.
 *
 * @param builder - The builder to add rows to
 * @param target - The blob and its path
 * @param keyed - The confirmed read
 * @param parsed - The parse
 * @param counts - The accumulator
 */
function emitBlobRows(
  builder: ProjectionBuilder,
  target: BlobTarget,
  keyed: KeyedContent,
  parsed: ParseResult,
  counts: MutableCounts,
): void {
  const { contentKey } = target;

  // `byteLength`, never `content.length`: decoding is many-to-one on malformed
  // UTF-8, so the decoded string's length is not the on-disk byte count.
  builder.addBlob(blobRowFor(contentKey, keyed.byteLength, keyed.decoding, parsed));

  // No harness facts here: they are derived LAZILY, for the blobs a harness
  // reaches, by `harness/harness-pass.ts` — nearly every blob is a source file
  // no loader ever opens.
  countDecoding(keyed.decoding, counts);

  for (const row of blobConditionsFor(contentKey, parsed)) {
    builder.addBlobCondition(row);
  }
  if (isWithheldKey(contentKey)) {
    builder.addBlobCondition({ ...condition(contentKey, BLOB_TEXT_WITHHELD, TEXT_WITHHELD_MESSAGE), severity: 'info' });
  }

  for (const row of blobSectionsFor(contentKey, keyed.content, parsed.headings)) {
    builder.addBlobSection(row);
  }

  for (const row of blobReferencesFor(contentKey, parsed)) {
    builder.addBlobReference(row);
  }

  emitSkillTextRows(builder, contentKey, parsed);
}

/**
 * Add a markdown blob's skill-text rows: exactly one `skill_text_facts` row
 * and its matches for every markdown blob, none for any other. A markdown parse
 * always computes the record (`parseMarkdownContent`) and the parse cache
 * refuses an entry that disagrees with its key's kind, so a mismatch here is
 * VAT's defect and is thrown, never filed.
 *
 * @param builder - The builder to add rows to
 * @param contentKey - The blob's key
 * @param parsed - The parse
 * @throws {Error} When the parse's record disagrees with the key's parser kind
 */
function emitSkillTextRows(builder: ProjectionBuilder, contentKey: ContentKey, parsed: ParseResult): void {
  const isMarkdown = contentKeyParts(contentKey).parserKind === 'markdown';
  if (isMarkdown !== (parsed.skillText !== null)) {
    throw new Error(
      `The parse filed under ${contentKey} ${isMarkdown ? 'carries no' : 'carries a'} skill-text record. `
      + 'A markdown parse always computes one and no other parser does, so this is a defect in VAT, not in the bytes.',
    );
  }
  if (parsed.skillText === null) return;
  const rows = skillTextRowsFor(contentKey, parsed.skillText);
  builder.addSkillTextFacts(rows.facts);
  for (const row of rows.matches) builder.addSkillTextMatch(row);
}

/**
 * The blob facts a run may file in the SHARED, content-addressed tier.
 *
 * ⛔ A row there must be a pure function of the bytes: every root on the machine
 * holding those bytes is served it. {@link BLOB_UNREADABLE} and
 * {@link BLOB_CONTENT_CHANGED} are not — each records that one read, at one path,
 * in one run, never observed the bytes at all — and neither is
 * {@link BLOB_PARSE_LIMIT_EXCEEDED}, a parse stopped by this run's limits, nor
 * {@link BLOB_PARSE_WORKER_DIED}, a parse lost with its worker. Filed, any one marked its key
 * "held" (a `blobs` row OR a `blob_conditions` row holds a key), so a single
 * transient failure stopped those bytes being parsed again, in every repository,
 * until the store was cleared. Dropped here, the key is held by nothing and the
 * next run re-derives it. The run's own answer still carries both rows.
 *
 * ⛔ And no row of a withheld blob may hold text of its file: every lane that writes this tier
 * passes here, so a lane that forgot the kind is VAT's defect, thrown before anything is filed.
 *
 * @param blobs - What the run derived
 * @returns The same facts without the per-read observations
 * @throws {Error} Naming the table, the column and the key when a withheld blob's row holds text
 */
export function storableBlobFacts(blobs: BlobScopedRows): BlobScopedRows {
  const storable = { ...blobs, blobConditions: blobs.blobConditions.filter((row) => !READ_OBSERVATIONS.has(row.code)) };
  assertWithheldTextAbsent(storable);
  return storable;
}

const TEXT_WITHHELD_MESSAGE =
  'This file is on the list of files that hold credentials, so nothing of its text is stored: it has no references,'
  + ' sections, anchors or frontmatter here because they are withheld, not because the file has none';

/** The conditions a withheld blob may carry whose message VAT words, quoting nothing. */
const WORDED_CONDITIONS: ReadonlySet<string> = new Set([BLOB_TEXT_WITHHELD, BLOB_NOT_TEXT]);

/** The blob-scoped tables, each with its key column and the columns that hold a file's text (`ColumnRole`). */
const TEXT_COLUMNS = storedRelationSpecs().filter(isProjectionTable).filter(({ scope }) => scope === 'blob').map((spec) => ({
  key: spec.key as keyof BlobScopedRows,
  name: spec.name,
  blobColumn: spec.primaryKey[0] as string,
  columns: fileTextColumns(spec),
}));

/** Refuse a withheld blob's row with something in a column that holds a file's text. */
function assertWithheldTextAbsent(blobs: BlobScopedRows): void {
  for (const { key, name, blobColumn, columns } of TEXT_COLUMNS) {
    for (const row of blobs[key] as ReadonlyArray<Readonly<Record<string, unknown>>>) {
      const blob = row[blobColumn];
      if (!isOfWithheldFile(blob) || (key === 'blobConditions' && WORDED_CONDITIONS.has(String(row['code'])))) continue;
      refuseFileText(name, columns, row, blob);
    }
  }
}

/**
 * Conditions about one run's attempt rather than about the bytes it was after:
 * a failed read, a parse stopped at a limit, and a parse lost with its worker
 * (ADR I6 — a time, heap or stack outcome, or a thread's death, depends on the
 * machine, not the bytes).
 */
const READ_OBSERVATIONS: ReadonlySet<string> = new Set([
  BLOB_UNREADABLE,
  BLOB_CONTENT_CHANGED,
  BLOB_PARSE_LIMIT_EXCEEDED,
  BLOB_PARSE_WORKER_DIED,
]);

/**
 * The codes {@link parseRefusalCondition} writes: a parse of the blob — the
 * blob stage's, or a harness's memory-file read — this run refused. A reader
 * asking whether a blob's harness facts were refused asks this set.
 */
export const PARSE_REFUSAL_BLOB_CODES: ReadonlySet<string> = new Set([BLOB_PARSE_LIMIT_EXCEEDED, BLOB_PARSE_WORKER_DIED]);

/**
 * The `blob_conditions` row a per-run parse refusal leaves for a blob —
 * {@link BLOB_PARSE_LIMIT_EXCEEDED} or {@link BLOB_PARSE_WORKER_DIED}, its
 * message the refusal's path-free reason. The ONE spelling of that row, for
 * every lane that parses a blob: the blob stage, and the harness pass, whose
 * memory-file read is a parse under the same limits. Never stored
 * ({@link storableBlobFacts}): it describes this run, not the bytes (I6).
 *
 * @param blob - The refused blob's content key
 * @param error - What refused it
 * @returns The condition row
 */
export function parseRefusalCondition(blob: ContentKey, error: PerRunParseRefusal): BlobConditionRow {
  const code = isParseLimitError(error) ? BLOB_PARSE_LIMIT_EXCEEDED : BLOB_PARSE_WORKER_DIED;
  return condition(blob, code, parseRefusal(error).reason);
}

/**
 * A `blob_conditions` row with no line, since none of this module's conditions
 * are about a position in the document.
 *
 * ⛔ A message that describes the BYTES names no path. The row is keyed on
 * content and shared by every repository holding that content, so a path in it
 * is another repository's path the moment a second one derives the same key.
 *
 * @param blob - The content key the condition is about
 * @param code - The condition code
 * @param message - What happened
 * @returns The condition row
 */
function condition(blob: ContentKey, code: string, message: string): BlobConditionRow {
  // The one row of its code for its blob: a refusal is said once.
  return { blob, code, ordinal: 0, severity: 'warning', message, line: null };
}

// `compareCodeUnits` comes from `@vibe-agent-toolkit/utils`. Never `localeCompare`: collation is
// locale-dependent, so two machines populating one corpus would order these rows differently, which
// defeats the entire point of sorting them.
