/**
 * A relative or absolute path as written; a package path as Node looks for the package, the file asked
 * for by its own name. TypeScript's resolution is not used: it knows no markdown, so all it can answer
 * for `pkg/core.md` is the declaration beside it, `core.md.d.ts`.
 */

import { basename, dirname, isAbsolute } from 'node:path';

import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { nodeModulesAbove, relativeEscapesRoot, safePath, toForwardSlashAnyPlatform, VatError } from '@vibe-agent-toolkit/utils';
import { ASSET_REFERENCE_UNREADABLE_CODE, entryPresentIn, followedKindSync, outside } from '@vibe-agent-toolkit/utils/io';

import { exportedPath } from './package-exports.js';

const PACKAGE_JSON = 'package.json';

/** Whether `candidate` resolves, its link chain read beneath the importing file's directory (a refusal throws). */
function markdownPathPresent(candidate: string, containingFile: string): boolean {
  return followedKindSync(candidate, dirname(containingFile)) !== 'absent';
}

/**
 * Resolve a markdown import path to an absolute file path
 *
 * @param modulePath - The import path (e.g., "./core.md", "@pkg/prompts/core.md")
 * @param containingFile - The absolute path of the file doing the import
 * @returns Absolute path to the file, or null if not found. A package may map the path to a file that is no
 *   document: see {@link isMarkdownPath}
 * @throws When the system refuses a look, a link leads to the network, or a package's own manifest is broken
 *
 * @example
 * ```typescript
 * // Relative import
 * resolveMarkdownPath('./core.md', '/path/to/file.ts')
 * // → '/path/to/core.md'
 *
 * // Node modules import
 * resolveMarkdownPath('@pkg/prompts/core.md', '/path/to/file.ts')
 * // → '/path/to/node_modules/@pkg/prompts/core.md'
 * ```
 */
export function resolveMarkdownPath(modulePath: string, containingFile: string): string | null {
  // Handle relative paths (normalize to forward slashes for cross-platform)
  const normalizedPath = toForwardSlashAnyPlatform(modulePath);
  // eslint-disable-next-line local/no-dotdot-containment -- this classifies an import SPECIFIER as relative (module-resolution grammar: `./` and `../` are the relative forms), not a path as contained; nothing here is a sink.
  if (normalizedPath.startsWith('./') || normalizedPath.startsWith('../')) {
    return resolveRelativePath(modulePath, containingFile);
  }

  // Handle absolute paths (rare, but possible)
  if (isAbsolute(modulePath)) {
    return markdownPathPresent(modulePath, containingFile) ? modulePath : null;
  }

  // Handle node_modules paths
  return resolvePackagePath(modulePath, dirname(containingFile));
}

/** Whether a path, as an import writes it or as it resolves, is a markdown file's. Anything else is for Node to load. */
export function isMarkdownPath(path: string): boolean {
  return path.endsWith('.md');
}

/** {@link resolveMarkdownPath} for a relative path. */
function resolveRelativePath(modulePath: string, containingFile: string): string | null {
  const containingDir = dirname(containingFile);
  const absolutePath = safePath.resolve(containingDir, modulePath);

  return markdownPathPresent(absolutePath, containingFile) ? absolutePath : null;
}

/**
 * {@link resolveMarkdownPath} for a package's path. The package first, as Node picks it: the one the
 * importer is in, when it has that name and says what it exports; else the one in the nearest
 * `node_modules` that has it, and no other. In it, the file its `exports` map the path to. Of a path an
 * installed one says nothing of, the file that is there: Node would refuse it, but nothing here is loaded.
 */
function resolvePackagePath(modulePath: string, containingDir: string): string | null {
  const [name] = /^@[^/]*\/[^/]*/.exec(modulePath) ?? /^[^/]*/.exec(modulePath) ?? [''];
  const subpath = modulePath.slice(name.length + 1);
  const plainSubpath = safePath.join('.', subpath);
  if (relativeEscapesRoot(plainSubpath)) return null;
  const own = packageAround(containingDir);
  const ownManifest = own === undefined ? undefined : manifestOf(own, modulePath);
  if (own !== undefined && ownManifest?.name === name && ownManifest.exports !== undefined && ownManifest.exports !== null) {
    return presentIn(own, exportedPath(ownManifest.exports, `./${subpath}`) ?? null);
  }

  const holder = nodeModulesAbove(containingDir).find((directory) => entryPresentIn(directory, name, 'packageResolution'));
  if (holder === undefined) return null;
  const directory = safePath.join(holder, name);
  const exported = exportedPath(manifestOf(directory, modulePath)?.exports, `./${subpath}`);
  return presentIn(directory, exported === undefined ? plainSubpath : exported);
}

/** The path of the package's file `inPackage`; `null` when it has none, or the package closes it (`null`). */
function presentIn(directory: string, inPackage: string | null): string | null {
  return inPackage !== null && entryPresentIn(directory, inPackage, 'packageResolution') ? safePath.joinUnderRoot(directory, inPackage) : null;
}

/** The folders with a `package.json` that `directory` is in, the nearest first, not past a `node_modules`. */
function* packagesAround(directory: string): Generator<string> {
  for (let at = directory; basename(at) !== 'node_modules'; at = dirname(at)) {
    if (entryPresentIn(at, PACKAGE_JSON, 'packageResolution')) yield at;
    if (dirname(at) === at) return;
  }
}

/** The directory of the package `directory` is in, as Node finds it. */
function packageAround(directory: string): string | undefined {
  const [nearest] = packagesAround(directory);
  return nearest;
}

/** The outermost package `directory` is in: a workspace's root, where it is in one. */
export function outermostPackageAround(directory: string): string | undefined {
  return [...packagesAround(directory)].at(-1);
}

/** The text of a `package.json`: a named pipe is refused, not waited on, and a byte-order mark is no part of it. */
function textOf(manifest: string): string {
  const reader = outside.openForReadingSync('packageResolution', manifest);
  try {
    return new TextDecoder('utf-8').decode(reader.readAll());
  } finally {
    reader.close();
  }
}

/** What the `package.json` in `directory` says; `undefined` when there is none. */
function manifestOf(directory: string, modulePath: string): { name?: unknown; exports?: unknown } | undefined {
  if (!entryPresentIn(directory, PACKAGE_JSON, 'packageResolution')) return undefined;
  const manifest = safePath.join(directory, PACKAGE_JSON);
  try {
    return (JSON.parse(textOf(manifest)) as { name?: unknown; exports?: unknown } | null) ?? undefined;
  } catch (cause) {
    const quotable = quotableParserError(cause, manifest);
    throw new VatError(ASSET_REFERENCE_UNREADABLE_CODE, `Cannot resolve '${modulePath}': ${manifest} cannot be read (${String(quotable)}). Fix or reinstall the package.`, { cause: quotable });
  }
}
