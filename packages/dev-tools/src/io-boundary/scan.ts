/**
 * Every use of the I/O set in the code VAT ships: `scan-file.cjs` over each file in scope.
 */

import { globSync, readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import { PROJECT_ROOT } from '../common.js';
import { shippingCodeSources } from '../package-sources.js';
import { sourceOf } from '../typescript-ast.cjs';
import type { WorkspacePackage } from '../workspace-graph.js';

import { isTestSupport, scanFile, type Use } from './scan-file.cjs';

/** What a set of sources uses and loads. */
export interface Scan {
  /** One per file, kind and member, sorted by them. */
  readonly uses: readonly Use[];
  /** Every non-relative specifier loaded at run time, with the first file that loads it. */
  readonly specifiers: ReadonlyMap<string, string>;
}

/** What the scope needs to know of a workspace package. */
export type ScopePackage = Pick<WorkspacePackage, 'dir' | 'isPrivate' | 'manifest'>;

/** The one place in the io module, per area, that may call Node, and the one that reads the environment. */
const APPROVED = /^packages\/utils\/src\/io\/(?:[^/]+\/primitives|env)\.ts$/;

const SOURCE_FILE = /^packages\/([^/]+)\/src\/.*\.[cm]?[jt]s$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const BUILD_OUTPUT = /^packages\/[^/]+\/dist\//;

/** @returns Repo-relative path of each `bin` a published package ships as written, not as build output */
export function publishedBins(packages: readonly ScopePackage[]): string[] {
  return packages.filter((each) => !each.isPrivate).flatMap(({ dir, manifest }) => {
    const bin = manifest['bin'] ?? {};
    const targets = typeof bin === 'string' ? [bin] : Object.values(bin as Record<string, string>);
    return targets.map((target) => safePath.join('packages', dir, target)).filter((file) => !BUILD_OUTPUT.test(file));
  });
}

/** Whether the scan covers `file`: a source or a hand-written bin of a published package. */
export function inScope(file: string, packages: readonly ScopePackage[]): boolean {
  if (publishedBins(packages).includes(file)) return true;
  const dir = SOURCE_FILE.exec(file)?.[1];
  if (dir === undefined || DECLARATION_FILE.test(file) || isTestSupport(file)) return false;
  return packages.some((each) => each.dir === dir && !each.isPrivate);
}

/** Why `files` cannot all be scanned: the JSX sources of published packages among them, or undefined when there is none. */
export function jsxRefusal(files: readonly string[], packages: readonly ScopePackage[]): string | undefined {
  const unread = files.filter((file) => /\.[jt]sx$/.test(file) && inScope(file.slice(0, -1), packages));
  if (unread.length === 0) return undefined;
  return `io-boundary: the scan does not read JSX, so these would ship unchecked: ${unread.join(', ')}; teach scan.ts and typescript-ast.ts to read them`;
}

/**
 * The real tree's sources in scope, bins included.
 *
 * @returns Repo-relative path to text
 * @throws {Error} When a published package has a JSX source ({@link jsxRefusal})
 */
export function readScanSources(packages: readonly ScopePackage[]): ReadonlyMap<string, string> {
  const refusal = jsxRefusal(globSync('packages/*/src/**/*.{tsx,jsx}', { cwd: PROJECT_ROOT }).map((file) => toForwardSlash(file)), packages);
  if (refusal !== undefined) throw new Error(refusal);
  const sources = new Map([...shippingCodeSources()].filter(([file]) => inScope(file, packages)));
  for (const bin of publishedBins(packages)) sources.set(bin, readFileSync(safePath.join(PROJECT_ROOT, bin), 'utf8'));
  return sources;
}

function byIdentity(left: Use, right: Use): number {
  return compareCodeUnits(left.file, right.file) || compareCodeUnits(left.kind, right.kind) || compareCodeUnits(left.member, right.member);
}

/**
 * Scan `sources`, which the caller has already limited to the scope ({@link readScanSources} for
 * the real tree). The io module's primitives and `env.ts` are where the I/O set may be used, so
 * they make no uses; what they load is still listed.
 *
 * @param sources - Repo-relative path to text
 */
export function scanSources(sources: ReadonlyMap<string, string>): Scan {
  const specifiers = new Map<string, string>();
  const uses = [...sources].flatMap(([file, body]) => {
    const found = scanFile(file, sourceOf(body, file));
    for (const specifier of found.specifiers) if (!specifiers.has(specifier)) specifiers.set(specifier, file);
    return APPROVED.test(file) ? [] : found.uses;
  });
  return { uses: uses.toSorted(byIdentity), specifiers };
}
