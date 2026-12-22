/**
 * The gates every facet's comparator runs *before* it is entitled to subtract
 * anything, and the one-sided cases it must handle afterwards.
 *
 * None of this is about what is being measured. "Are these two reports the same
 * facet?", "is this build's schema the one that wrote them?", "did more than one
 * axis move?", "did one side fail?" and "does a command appear on only one side?"
 * are properties of a comparison. Two facets writing their own copies would each
 * be free to answer differently — one checking the build's own body version and
 * another only checking the two sides against each other, one refusing a
 * one-sided command and another silently dropping it — and each divergence
 * produces a well-formed comparison whose refusals mean something different from
 * its sibling's for no reason a reader can find.
 *
 * What stays in a facet: which numbers it subtracts, what a movement in them
 * means, and how to say why a row of its own has no breakdown.
 */

import {
  type Axis,
  type Coordinate,
  decideComparison,
  type DecideComparisonOptions,
} from '../envelope/coordinate.js';
import { refuseDifferentFacets, type ReportEnvelope } from '../envelope/envelope.js';

import { bothSides, pairByKey, type Pairing } from './diff.js';
import { type describeIssues, recaptureRefusal } from './dumps.js';
import { tallyPerRepeat } from './render.js';

// One door for a facet's comparator. The subtraction primitives and the
// two-sided caveat helper live in their own modules — they are useful without a
// comparison — but a facet needs them together with the gates below, and three
// import statements per facet is three chances for one of them to reach for a
// private copy instead.
export {
  type CountDelta,
  countDelta,
  type DeltaThresholds,
  type LabelledRow,
  labelledMovements,
  type MagnitudeDelta,
  magnitudeDelta,
  msDelta,
  type RowMovement,
  type RowMovementKind,
} from './delta.js';
export { bothSides } from './diff.js';

/** The least a facet's body schema has to expose to be validated here. */
export interface BodyParser<TBody> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: unknown }
    | { readonly success: false; readonly error: Parameters<typeof describeIssues>[0] };
  /** Narrowing marker; never read. Keeps `TBody` load-bearing in the signature. */
  readonly _body?: TBody;
}

/** Everything identifying one facet's body contract. */
export interface FacetContract<TBody> {
  /** The facet name in the envelope header. */
  readonly facet: string;
  /**
   * The body shape THIS build reads, and the whole of that judgement.
   *
   * ⚠️ **Must be `.strict()`, and there must be no version integer beside it.**
   * See `envelope/envelope.ts`'s header: an integer here refused strictly less
   * than the schema does, and only when a human remembered to move it.
   */
  readonly schema: BodyParser<TBody>;
}

/** A comparison that cleared every gate. */
export interface ComparisonOpened<TBody> {
  readonly ok: true;
  /** Which axis varies, or `null` when the two reports share a coordinate. */
  readonly axis: Axis | null;
  readonly before: TBody;
  readonly after: TBody;
}

/** A comparison that did not clear a gate. */
export interface ComparisonRefusal {
  readonly ok: false;
  /** Human-facing refusal, prefixed `REFUSED:`. */
  readonly refusal: string;
}

/** The outcome of the shared gates. */
export type ComparisonOpening<TBody> = ComparisonOpened<TBody> | ComparisonRefusal;

/**
 * Read an envelope's body as one facet's body.
 *
 * **Each side is validated against THIS BUILD's schema, not merely against the
 * other side**, and that is the check that is easy to lose: two reports captured
 * before a schema move agree with each other perfectly while every row in them
 * means what the older build meant. Validating both against the current strict
 * schema refuses that pair — and refuses it because a field genuinely moved,
 * rather than because someone remembered to bump an integer.
 *
 * @param envelope - A report whose header already names this facet
 * @param side - Which side of the comparison this is, for the message
 * @param contract - See {@link FacetContract}
 * @returns The validated body, or a refusal string
 */
function readBody<TBody>(
  envelope: ReportEnvelope<unknown>,
  side: string,
  contract: FacetContract<TBody>,
): { body: TBody } | { refusal: string } {
  const parsed = contract.schema.safeParse(envelope.body);
  if (parsed.success) return { body: parsed.data as TBody };
  return { refusal: recaptureRefusal(`the ${side} '${contract.facet}' report`, parsed.error) };
}

/**
 * Run every gate a comparison must clear before any number is subtracted.
 *
 * In order: the two reports must name one facet, it must be this facet, at most
 * one axis may have moved, and both bodies must validate against this build's
 * schema.
 *
 * @param before - The baseline report
 * @param after - The report being compared against it
 * @param contract - See {@link FacetContract}
 * @param options - Axis options
 * @returns Both validated bodies and the varying axis, or the first refusal
 */
export function openComparison<TBody>(
  before: ReportEnvelope<unknown>,
  after: ReportEnvelope<unknown>,
  contract: FacetContract<TBody>,
  options: DecideComparisonOptions,
): ComparisonOpening<TBody> {
  const facetRefusal = refuseDifferentFacets(before, after);
  if (facetRefusal !== null) return { ok: false, refusal: facetRefusal };

  if (before.facet !== contract.facet) {
    return {
      ok: false,
      refusal:
        `REFUSED: a '${contract.facet}' comparison was given '${before.facet}' reports.`,
    };
  }

  const decision = decideComparison(
    before.coordinate satisfies Coordinate,
    after.coordinate,
    options,
  );
  if (!decision.ok) return { ok: false, refusal: decision.refusal };

  const beforeBody = readBody(before, 'baseline', contract);
  if ('refusal' in beforeBody) return { ok: false, refusal: beforeBody.refusal };
  const afterBody = readBody(after, 'compared', contract);
  if ('refusal' in afterBody) return { ok: false, refusal: afterBody.refusal };

  return { ok: true, axis: decision.axis, before: beforeBody.body, after: afterBody.body };
}

/** The one-sided verdicts, which no facet decides for itself. */
export type OneSidedVerdict = { readonly kind: 'added' } | { readonly kind: 'removed' };

/** One command's diff row, whatever verdict shape the facet uses. */
export interface CommandDiff<TRow, TVerdict> {
  readonly name: string;
  readonly verdict: TVerdict;
  /** The baseline row, absent when the command is new. */
  readonly before: TRow | null;
  /** The compared row, absent when the command was dropped. */
  readonly after: TRow | null;
  /**
   * What qualifies this row's numbers, hoisted where every consumer can reach it.
   *
   * A facet's caveat lives inside its own verdict shape, where only that facet's
   * renderer can find it — which is how `parse`'s thread-width caveat came to
   * warn a `compare` reader and not an `ab` reader looking at the same pair.
   * Surfacing it on the row makes it readable without knowing the verdict's
   * shape, which is the only way a facet-agnostic consumer can print it.
   */
  readonly caveat: string | null;
}

/**
 * Turn one command pairing into its diff row, handling the one-sided cases.
 *
 * A command present on only one side is `added` or `removed` and is never handed
 * to the facet's own verdict function: there is no second row to subtract from,
 * and a facet that reached for a zeroed default would report the whole
 * measurement as the delta.
 *
 * @param pair - The command as it appears on each side
 * @param verdictFor - The facet's verdict, called only when both sides exist
 * @param threads - See {@link ThreadStatement}
 * @param caveatOf - What else qualifies the facet's verdict; omitted when nothing can
 * @returns The row
 */
export function diffPairedCommand<TRow, TVerdict extends { readonly kind: string }>(
  pair: Pairing<TRow>,
  verdictFor: (before: TRow, after: TRow) => TVerdict,
  threads: ThreadStatement<TRow>,
  caveatOf?: (verdict: TVerdict) => string | null,
): CommandDiff<TRow, TVerdict | OneSidedVerdict> {
  const { key, before, after } = pair;
  if (before === null || after === null) {
    // A pairing key came from one of the two sides, so exactly one of these is
    // null here; which one it is names the verdict. There is nothing to qualify:
    // no second row was subtracted from.
    const kind = before === null ? 'added' : 'removed';
    return { name: key, verdict: { kind }, before, after, caveat: null };
  }
  const verdict = verdictFor(before, after);
  return { name: key, verdict, before, after, caveat: rowCaveat({ before, after, verdict }, threads, caveatOf) };
}

/** The least a facet's body has to look like for the shared comparator to walk it. */
export interface CommandBody<TRow> {
  readonly commands: readonly TRow[];
  readonly load: { readonly contaminated: boolean };
}

/** A completed command-by-command comparison. */
export interface CommandsCompared<TRow, TVerdict> {
  readonly ok: true;
  /** Which axis varies, or `null` when the two reports share a coordinate. */
  readonly axis: Axis | null;
  readonly commands: readonly CommandDiff<TRow, TVerdict | OneSidedVerdict>[];
  /** True when either side was measured on a contaminated machine. */
  readonly contaminated: boolean;
}

/**
 * What qualifies two rows whose runs had different numbers of worker threads, or `null` when every
 * repeat of both had the same.
 *
 * Vat sizes its parse pool by how long the run's own parses took, so the count can differ between two
 * repeats of one command, and wall, CPU, memory and io all move with it. The one wording for every
 * facet a thread moves.
 *
 * @param before - The baseline's worker threads, one count per repeat; empty when none were counted
 * @param after - The compared side's
 * @returns The caveat, or `null`
 */
export function threadCaveat(before: readonly number[], after: readonly number[]): string | null {
  if (before.length === 0 || after.length === 0 || new Set([...before, ...after]).size < 2) return null;
  return (
    `the runs had different numbers of worker threads (baseline ${tallyPerRepeat(before)}, compared side ` +
    `${tallyPerRepeat(after)}), and every figure here moves with that number: compare them with ` +
    '`--env VAT_PARSE_POOL_SIZE=1` on both sides'
  );
}

/**
 * What a facet's rows say about the worker threads of the runs they measured: where the count is,
 * or why the facet has none.
 */
export type ThreadStatement<TRow> =
  | { readonly perRepeat: (row: TRow) => readonly number[] }
  | { readonly notCounted: string };

/** A {@link FacetContract} whose body is command rows. */
export interface CommandContract<TRow> extends FacetContract<CommandBody<TRow>> {
  /**
   * Required, because a facet that said nothing would report a difference in thread count as a
   * difference in the subject: {@link compareCommandRows} adds {@link threadCaveat} from it.
   */
  readonly threads: ThreadStatement<TRow>;
}

/** A command's caveats: the facet's own, then the threads'. A pair with no figures has nothing to qualify. */
function rowCaveat<TRow, TVerdict extends { readonly kind: string }>(
  pair: { readonly before: TRow; readonly after: TRow; readonly verdict: TVerdict },
  threads: ThreadStatement<TRow>,
  caveatOf: ((verdict: TVerdict) => string | null) | undefined,
): string | null {
  if (pair.verdict.kind === 'unmeasurable') return null;
  const counted = 'perRepeat' in threads ? threadCaveat(threads.perRepeat(pair.before), threads.perRepeat(pair.after)) : null;
  const caveats = [caveatOf?.(pair.verdict) ?? null, counted].filter((caveat) => caveat !== null);
  return caveats.length === 0 ? null : caveats.join('; and ');
}

/**
 * Gate two reports, pair their commands, and hand each pair to the facet.
 *
 * The whole comparator except the subtraction. Every measurement facet does
 * exactly this — gate, pair by name, verdict each pair, propagate contamination —
 * and the facet's genuine contribution is `verdictFor`, which is the only
 * argument that knows what is being measured.
 *
 * @param before - The baseline report
 * @param after - The report being compared against it
 * @param contract - See {@link CommandContract}
 * @param options - Axis options
 * @param verdictFor - The facet's verdict for one pair of rows
 * @param caveatOf - What qualifies that verdict besides the worker threads; omitted when nothing can
 * @returns The comparison, or the first refusal
 */
export function compareCommandRows<TRow extends { readonly name: string }, TVerdict extends { readonly kind: string }>(
  before: ReportEnvelope<unknown>,
  after: ReportEnvelope<unknown>,
  contract: CommandContract<TRow>,
  options: DecideComparisonOptions,
  verdictFor: (before: TRow, after: TRow) => TVerdict,
  caveatOf?: (verdict: TVerdict) => string | null,
): CommandsCompared<TRow, TVerdict> | ComparisonRefusal {
  const opened = openComparison<CommandBody<TRow>>(before, after, contract, options);
  if (!opened.ok) return { ok: false, refusal: opened.refusal };

  const named = (command: TRow): string => command.name;
  return {
    ok: true,
    axis: opened.axis,
    commands: pairByKey(opened.before.commands, opened.after.commands, named).map((pair) =>
      diffPairedCommand(pair, verdictFor, contract.threads, caveatOf),
    ),
    contaminated: opened.before.load.contaminated || opened.after.load.contaminated,
  };
}

/** The shared fields every measurement facet's row carries into this cascade. */
export interface ComparableRow<TAttribution extends string> {
  readonly failed: boolean;
  readonly failure: string | null;
  readonly attribution: TAttribution;
  readonly cache: string;
}

/**
 * Why a pair of rows yields no comparable breakdown, or `null` when it does.
 *
 * **The order is the content**, and it is the same in every facet: a failure
 * outranks an empty measurement, which outranks a cache-mode mismatch the
 * operator can simply re-run. Each step asks BOTH sides and names every side at
 * fault, because a reason that stopped at the baseline sends a reader to
 * re-capture one report and leaves them puzzled when the second refuses
 * identically.
 *
 * A factory, because the empty states are the facet's own vocabulary — a warm
 * parse cache has no analogue in a crawl — while the rule that none of them may
 * be subtracted from is universal. That rule is the one this file exists to keep:
 * zeros from a row that measured nothing, subtracted from a real measurement, is
 * a fabricated "everything got faster" and the most convincing wrong finding a
 * measurement facet can produce.
 *
 * @param reasons - How each of this facet's states reads, `null` for the measured one
 * @returns A function naming why two rows cannot be compared
 */
export function unmeasurableReasonFor<TAttribution extends string>(
  reasons: Readonly<Record<TAttribution, string | null>>,
): (before: ComparableRow<TAttribution>, after: ComparableRow<TAttribution>) => string | null {
  const attributionCaveat = (row: ComparableRow<TAttribution>, side: string): string | null => {
    const reason = reasons[row.attribution];
    return reason === null ? null : `the ${side} row has no breakdown — ${reason}`;
  };
  return (before, after) =>
    bothSides(before, after, failureCaveat) ??
    bothSides(before, after, attributionCaveat) ??
    cacheModeCaveat(before, after);
}

/**
 * What one side's failure costs the comparison, or `null` when it did not fail.
 *
 * Every measurement facet keeps a failed row so the report says what happened,
 * and every one of them must refuse to read a delta from it.
 *
 * @param row - That side's row
 * @param side - How to name it in the reason
 * @returns A clause, or `null`
 */
export function failureCaveat(
  row: { readonly failed: boolean; readonly failure: string | null },
  side: string,
): string | null {
  return row.failed ? `the ${side} row failed: ${row.failure ?? 'unknown'}` : null;
}

/**
 * Why two rows captured under different cache modes are not two measurements of
 * one thing, or `null` when they agree.
 *
 * @param before - The baseline row
 * @param after - The compared row
 * @returns A reason, or `null`
 */
export function cacheModeCaveat(
  before: { readonly cache: string },
  after: { readonly cache: string },
): string | null {
  return before.cache === after.cache
    ? null
    : `cache mode differs (${before.cache} vs ${after.cache})`;
}

/**
 * What one side's `stable` flag costs an exact-equality comparison, or `null`
 * when it costs nothing.
 *
 * Shared by every facet whose counts are compared exactly (`io`, `work`): a
 * `false` says the row's own repeats disagreed, and a `null` says they were
 * never numerous enough to disagree — neither warrants reading an exact delta.
 *
 * @param row - That side's row
 * @param side - How to name it in the reason
 * @returns A clause for the refusal reason, or `null`
 */
export function stabilityCaveat(
  row: { readonly stable: boolean | null; readonly comparedRuns: number },
  side: string,
): string | null {
  if (row.stable === false) return `the ${side} row's own repeats disagreed with each other`;
  if (row.stable === null) {
    return (
      `the ${side} row's determinism was never tested ` +
      `(${String(row.comparedRuns)} compared repeats, so nothing could disagree)`
    );
  }
  return null;
}
