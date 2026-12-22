/**
 * io/resolve's primitives: Node's module resolver and dynamic import, each counted and classified
 * through {@link perform}. The only place utils calls `createRequire(...).resolve` or `import()` on
 * a computed path.
 *
 * - {@link resolvePackage} is always a `packageResolution` purpose call (design 2.2: every Node
 *   resolution is one), counting `io.resolve.calls`.
 * - {@link importModule} is an ordinary call classified by the module's path, counting
 *   `io.import.dynamic`.
 *
 * Node members are looked up on the module's default object at call time, so a spy or fault
 * injector that patches the object sees every call.
 */

import nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';

import { perform, performLookup } from '../place/primitives.js';

/**
 * Resolve `specifier` as Node's `require.resolve` would from `from`.
 *
 * Counts `io.resolve.calls` once, with purpose `packageResolution`, whether it resolves or throws,
 * as a lookup (`performLookup`): the place of the path it resolved to, or, for a resolution that
 * throws, host in a root (unclassified with none), as `whichSync`'s miss counts.
 *
 * @param from - The file resolution starts from: a `file:` URL (string or URL) or an absolute path
 * @param specifier - The module or asset specifier
 * @returns The resolved absolute path, OS-native (Node's own answer)
 * @throws Node's resolution error (`MODULE_NOT_FOUND`, `ERR_PACKAGE_PATH_NOT_EXPORTED`, ...), unchanged
 */
export function resolvePackage(from: string | URL, specifier: string): string {
  let resolved: string | null = null;
  try {
    resolved = nodeModule.createRequire(from).resolve(specifier);
    return resolved;
  } finally {
    performLookup('resolvePackage', 'io.resolve.calls', resolved, 'packageResolution');
  }
}

/**
 * Dynamically import the module at `absPath` (through its `file:` URL, which Windows requires).
 *
 * Counts `io.import.dynamic` once and the module path's place, whether the import succeeds or throws.
 *
 * @param absPath - The module's absolute path, either separator
 * @returns The module namespace
 * @throws The import's own error (a missing module, a syntax error, a throw at evaluation), unchanged
 */
export async function importModule<T = unknown>(absPath: string): Promise<T> {
  perform('importModule', 'io.import.dynamic', absPath, null);
  const mod: unknown = await import(pathToFileURL(absPath).href);
  return mod as T;
}
