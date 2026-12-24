/**
 * Lazy loading for **optional heavy backends** — the seam that keeps a
 * multi-hundred-megabyte dependency out of every other command's cost.
 *
 * ## Why this exists rather than four `await import()` calls
 *
 * `@vibe-agent-toolkit/rag-lancedb` pulls a platform-native LanceDB binary
 * (97.8 MB unpacked on `darwin-arm64`, and larger still on `win32-x64`, where
 * it measured 119.6 MiB) plus `onnxruntime-web` (137.5 MB) and `gpt-tokenizer`
 * (42.2 MB). Summed over the RAG lane's third-party closure against this
 * release's pins, on `darwin-arm64`: **~287 MB unpacked**, and a static import
 * chain from `bin.ts` meant
 * `import('@lancedb/lancedb')` — **1,350 ms cold** — ran before `vat --version`
 * could print a string. It is a named seam rather than a one-off fix because
 * "optional backend" is a shape VAT keeps growing — a projection store is
 * loaded through it too — not because any one dependency is special.
 *
 * ## What it does NOT do
 *
 * It does not fall back, retry, or degrade. An absent backend is a legible
 * error naming the package to install, and nothing more — the point is that
 * the failure is readable, not that it is survivable.
 */

// Deliberately NOT `commands/rag/command-helpers.js`, which is where the rest
// of the rag lane's shared helpers live: that module statically imports
// `@vibe-agent-toolkit/rag-lancedb`, so reaching for it here would load the very
// backend this file exists to defer. The writer and the refusal type load no
// backend — the registry's schemas are backend-free by rule.
import type { ReportVerb } from '../report-schemas.js';

import { CommandRefusalError } from './command-refusal.js';
import { endWithRefusal, NOTHING_FINISHED } from './document-writer.js';

/**
 * Node's code for "the module is genuinely not installed".
 *
 * Matched on `code`, never on the message: the message embeds the specifier and
 * the importing file and is not a stable contract, while the code is. A miss
 * here would be reported as a missing backend when the real cause was a syntax
 * error *inside* the backend, which is the worst possible diagnosis.
 */
const MODULE_NOT_FOUND = 'ERR_MODULE_NOT_FOUND';

/**
 * Whether a thrown value is Node's "module not installed" error.
 *
 * Exported because every optional backend asks it, and a second copy would be
 * free to drift onto the message.
 *
 * @param error - The thrown value
 * @returns True when the module could not be resolved at all
 */
export function isModuleMissing(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: unknown }).code === MODULE_NOT_FOUND
  );
}

/**
 * The refusal for an uninstalled backend: `BACKEND_UNAVAILABLE`, exit **2** — a
 * fact about the installation, not about the user's corpus, and a caller
 * scripting `vat` must be able to tell those apart from the exit code alone.
 *
 * Returned, not thrown and not written, so the verb that needed the backend
 * publishes it in its own shape: {@link lazyAction} ends through the writer, and
 * a store chosen from inside a command (the projection store) throws it into
 * that command's catch.
 *
 * @param backend - What to name and how to install it
 * @returns The coded refusal; its message names the package and the install command
 */
export function missingBackendError(backend: OptionalBackend): CommandRefusalError {
  return new CommandRefusalError(
    'BACKEND_UNAVAILABLE',
    `${backend.feature} is an optional feature and its backend is not installed. `
    + `Install it with: npm install ${backend.packageName} — it ships separately because it carries `
    + 'a platform-native binary that every other vat command would otherwise download and load.',
  );
}

/** One optional backend, as a user is told to install it. */
export interface OptionalBackend {
  /** Human name used in the error message, e.g. `RAG`. */
  readonly feature: string;
  /** The npm package to install, e.g. `@vibe-agent-toolkit/rag-lancedb`. */
  readonly packageName: string;
}

/** Where a late-loaded action comes from: what a broken install is told is missing, and how to load it. */
interface LazySource<Args extends readonly unknown[]> {
  /** The action's module, relative to the CLI's build. */
  readonly file: string;
  /** The export the action is. */
  readonly name: string;
  /** Imports the module and returns the export: `undefined` when a damaged file no longer has it. */
  readonly load: () => Promise<((...args: Args) => unknown) | undefined>;
}

/** The load of every verb {@link lazyAction} has bound: binding a verb is what lists it for {@link loadLazyVerbsOf}. */
const boundVerbs = new Map<ReportVerb, () => Promise<unknown>>();

/** The CLI's own build directory, as the URL its files resolve under. */
const OWN_FILES = new URL('../', import.meta.url).href;

/**
 * Whether a load failed because `backend` is not installed, and not because one of the CLI's own
 * files is gone: Node gives both one code, and names the file it looked for in `url`.
 */
function isBackendMissing(backend: OptionalBackend | null, error: unknown): backend is OptionalBackend {
  if (backend === null || !isModuleMissing(error)) return false;
  const { url } = error as { url?: unknown };
  return typeof url !== 'string' || !url.startsWith(OWN_FILES);
}

/**
 * Load every module a command group loads only when a verb of it runs, for `vat doctor`. The group's
 * own module must be loaded and its command built first: that binds the verbs. A backend that is not
 * installed is optional, so it is no failure.
 *
 * @param group - The top-level command, e.g. `rag`
 * @throws What the first broken module fails with
 */
export async function loadLazyVerbsOf(group: string): Promise<void> {
  const loads = [...boundVerbs].filter(([verb]) => verb.startsWith(`${group} `)).map(([, load]) => load());
  await Promise.all(loads);
}

/**
 * Bind a Commander action that loads its implementation on first invocation.
 *
 * The returned function has the same shape Commander expects, so a command
 * declaration keeps every option, description and help block it had: only the
 * *implementation* moves behind the `await`. Help text is static data and must
 * stay eagerly available, which is exactly why the split is at the action
 * rather than at the command.
 *
 * An absent backend ends the run through the writer as `verb`'s `BACKEND_UNAVAILABLE` refusal, in
 * YAML and with no strictness: no verb with a backend has `--format` or `--strict`. Any other
 * failure is a broken install and is thrown, a missing export as the error a static import of it is.
 *
 * @param verb - The report verb the action is: the refusal document's, and the group `vat doctor`
 *   counts a broken module against
 * @param backend - What to name when it is not installed; `null` for a module that needs no optional
 *   backend, where `verb` only says whose it is, since no refusal is written here
 * @param source - The module and the export the action is
 * @returns A Commander action that loads, then delegates
 *
 * @example
 * ```typescript
 * .action(lazyAction('rag index', RAG_BACKEND, {
 *   file: 'commands/rag/index-command.js',
 *   name: 'indexCommand',
 *   load: async () => (await import('./index-command.js')).indexCommand,
 * }))
 * ```
 */
export function lazyAction<Args extends readonly unknown[]>(
  verb: ReportVerb,
  backend: OptionalBackend | null,
  source: LazySource<Args>,
): (...args: Args) => Promise<void> {
  const { file, name, load } = source;
  /** @returns The action, or the backend that is not installed */
  const loaded = async (): Promise<((...args: Args) => unknown) | OptionalBackend> => {
    try {
      const action = await load();
      if (action === undefined) throw new SyntaxError(`The module '${file}' does not provide an export named '${name}'`);
      return action;
    } catch (error) {
      if (isBackendMissing(backend, error)) return backend;
      throw error;
    }
  };
  boundVerbs.set(verb, loaded);
  return async (...args: Args): Promise<void> => {
    const action = await loaded();
    if (typeof action !== 'function') {
      endWithRefusal(verb, 'BACKEND_UNAVAILABLE', missingBackendError(action), 'yaml', { strict: false }, NOTHING_FINISHED);
    }
    await action(...args);
  };
}
