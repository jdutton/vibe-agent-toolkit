/**
 * The one loader of VAT's vendored TypeScript, and the only route by which any shipped code
 * reaches `./vendor/typescript.cjs`.
 *
 * ## Why a vendored copy, not the project's `typescript`
 *
 * Per-file rows are keyed by content alone, so the parser that produced them must be VAT code: a
 * TypeScript loaded from the adopter's tree would make rows depend on that tree's version. The copy
 * is `lib/typescript.js` of this package's exact-pinned `typescript` devDependency, written by
 * `build` (`packages/dev-tools/src/vendor-typescript.ts`) and shipped as a plain file in `dist/vendor/`.
 * It is never resolvable as `typescript`, so no hoist or override can swap it, and it ships inside
 * the package whose version the cache namespace reads (`cache-namespace.ts`): the TypeScript that
 * answered is identified by the VAT version. The project's own `typescript` is never loaded.
 *
 * ## Why `.cjs`
 *
 * `lib/typescript.js` is CommonJS and this package is `"type": "module"`, so under a `.js` name it
 * would import as an EMPTY module (no exports, no error). The `.cjs` extension states the format
 * wherever the file is copied, packed or unpacked; its `default` is `module.exports`, which is all
 * this loader reads. The committed `vendor/typescript.d.cts` types it.
 *
 * ## Threads
 *
 * TypeScript's parsers recurse on nesting, so a call over DOCUMENT bytes runs only in a parse worker,
 * at the worker's configured stack. The main thread may load it later for module resolution, which
 * reads strings and options only. Each thread loads it at most once.
 *
 * ## Deferred
 *
 * Importing this module loads no TypeScript (it imports only `cache-namespace.js`,
 * `memoized-load.js`, `parse-cache.js`, `parse-limits.js`, the utilities that read a file, and `node:url`): the `import()` is inside
 * {@link loadVendoredTypeScript}, so a run that needs no TypeScript never pays its load. Its importers are the worker's job modules, the
 * tsconfig parse (`projection/tsconfig-parse.ts`), the `ts` extractor (`projection/ts-extractor.ts`) and the compile
 * of an adopter's module (`modules/compile.ts`) and the TypeScript maps are given trees by (`modules/closed-typescript.ts`,
 * which evaluates the file in a context of its own), which the parse worker loads through `parser-loader.ts`; and the main thread's resolve step
 * (`projection/ts-resolve-step.ts`), which loads it only when a statement names a resolved-graph
 * relation; and the TypeScript facade (`ts-facade.ts`), which takes its refusal for a missing member from here.
 * `parser-import-boundary.test.ts` holds that list, both ways.
 */

import { fileURLToPath } from 'node:url';

import { decodeTextContent } from '@vibe-agent-toolkit/utils';
import { outside } from '@vibe-agent-toolkit/utils/io';

import { ownManifest } from './cache-namespace.js';
import { memoizedLoad } from './memoized-load.js';
import { ParserUnavailableError } from './parse-cache.js';
import { isStackOverflow } from './parse-limits.js';
import type ts from './vendor/typescript.cjs';

/**
 * TypeScript's members that do I/O: `sys`, what builds a host or a program on it, and the config-file
 * readers. The `typescript` row of dev-tools' `io-boundary/io-set.cjs`, held equal to it by a type test.
 */
export type TypeScriptIoMember =
  | 'sys' | 'setSys' | 'server' | 'createCompilerHost' | 'createIncrementalCompilerHost' | 'createProgram'
  | 'createIncrementalProgram' | 'createWatchProgram' | 'createWatchCompilerHost' | 'createSolutionBuilder'
  | 'createSolutionBuilderHost' | 'createSolutionBuilderWithWatch' | 'createSolutionBuilderWithWatchHost'
  | 'findConfigFile' | 'readConfigFile' | 'readJsonConfigFile' | 'getParsedCommandLineOfConfigFile';

/**
 * The loaded TypeScript as VAT's code may use it: without its I/O members, so a read of one is a
 * compile error wherever the module is held. Annotate every holder with this, never with the module's
 * own type, which would give the members back (the I/O boundary scan refuses that type elsewhere).
 */
export type VendoredTypeScript = Omit<typeof ts, TypeScriptIoMember>;

/** The vendored file, relative to this module, for the error message only; the `import()` below stays a static literal. */
const VENDORED_TYPESCRIPT_SPECIFIER = './vendor/typescript.cjs';

/**
 * The load failure, naming the vendored file by its ABSOLUTE path, so the message says where the file
 * should have been. Resolved only here, when the error is built: a load that succeeds never pays it.
 *
 * @param loaderError - The import's own failure, or one describing a wrong shape
 * @returns The error to throw
 */
function vendoredTypeScriptUnavailable(loaderError: unknown): ParserUnavailableError {
  return new ParserUnavailableError('typescript', vendoredFile(), loaderError);
}

function vendoredFile(): string {
  return fileURLToPath(new URL(VENDORED_TYPESCRIPT_SPECIFIER, import.meta.url));
}

/**
 * The refusal for a vendored TypeScript that lacks an internal a caller relies on: internals sit
 * outside the public typings, so each caller checks the ones it calls and refuses rather than guesses.
 *
 * @param name - The internal that is missing
 * @param caller - Who calls it, as the message names it ("the tsconfig parse")
 * @returns The error to throw
 */
export function vendoredTypeScriptLacks(name: string, caller: string): ParserUnavailableError {
  return vendoredTypeScriptUnavailable(new Error(`the vendored TypeScript has no ${name}, which ${caller} calls`));
}

/** The declared version, read once: the manifest does not change mid-process. */
let declaredVersion: string | undefined;

/**
 * The TypeScript version VAT answers with, read from this package's own manifest and loading no module.
 * `build`'s vendor step refuses unless `devDependencies.typescript` is one exact version and the
 * installed copy is it, so the declaration is the loaded module's `version`. It is the one source of
 * `typescriptVersion` on served and computed runs alike, and of the skew rows.
 *
 * @returns The exact version `devDependencies.typescript` declares
 * @throws {Error} If the manifest declares no exact `typescript` devDependency
 */
export function vendoredTypeScriptVersion(): string {
  if (declaredVersion !== undefined) return declaredVersion;
  const declared = (ownManifest() as { devDependencies?: Record<string, unknown> } | undefined)?.devDependencies?.['typescript'];
  if (typeof declared !== 'string') throw new Error('resources declares no typescript devDependency');
  declaredVersion = declared;
  return declared;
}

/** This thread's in-flight or settled load, on `memoizedLoad`'s terms (one entry: the one kind). */
const typescriptLoads = new Map<'typescript', Promise<VendoredTypeScript>>();

/**
 * Load VAT's vendored TypeScript, once per thread.
 *
 * A rejected load is dropped rather than retained (`memoizedLoad`), so a transient failure is retried.
 *
 * @returns The TypeScript compiler API, typed without its I/O members
 * @throws {ParserUnavailableError} If the vendored file cannot be imported (an install or build that
 *   never wrote it), or imports as something that is not TypeScript. The loader's own error, or one
 *   describing the shape, is carried on `loaderError`.
 */
export function loadVendoredTypeScript(): Promise<VendoredTypeScript> {
  return memoizedLoad(typescriptLoads, 'typescript', importVendoredTypeScript);
}

/**
 * The `import()` of the vendored file, and a check that what it held is TypeScript. The `default`
 * read is inside the `try`: a module that throws while it evaluates fails there too.
 *
 * The shape check is what keeps a broken file off the documents: a 0-byte or wrong-format file
 * imports WITHOUT error, as `{ default: {} }`, and the first caller's `ts.createSourceFile` would
 * then throw a `TypeError` inside a per-document catch, blaming each document in turn.
 *
 * @returns The module's `default` (its `module.exports`)
 * @throws {ParserUnavailableError} If the file cannot be imported, or its `default` lacks a
 *   `createSourceFile` function or a string `version`
 */
async function importVendoredTypeScript(): Promise<VendoredTypeScript> {
  let loaded: Partial<VendoredTypeScript> | undefined;
  try {
    loaded = (await import('./vendor/typescript.cjs')).default;
  } catch (error) {
    throw vendoredTypeScriptUnavailable(error);
  }
  return checkedShape(loaded);
}

/**
 * The same file evaluated by `evaluate`, for a caller that needs its values to be of a context of its own.
 *
 * @param evaluate - Runs the file's code as the CommonJS module it is, and returns its `module.exports`
 * @throws {ParserUnavailableError} As {@link loadVendoredTypeScript}. A full stack is thrown as it is: a map may ask from deep in its own calls
 */
export function evaluateVendoredTypeScript(evaluate: (code: string) => unknown): VendoredTypeScript {
  let evaluated: unknown;
  try {
    evaluated = evaluate(decodeTextContent(outside.readFileSync('vatAsset', vendoredFile())).text);
  } catch (error) {
    throw isStackOverflow(error) ? error : vendoredTypeScriptUnavailable(error);
  }
  return checkedShape(evaluated as Partial<VendoredTypeScript> | undefined);
}

/** @throws {ParserUnavailableError} If what the file held is not TypeScript */
function checkedShape(loaded: Partial<VendoredTypeScript> | undefined): VendoredTypeScript {
  if (!isTypeScriptModule(loaded)) {
    const shapeError = new Error(
      'the file imported, but its default export has no createSourceFile function, string version, ScriptTarget and JSDocParsingMode ' +
        '(an empty, truncated or wrong-format file)',
    );
    throw vendoredTypeScriptUnavailable(shapeError);
  }
  useExpressions(loaded);
  return loaded;
}

/**
 * Has TypeScript use its regular expressions before it reads a file. The engine compiles one at its first use and at its
 * second, for one-byte and for wider text apart, and Node 22 ends the process if the stack is then full: a comment deep
 * in a file could do it. `typescript-expressions.test.ts` holds the script to each one in the scanner and the parser.
 */
export function useExpressions(typescript: Pick<VendoredTypeScript, 'createSourceFile' | 'ScriptTarget' | 'JSDocParsingMode'>): void {
  const options = { languageVersion: typescript.ScriptTarget.Latest, jsDocParsingMode: typescript.JSDocParsingMode.ParseForTypeErrors };
  for (const word of ['a', 'a', '\u65E5', '\u65E5']) {
    // The bracket left open has it word an error, which takes one more.
    typescript.createSourceFile('a.ts', `#!${word}\n/// <reference path="${word}"/>\n/// <amd-dependency path="${word}" name="${word}"/>\n// ${word}\n/** @jsx ${word} */\n(a`, options);
  }
}

/**
 * Whether an imported `default` is the TypeScript compiler API, by the two members every caller
 * relies on first.
 *
 * @param loaded - The module's `default`
 * @returns True when it has what {@link useExpressions} reads, and a string `version`
 */
function isTypeScriptModule(loaded: Partial<VendoredTypeScript> | undefined): loaded is VendoredTypeScript {
  return typeof loaded?.createSourceFile === 'function' && typeof loaded.version === 'string'
    && typeof loaded.ScriptTarget === 'object' && typeof loaded.JSDocParsingMode === 'object';
}
