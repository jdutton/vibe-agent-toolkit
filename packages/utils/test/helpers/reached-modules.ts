/**
 * The one reader of a source file's module edges, for the tests that judge the utils source graph:
 * which builtins and packages an entry reaches (`subpath-purity.test.ts`) and whether any relative
 * import closes a cycle (`utils-import-cycles.test.ts`).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { safePath } from '../../src/path.js';
import { stripCommentLines } from '../test-helpers.js';

/** Everything an entry module's transitive source graph pulls in from outside itself. */
export interface ReachedModules {
  /** `node:*` builtins, verbatim (`node:fs/promises` stays distinct from `node:fs`). */
  builtins: Set<string>;
  /** Bare specifiers reduced to their package name (`@scope/pkg/sub` to `@scope/pkg`). */
  thirdParty: Set<string>;
}

/**
 * Every shape that puts a module edge into a source file.
 *
 * This used to be `/from\s+'([^']+)'/gu`, which saw ONE of them. It was blind
 * to `await import('pkg')`, to a bare `import 'pkg'` side-effect edge, and to
 * every double-quoted specifier, so the exact trap this repo has already
 * recorded ("a lazy import defers evaluation, not installation, so the wasm
 * runtime still ships to every rag adopter") walked straight through the gate
 * built to stop it, and the walker would have reported the entry pure.
 *
 * `\b(?:from|import|require)` then `[\s(]*` then the quote: one unnested
 * quantifier, so there is no backtracking to pay for. `export ... from` is covered
 * by `from`; `import.meta.url` is not, because `.` is not in `[\s(]`. A `from` after a dot is a
 * method, such as `Buffer.from('text')`, and never an edge.
 */
const IMPORT_SPECIFIER = /(?:(?<!\.)\bfrom|\b(?:require|import))[\s(]*['"]([^'"]+)['"]/gu;

/**
 * The character set a module specifier is drawn from.
 *
 * Admitting double quotes made the matcher reach prose it never saw before:
 * `fs-utils.ts` builds the message `(referenced from "${referrer}")`, whose
 * `from "..."` is textually an import edge and semantically a sentence. Screening
 * the CAPTURE rather than narrowing the matcher keeps every real shape in scope:
 * no specifier may contain `$`, a brace, a space or a backslash, so nothing
 * screened out here could have been an edge.
 */
const MODULE_SPECIFIER = /^[\w@./:~+-]+$/u;

/** `picomatch` to `picomatch`; `@scope/pkg/sub` to `@scope/pkg`. Not a filesystem path. */
const PACKAGE_NAME = /^(@[^/]+\/[^/]+|[^/]+)/u;

function packageNameOf(specifier: string): string {
  return PACKAGE_NAME.exec(specifier)?.[1] ?? specifier;
}

/**
 * Every module specifier one source file names, in source order: static, dynamic, side-effect
 * and re-export, in either quote style. Comment lines are skipped.
 *
 * @param file - An existing source file
 * @returns Its specifiers, verbatim
 * @throws Error when `file` does not exist: a walker that quietly drops an edge returns an empty
 *   set and makes every assertion over it pass vacuously
 */
function moduleSpecifiersOf(file: string): string[] {
  if (!existsSync(file)) {
    throw new Error(`source walker could not resolve source file: ${file}`);
  }
  const source = stripCommentLines(readFileSync(file, 'utf8'));
  const specifiers: string[] = [];
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[1];
    if (specifier !== undefined && MODULE_SPECIFIER.test(specifier)) specifiers.push(specifier);
  }
  return specifiers;
}

/**
 * The source file a relative specifier names, the emitted `.js` mapped back to its `.ts`.
 *
 * @param from - The importing file
 * @param specifier - A relative specifier it names
 * @returns The imported source file's path
 */
function relativeTarget(from: string, specifier: string): string {
  return safePath.join(safePath.resolve(from, '..'), specifier).replace(/\.js$/u, '.ts');
}

/**
 * Collect every `node:*` builtin AND every third-party package reachable from an
 * entry module's source graph.
 *
 * Walks every specifier {@link IMPORT_SPECIFIER} recognises transitively through relative
 * imports. (`test/fixtures/import-shapes/entry.ts` carries one edge of each shape, so the breadth
 * is exercised rather than claimed.) Any relative specifier that does not resolve to a real source
 * file is a hard error rather than a silent skip (`test/fixtures/dangling-import/entry.ts`
 * exercises that throw).
 *
 * Bare specifiers are collected rather than dropped: builtin-only purity says
 * nothing about whether an entry is installable in an environment where the
 * package's dependencies are absent, which is the property the README's
 * "Resolves with zero deps installed?" column claims.
 *
 * @param entryPath - The entry source file
 * @returns What its graph reaches outside itself
 */
export function collectReachedModules(entryPath: string): ReachedModules {
  const builtins = new Set<string>();
  const thirdParty = new Set<string>();
  const seen = new Set<string>();
  const queue = [entryPath];

  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);

    for (const specifier of moduleSpecifiersOf(current)) {
      if (specifier.startsWith('node:')) {
        builtins.add(specifier);
      } else if (specifier.startsWith('.')) {
        queue.push(relativeTarget(current, specifier));
      } else {
        thirdParty.add(packageNameOf(specifier));
      }
    }
  }

  return { builtins, thirdParty };
}

/**
 * Every `.ts` source file under a directory, recursively, sorted.
 *
 * @param directory - The directory to list
 * @returns Absolute forward-slashed paths
 * @throws Error on a symbolic link, which the source tree never holds
 */
export function sourceFilesUnder(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = safePath.join(directory, entry.name);
    // A link in the source tree would make the walk see a file twice or not at all; none belongs there.
    if (entry.isSymbolicLink()) throw new Error(`source walker met a symbolic link: ${path}`);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(path));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(path);
  }
  return files.sort((a, b) => a.localeCompare(b));
}

/**
 * The relative-import graph over a set of source files: each file's relative imports, resolved
 * to their source files. Every shape {@link IMPORT_SPECIFIER} sees is an edge, a type-only import
 * and a dynamic import included.
 *
 * @param files - The source files, each a node
 * @returns Each file's imported files, in source order, duplicates dropped
 */
export function relativeImportGraph(files: readonly string[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const targets = moduleSpecifiersOf(file)
      .filter((specifier) => specifier.startsWith('.'))
      .map((specifier) => relativeTarget(file, specifier));
    graph.set(file, [...new Set(targets)]);
  }
  return graph;
}
