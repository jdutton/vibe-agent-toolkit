/**
 * The `data` instance's default routes as globs, apart from their compiled matchers, so the config
 * schema can describe them without importing the router: `router.ts` compiles these, in this order,
 * and `project-config.ts` writes its description from them.
 */

import type { DataVariant } from '../schemas/projection-data.js';

/** One default route: the globs it matches and the variant it names. */
interface DataDefaultRoute {
  readonly globs: readonly string[];
  readonly variant: DataVariant;
}

/** The default routes, in the order they are asked; the first match names the variant. */
export const DEFAULT_DATA_ROUTE_GLOBS: readonly DataDefaultRoute[] = [
  { globs: ['**/package.json'], variant: 'json' },
  { globs: ['**/tsconfig*.json', '**/jsconfig*.json'], variant: 'jsonc' },
  { globs: ['**/pnpm-workspace.yaml'], variant: 'yaml' },
];

/** The extensions a data file is read by when no route names it, and the variant each reads as. */
export const DATA_VARIANT_BY_EXTENSION: ReadonlyMap<string, DataVariant> = new Map<string, DataVariant>([
  ['.json', 'json'],
  ['.jsonc', 'jsonc'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
]);

/** Line-delimited data extensions that are recognized and named, but not yet read. */
export const ANNOUNCED_DATA_EXTENSIONS: ReadonlySet<string> = new Set(['.jsonl', '.ndjson']);

/**
 * Classify a path by its extension alone, case-insensitively. Only the final path segment counts,
 * so `dir.json/file` has no extension. A readable extension answers its variant; an announced one
 * answers itself lower-cased; anything else answers nothing.
 */
export function dataExtensionOf(
  relativePath: string,
): { readonly variant: DataVariant } | { readonly announced: string } | undefined {
  const base = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) {
    return undefined;
  }
  const extension = base.slice(dot).toLowerCase();
  const variant = DATA_VARIANT_BY_EXTENSION.get(extension);
  if (variant !== undefined) {
    return { variant };
  }
  return ANNOUNCED_DATA_EXTENSIONS.has(extension) ? { announced: extension } : undefined;
}
