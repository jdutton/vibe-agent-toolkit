/**
 * The parse worker's loader of the two parser modules — and the only route by
 * which any shipped code reaches them.
 *
 * ## Why this is its own module, imported by the worker alone
 *
 * A parse on the run's own thread cannot be stopped at a limit (ADR I8), so no
 * shipped code outside the worker's closure may load a parser at all (ADR I11:
 * one contract, the old path deleted). This module holds the `import()`s of
 * `link-parser.js` and `html-link-parser.js`, and of each harness's memory-file
 * reader (`projection/claude-memory.js`, the `marked` lexer and a frontmatter
 * decode), and of the `data` instance's extractor (`projection/data-extractor.js`,
 * which loads `jsonc-parser`, and reads the tree a map of a data file is given), and of the tsconfig parse (`projection/tsconfig-parse.js`)
 * and the `ts` instance's extractor (`projection/ts-extractor.js`) and the compiler of an adopter's module
 * (`modules/compile.js`), each of which loads the vendored TypeScript, and of what runs such a module
 * (`modules/run-program.js`) and gives it the tree of a script (`modules/closed-typescript.js`) or of a Markdown file
 * (`modules/markdown-tree.js`); `parse-worker.ts` is its only importer. `packages/dev-tools/test/parser-import-boundary.test.ts` holds that
 * from the tree, both ways.
 *
 * ## Why the load is DEFERRED
 *
 * The worker loads a kind's parser once it has been handed a document of that
 * kind — never at start-up — and a pool is built only on a parse-cache miss
 * (`parse-dispatcher.ts`). A fully warm run therefore starts no worker and
 * loads no parser: the remark stack costs ~730 ms of module load on Windows.
 * `packages/cli/test/integration/module-load-budget.integration.test.ts` is what
 * fails if a parser load reaches the parent thread again.
 *
 * ## How a load failure is kept off the documents
 *
 * Loading a parser is an INSTALL-level operation; parsing is a DOCUMENT-level
 * one. A per-document catch would otherwise blame a broken install on each
 * innocent file in turn (measured: 8 × `RESOURCE_UNREADABLE`, `filesScanned: 0`,
 * on `chmod 000` of the built parser). The import is wrapped in
 * `ParserUnavailableError` (`parse-cache.ts`), which wears a code no errno
 * allow-list holds; the worker sends that code back over the wire, and every
 * per-document catch rethrows it via `isParserUnavailable`.
 */

import type { ParseResult } from './link-parser.js';
import { memoizedLoad } from './memoized-load.js';
import type { DocumentParserKind } from './mime-type.js';
import type { ReadScript } from './modules/closed-typescript.js';
import type { CompileModule } from './modules/compile.js';
import type { ReadMarkdown } from './modules/markdown-tree.js';
import type { runProgramJob } from './modules/run-program.js';
import { type ParserModuleKind, ParserUnavailableError } from './parse-cache.js';
import type { OutputLimitName, ParseLimits } from './parse-limits.js';
import type { DataExtractInput, readDataTree } from './projection/data-extractor.js';
import type { HarnessContentFacts, HarnessId } from './projection/harness/profile.js';
import { type ConsumerExtraction, once } from './projection/row-set-consumers.js';
import type { TsExtract } from './projection/ts-extractor.js';
import type { TsconfigParse } from './projection/tsconfig-parse.js';

/**
 * The one thing a parser module contributes: content of a known byte length in,
 * parse facts out.
 */
interface LoadedParser {
  /**
   * @param content - The decoded document
   * @param sizeBytes - The RAW byte count of what was read, never a length
   *   derived from `content` — decoding is lossy on malformed UTF-8
   * @returns The parse facts for those bytes
   */
  parseContent(content: string, sizeBytes: number): ParseResult;
}

/** A harness's memory-file reader: what the harness does with one file's bytes. */
type HarnessReader = (raw: string) => HarnessContentFacts;

/**
 * In-flight or settled loads, one per kind. Memoizing the PROMISE (not the
 * module) is what makes concurrent first callers share a single import.
 */
const parserLoads = new Map<DocumentParserKind, Promise<LoadedParser>>();

/** In-flight or settled harness reader loads, one per harness, on {@link parserLoads}' terms. */
const harnessReaderLoads = new Map<HarnessId, Promise<HarnessReader>>();

/** The data extractor: one JSON, JSONC, JSON Lines, YAML or `.npmrc` file's text in, one answer out per named consumer, over one parse. */
type DataExtractor = (input: DataExtractInput, limits: Pick<ParseLimits, OutputLimitName>, names: readonly string[]) => readonly ConsumerExtraction[];

/** The in-flight or settled extractor load, on {@link parserLoads}' terms. */
const dataExtractorLoads = new Map<'data', Promise<DataExtractor>>();

/** The in-flight or settled load of what reads a data file for the maps, on {@link parserLoads}' terms. */
const dataTreeReaderLoads = new Map<'data', Promise<typeof readDataTree>>();

/** The in-flight or settled tsconfig parse load, on {@link parserLoads}' terms. */
const tsconfigParseLoads = new Map<'typescript', Promise<TsconfigParse>>();

/** The tsconfig parse's module specifier, for the error message only. */
const TSCONFIG_PARSE_SPECIFIER = './projection/tsconfig-parse.js';

/** The in-flight or settled `ts` extractor load, on {@link parserLoads}' terms. */
const tsExtractorLoads = new Map<'ts', Promise<TsExtract>>();

/**
 * The module specifier {@link importParser} loads for each kind, for the error
 * message only. The `import()` specifiers themselves must stay static literals —
 * a computed specifier is invisible to a bundler and to module mocking.
 * Compile-exhaustive over the kinds that HAVE a parser here; `typescript` is
 * loaded by `vendored-typescript.ts`, which owns its own specifier.
 */
const PARSER_MODULE_SPECIFIERS: Record<Exclude<ParserModuleKind, 'typescript'>, string> = {
  html: './html-link-parser.js',
  markdown: './link-parser.js',
  'claude-code': './projection/claude-memory.js',
  data: './projection/data-extractor.js',
  ts: './projection/ts-extractor.js',
  maps: './modules/run-program.js',
  'maps-ts': './modules/closed-typescript.js',
  'maps-markdown': './modules/markdown-tree.js',
};

/**
 * Load the parser for one kind, once per thread.
 *
 * A rejected load is dropped from the memo rather than retained: a loader
 * failure can be transient (`EMFILE` under fd pressure), and caching the
 * rejection would turn one bad moment into a dead worker.
 *
 * @param kind - Which parser to load
 * @returns The parser for that kind
 * @throws {ParserUnavailableError} If the parser module cannot be imported. The
 *   loader's own error is carried on `loaderError`, never re-thrown bare.
 */
export function loadParser(kind: DocumentParserKind): Promise<LoadedParser> {
  return memoizedLoad(parserLoads, kind, () => importParser(kind));
}

/**
 * Load a harness's memory-file reader, once per thread — the harness facts
 * lane's {@link loadParser}: the worker resolves the reader by the harness's
 * id, because a function cannot cross the thread boundary.
 *
 * @param harness - The harness whose reader to load
 * @returns Its reader
 * @throws {ParserUnavailableError} If the reader's module cannot be imported
 */
export function loadHarnessReader(harness: HarnessId): Promise<HarnessReader> {
  return memoizedLoad(harnessReaderLoads, harness, () => importHarnessReader(harness));
}

/**
 * Load the `data` instance's extractor, once per thread — the data job's
 * {@link loadParser}.
 *
 * @returns The extractor
 * @throws {ParserUnavailableError} If its module, or `jsonc-parser` under it, cannot be loaded
 */
export function loadDataExtractor(): Promise<DataExtractor> {
  return memoizedLoad(dataExtractorLoads, 'data', importDataExtractor);
}

/**
 * Load what reads a data file for the maps, once per thread: the extractor's own module.
 *
 * @throws {ParserUnavailableError} As {@link loadDataExtractor}
 */
export function loadDataTreeReader(): Promise<typeof readDataTree> {
  return memoizedLoad(dataTreeReaderLoads, 'data', () => importThenLoad('data', PARSER_MODULE_SPECIFIERS.data, async () => {
    const { readDataTree: read } = await import('./projection/data-extractor.js');
    // A map may have a fence read from deep in its own calls, so VAT's expressions are used first, as `utils/yaml` uses its library's.
    const limits = { outputDepth: 9, outputRows: 0, outputBytes: 0 };
    for (const word of ['a', 'a', '\u65E5', '\u65E5']) {
      read(`- [1, 0x1, 1.5, 1.5e3]\n- |\n  ${word}\n`.repeat(8), 'yaml', limits);
      read(` \n"${word}"`, 'jsonl', limits);
    }
    return () => Promise.resolve(read);
  }));
}

/**
 * Load the tsconfig parse with the vendored TypeScript under it, once per thread — the tsconfig
 * job's {@link loadParser}.
 *
 * @returns The job, TypeScript loaded
 * @throws {ParserUnavailableError} If its module or the vendored TypeScript cannot be loaded, or
 *   TypeScript lacks an internal the parse calls
 */
export function loadTsconfigParser(): Promise<TsconfigParse> {
  return memoizedLoad(tsconfigParseLoads, 'typescript', importTsconfigParse);
}

/**
 * Load the `ts` instance's extractor with the vendored TypeScript under it, once per thread — the
 * ts job's {@link loadParser}.
 *
 * @returns The extraction, TypeScript loaded
 * @throws {ParserUnavailableError} If its module or the vendored TypeScript cannot be loaded, or
 *   TypeScript lacks an internal the extraction reads
 */
export function loadTsExtractor(): Promise<TsExtract> {
  return memoizedLoad(tsExtractorLoads, 'ts', importTsExtractor);
}

/** The in-flight or settled loads of what compiles an adopter's module, what runs it and what parses a script for it, on {@link parserLoads}' terms. */
const moduleCompilerLoads = new Map<'typescript', Promise<CompileModule>>();
const moduleRunnerLoads = new Map<'maps', Promise<typeof runProgramJob>>();
const scriptReaderLoads = new Map<'maps-ts', Promise<() => ReadScript>>();
const markdownReaderLoads = new Map<'maps-markdown', Promise<ReadMarkdown>>();

/**
 * Load the compiler of an adopter's module with the vendored TypeScript under it, once per thread.
 *
 * @throws {ParserUnavailableError} If its module or the vendored TypeScript cannot be loaded
 */
export function loadModuleCompiler(): Promise<CompileModule> {
  return memoizedLoad(moduleCompilerLoads, 'typescript', () =>
    importThenLoad('typescript', './modules/compile.js', async () => (await import('./modules/compile.js')).loadCompileModule));
}

/**
 * Load what runs an adopter's compiled module, once per thread. It loads no TypeScript.
 *
 * @throws {ParserUnavailableError} If its module cannot be imported
 */
export function loadModuleRunner(): Promise<typeof runProgramJob> {
  return memoizedLoad(moduleRunnerLoads, 'maps', () =>
    importThenLoad('maps', PARSER_MODULE_SPECIFIERS.maps, async () => {
      const { runProgramJob: run } = await import('./modules/run-program.js');
      return () => Promise.resolve(run);
    }));
}

/**
 * Load what parses a script for the maps, once per thread. It runs a TypeScript of its own the first time it is called,
 * and then throws a {@link ParserUnavailableError} if the vendored file cannot be loaded.
 *
 * @throws {ParserUnavailableError} If its module cannot be imported
 */
export function loadScriptReader(): Promise<() => ReadScript> {
  return memoizedLoad(scriptReaderLoads, 'maps-ts', () =>
    importThenLoad('maps-ts', PARSER_MODULE_SPECIFIERS['maps-ts'], async () => {
      const { openClosedTypeScript } = await import('./modules/closed-typescript.js');
      const open = once(openClosedTypeScript);
      return () => Promise.resolve(open);
    }));
}

/**
 * Load what parses a Markdown file for the maps, once per thread.
 *
 * @throws {ParserUnavailableError} If its module, or `remark` under it, cannot be imported
 */
export function loadMarkdownReader(): Promise<ReadMarkdown> {
  return memoizedLoad(markdownReaderLoads, 'maps-markdown', () =>
    importThenLoad('maps-markdown', PARSER_MODULE_SPECIFIERS['maps-markdown'], async () => {
      const { readMarkdown } = await import('./modules/markdown-tree.js');
      return () => Promise.resolve(readMarkdown);
    }));
}

/**
 * The `import()` of the `ts` extractor, then its own load of the vendored TypeScript.
 *
 * @returns The extraction
 * @throws {ParserUnavailableError} If either cannot be loaded
 */
function importTsExtractor(): Promise<TsExtract> {
  return importThenLoad('ts', PARSER_MODULE_SPECIFIERS.ts, async () => (await import('./projection/ts-extractor.js')).loadTsExtract);
}

/**
 * The `import()` of the tsconfig parse, then its own load of the vendored TypeScript.
 *
 * @returns The job
 * @throws {ParserUnavailableError} If either cannot be loaded
 */
function importTsconfigParse(): Promise<TsconfigParse> {
  return importThenLoad('typescript', TSCONFIG_PARSE_SPECIFIER, async () => (await import('./projection/tsconfig-parse.js')).loadTsconfigParse);
}

/**
 * Import a job module that loads the vendored TypeScript itself, then run that load. A failed
 * import is `kind`'s {@link ParserUnavailableError}; a failed TypeScript load throws its own
 * (kind `typescript`, from `vendored-typescript.ts`), whichever job asked.
 *
 * @param kind - The job module's kind, for a failed import
 * @param specifier - Its specifier, for the error message only
 * @param importLoad - The `import()` of the module, reading its load function
 * @returns What the module's load function returns
 * @throws {ParserUnavailableError} If either cannot be loaded
 */
async function importThenLoad<Job>(kind: ParserModuleKind, specifier: string, importLoad: () => Promise<() => Promise<Job>>): Promise<Job> {
  let load: () => Promise<Job>;
  try {
    load = await importLoad();
  } catch (error) {
    throw new ParserUnavailableError(kind, specifier, error);
  }
  return load();
}

/**
 * The `import()` of a harness's reader. One harness exists, so one static
 * specifier; a second harness adds its branch here, and {@link PARSER_MODULE_SPECIFIERS}
 * fails to compile until it does.
 *
 * @param harness - The harness whose reader to load
 * @returns Its reader
 * @throws {ParserUnavailableError} If the module cannot be imported
 */
async function importHarnessReader(harness: HarnessId): Promise<HarnessReader> {
  try {
    return (await import('./projection/claude-memory.js')).claudeMemoryFactsOf;
  } catch (error) {
    throw new ParserUnavailableError(harness, PARSER_MODULE_SPECIFIERS[harness], error);
  }
}

/**
 * The `import()` of the data extractor. The module loads `jsonc-parser` as it
 * evaluates, so a missing library fails here too, inside the `try`.
 *
 * @returns The extractor
 * @throws {ParserUnavailableError} If the module cannot be imported
 */
async function importDataExtractor(): Promise<DataExtractor> {
  try {
    const { DATA_CONSUMERS, extractDataRowSets } = await import('./projection/data-extractor.js');
    return (input, limits, names) => extractDataRowSets(input, limits, names, DATA_CONSUMERS);
  } catch (error) {
    throw new ParserUnavailableError('data', PARSER_MODULE_SPECIFIERS.data, error);
  }
}

/**
 * The `import()`s of a parser, and nothing else.
 *
 * The export read is INSIDE the callback, and so inside the `try`, deliberately:
 * a module can fail by throwing while it evaluates, which surfaces at the
 * destructure rather than at the `import()` itself.
 *
 * @param kind - Which parser to load
 * @returns The parser for that kind
 * @throws {ParserUnavailableError} If the module cannot be imported
 */
async function importParser(kind: DocumentParserKind): Promise<LoadedParser> {
  try {
    if (kind === 'html') return { parseContent: (await import('./html-link-parser.js')).parseHtmlContent };
    return { parseContent: (await import('./link-parser.js')).parseMarkdownContent };
  } catch (error) {
    throw new ParserUnavailableError(kind, PARSER_MODULE_SPECIFIERS[kind], error);
  }
}
