/**
 * The npm package a bare specifier names. Pure string folding, with no host and no state, so a
 * stored-reduce subject module may load it (`ts-imports.ts` also asks the running Node for its
 * built-ins, which a subject's closure may not).
 */

/** A posix separator. Specifiers are authored module text, never host paths: a backslash is not one. */
export const SLASH = /\//;

/** `scheme:` prefix (RFC 3986 scheme). A drive letter reads as a scheme, so `C:/x` is not bare. */
export const SCHEME_PREFIX = /^[A-Za-z][\d+.A-Za-z-]*:/;

/**
 * The npm package a bare specifier names: its first segment, or its first two when it starts with `@`.
 * A specifier is bare when it starts with none of `.`, `/`, `#` or a `scheme:`; NULL otherwise, `node:`
 * specifiers included. A drive letter (`C:/x`) reads as a scheme, so its package is NULL: no npm name
 * contains `:`, so the result still equals the dependency name for every string that can be one.
 *
 * @param specifier - A module specifier
 * @returns The package name, or null when the specifier is not bare
 */
export function bareSpecifierPackage(specifier: string): string | null {
  if (specifier === '' || '.#/'.includes(specifier.charAt(0)) || SCHEME_PREFIX.test(specifier)) {
    return null;
  }
  const segments = specifier.split(SLASH);
  const count = specifier.startsWith('@') ? 2 : 1;
  return segments.slice(0, count).join('/');
}
