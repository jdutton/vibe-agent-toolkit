/**
 * The shipping sources an import-boundary structure test holds its rule over.
 */

import { toForwardSlash } from '@vibe-agent-toolkit/utils';

import { packageSources } from '../src/package-sources.js';

/** Packages that ship nothing to a user, so no import boundary holds over them. */
const PRIVATE_PACKAGES = ['packages/dev-tools/', 'packages/lab/'] as const;

/** The shipping packages' sources, and the files among them where `detect` found something. */
interface ShippingImporters {
  /** Every shipping package source file, repo-relative, with its text. */
  readonly files: ReadonlyMap<string, string>;
  /** Each file `detect` reported a non-empty list for, with that list. */
  readonly importers: ReadonlyMap<string, string[]>;
}

/**
 * Run `detect` over every shipping package's source (the private packages
 * excluded) and keep the files it found something in.
 *
 * @param detect - What one file's text (at its repo-relative path) imports that the boundary guards
 * @param sources - The sources to scan; {@link packageSources} unless a boundary needs a wider crawl
 * @returns The shipping sources and their importers
 */
export function shippingImporters(
  detect: (body: string, file: string) => string[],
  sources: ReadonlyMap<string, string> = packageSources(),
): ShippingImporters {
  const files = new Map(
    [...sources].filter(([file]) => !PRIVATE_PACKAGES.some((prefix) => toForwardSlash(file).startsWith(prefix))),
  );
  const importers = new Map(
    [...files].map(([file, body]) => [file, detect(body, file)] as [string, string[]]).filter(([, found]) => found.length > 0),
  );
  return { files, importers };
}
