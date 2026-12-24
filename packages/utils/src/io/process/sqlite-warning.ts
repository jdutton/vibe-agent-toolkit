/**
 * Filter for the one `ExperimentalWarning` `node:sqlite` emits as it loads on the older Nodes VAT supports.
 *
 * The match requires BOTH the `ExperimentalWarning` type and SQLite's own message, and every near miss
 * (another experimental builtin, a `DeprecationWarning` that mentions SQLite, an untyped string) is
 * passed on. Do not widen it: the next experimental builtin VAT starts loading is one a maintainer
 * should be told about. `NODE_NO_WARNINGS` would hide every other warning too.
 */

/** Node's own text for the SQLite warning, matched as a substring. */
const SQLITE_WARNING_FRAGMENT = 'SQLite is an experimental feature';

/** The warning type Node tags it with. */
const EXPERIMENTAL_WARNING_NAME = 'ExperimentalWarning';

/**
 * Does this warning look like the `node:sqlite` load warning, and nothing else?
 *
 * @param warning - The warning value `process.emitWarning` was called with
 * @param type - The `type` argument, when the caller passed a bare string
 * @returns `true` only for SQLite's experimental-load warning
 */
export function isSqliteExperimentalWarning(warning: unknown, type?: unknown): boolean {
  const isError = warning instanceof Error;
  const name = isError ? warning.name : type;
  if (name !== EXPERIMENTAL_WARNING_NAME) return false;

  const message = isError ? warning.message : warning;
  return typeof message === 'string' && message.includes(SQLITE_WARNING_FRAGMENT);
}

/** The shape of `process.emitWarning`, as this module calls it. */
type EmitWarning = (...args: unknown[]) => void;

/** Marks a function as one of this module's filters, so a chain can be walked. */
const FILTER_BRAND = Symbol('sqliteWarningFilter');

/**
 * An installed filter, holding a MUTABLE link to the emitter beneath it.
 *
 * 🪤 Mutable on purpose. Save-and-assign restore is correct only for LIFO
 * restores, and nothing makes callers restore in that order: with A installed,
 * then B, `restoreA()` used to write A's saved emitter straight back over B's
 * filter — removing B and leaving A's own filter orphaned in the chain, alive
 * for the life of the process, silently eating the one warning it was built to
 * hide. Splicing a node out of the chain instead is order-independent.
 */
interface FilterEmitter {
  (...args: unknown[]): void;
  /** The emitter this filter delegates to. */
  previous: EmitWarning;
  /**
   * Set by `restore()`, and read on every emit.
   *
   * 🪤 A restore cannot always take the node OUT of the chain — see
   * {@link removeFromChain} — so it must always be able to take the FILTERING
   * out of the node. Without this flag a filter that could not be spliced went
   * on swallowing SQLite warnings for the life of the process, unreachable by
   * any caller, which is the precise harm restoring exists to prevent.
   */
  retired: boolean;
  readonly [FILTER_BRAND]: true;
}

/** Is this one of our filters, rather than the host's own emitter? */
function isFilterEmitter(value: unknown): value is FilterEmitter {
  return typeof value === 'function' && FILTER_BRAND in value;
}

/**
 * Wrap `process.emitWarning` so SQLite's load warning is dropped and every
 * other warning is emitted unchanged.
 *
 * Patching the emitter is what makes this filter *by name*. The alternatives
 * are both worse: `NODE_NO_WARNINGS` is global and hides real warnings, and
 * replacing the `'warning'` listener means re-implementing Node's default
 * formatting, which then drifts from it silently.
 *
 * @param host - The process, or in a test an object with its emitter
 * @returns A function restoring the previous emitter
 */
export function filterSqliteWarning(host: Pick<NodeJS.Process, 'emitWarning'>): () => void {
  const filtered = ((...args: unknown[]): void => {
    if (!filtered.retired && isSqliteExperimentalWarning(args[0], args[1])) return;
    // Read through the node, not through a captured local: `previous` is
    // rewritten when a filter below this one is spliced out.
    Reflect.apply(filtered.previous, host, args);
  }) as FilterEmitter;

  // Stored UNBOUND so chain identity survives — a `.bind()` here would make each
  // filter delegate to a fresh wrapper, and no restore could then recognise the
  // node it needs to splice out.
  filtered.previous = host.emitWarning as EmitWarning;
  filtered.retired = false;
  Object.defineProperty(filtered, FILTER_BRAND, { value: true });

  host.emitWarning = filtered as unknown as NodeJS.Process['emitWarning'];

  return () => {
    // Retire FIRST, and unconditionally. Splicing is the tidy outcome; ceasing
    // to filter is the one the caller actually asked for, and it is the only one
    // that can always be delivered.
    filtered.retired = true;
    removeFromChain(host, filtered);
  };
}

/**
 * Take one filter out of the emitter chain, wherever it currently sits.
 *
 * Doing nothing when the filter is already gone is the correct answer, not a
 * swallowed failure: a second `restore()` call, or a host whose emitter was
 * replaced wholesale by something else, both mean this filter is no longer
 * reached at all — which is exactly what the caller asked for.
 *
 * ⚠️ **There is a third case, and it is NOT covered here.** The walk can only
 * step through nodes carrying {@link FILTER_BRAND}, so any *delegating* wrapper
 * installed above us — an APM shim, another library's warning filter, an
 * unrestored spy — ends the walk with our node still in the chain. That is not
 * an oversight that can be fixed: the foreign wrapper holds its link to the
 * emitter beneath it in a closure, and nothing outside it can rewrite that link.
 * Splicing through it is genuinely impossible, not merely unimplemented.
 *
 * So the leak is closed at the other end: `restore()` sets `retired` before
 * calling this, and a retired node forwards everything. The chain may keep a
 * dead link in it — harmless — but no unreachable filter goes on eating the
 * warning it was installed to hide, which was the real defect (a
 * `vat resources query` run under an APM agent would have lost SQLite's
 * experimental warning permanently, with no way to get it back short of
 * restarting the process).
 */
function removeFromChain(host: Pick<NodeJS.Process, 'emitWarning'>, filter: FilterEmitter): void {
  if ((host.emitWarning as unknown) === filter) {
    host.emitWarning = filter.previous as NodeJS.Process['emitWarning'];
    return;
  }

  let node: unknown = host.emitWarning;
  while (isFilterEmitter(node)) {
    if (node.previous === (filter as unknown as EmitWarning)) {
      node.previous = filter.previous;
      return;
    }
    node = node.previous;
  }
}
