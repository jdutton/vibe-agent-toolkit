/**
 * Fixture for `test/subpath-purity.test.ts`.
 *
 * One module edge of every shape a source file can write, so the purity
 * walker's detector is exercised rather than asserted. The detector used to be
 * `/from\s+'([^']+)'/gu` and saw ONLY the first of these; a lazy
 * `await import('…')` — the precise shape behind this repo's recorded "a lazy
 * import defers evaluation, not installation" trap — was invisible to the very
 * gate meant to catch it.
 *
 * The last two lines are the OTHER half of the fixture: prose that is textually an
 * import edge (`from "…"`) and semantically a sentence, and a method named `from`.
 * Neither may be reported as a package.
 *
 * Not built (the build tsconfig includes `src/**` only) and not linted
 * (`**\/test/fixtures/**` is ignored), so these unresolvable packages are inert.
 * The test-program typecheck does see them, hence the directives.
 */

// @ts-expect-error -- a fixture edge: the package deliberately does not exist (TypeScript 6 checks side-effect imports by default).
import 'side-effect-pkg';
// @ts-expect-error -- a fixture edge: the package deliberately does not exist.
import defaultImport from "double-quoted-pkg";

export { id } from './re-exported.js';

/**
 * @returns A package loaded through a single-quoted dynamic import
 */
export async function lazySingle(): Promise<unknown> {
  // @ts-expect-error -- a fixture edge: the package deliberately does not exist.
  return import('dynamic-single-pkg');
}

/**
 * @returns A package loaded through a double-quoted dynamic import
 */
export async function lazyDouble(): Promise<unknown> {
  // @ts-expect-error -- a fixture edge: the package deliberately does not exist.
  return await import("dynamic-double-pkg");
}

/**
 * @returns A package loaded through CommonJS interop
 */
export function required(): unknown {
  return require('cjs-required-pkg');
}

export const notAnEdge = `(referenced from "${String(defaultImport)}")`;
export const notAnEdgeEither = Buffer.from('method-argument');
