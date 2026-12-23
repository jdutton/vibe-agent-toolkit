/**
 * Every use of the I/O set in the code VAT ships: `scan-file.cjs` over each file in scope.
 */

import { globSync, readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import picomatch from 'picomatch';

import { PROJECT_ROOT } from '../common.js';
import { shippingCodeSources } from '../package-sources.js';
import { sourceOf } from '../typescript-ast.cjs';
import type { WorkspacePackage } from '../workspace-graph.js';

import { SHIPPING_SCRIPTS } from './io-set.cjs';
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

const isShippingScript = picomatch([...SHIPPING_SCRIPTS], { dot: true });
const PACKAGE_DIR = /^packages\/([^/]+)\//;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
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

/** Whether the scan covers `file`: a hand-written bin, or one of {@link SHIPPING_SCRIPTS}, of a published package. */
export function inScope(file: string, packages: readonly ScopePackage[]): boolean {
  if (publishedBins(packages).includes(file)) return true;
  if (!isShippingScript(file) || DECLARATION_FILE.test(file) || isTestSupport(file)) return false;
  const dir = PACKAGE_DIR.exec(file)?.[1];
  return packages.some((each) => each.dir === dir && !each.isPrivate);
}

/** What an entry of a manifest's `files` matches, repo-relative: a file, or everything in a directory. */
function entryGlobs(dir: string, entry: string): string[] {
  return [safePath.join('packages', dir, entry), safePath.join('packages', dir, entry, '**')];
}

/** The scripts among `files` that a published manifest's `files` ships as written and {@link inScope} leaves out. */
export function shippedOutOfScope(files: readonly string[], packages: readonly ScopePackage[]): string[] {
  const written = files.filter((file) => SCRIPT_FILE.test(file) && !DECLARATION_FILE.test(file) && !BUILD_OUTPUT.test(file) && !isTestSupport(file));
  return packages.filter((each) => !each.isPrivate).flatMap(({ dir, manifest }) => {
    const { false: taken = [], true: left = [] } = Object.groupBy((manifest['files'] ?? ['**']) as readonly string[], (entry) => String(entry.startsWith('!')));
    const isShipped = picomatch(taken.flatMap((entry) => entryGlobs(dir, entry)), { dot: true, ignore: left.flatMap((entry) => entryGlobs(dir, entry.slice(1))) });
    return written.filter((file) => isShipped(file) && !inScope(file, packages));
  });
}

/** Why `files` cannot all be scanned: the JSX sources of published packages among them, or undefined when there is none. */
export function jsxRefusal(files: readonly string[], packages: readonly ScopePackage[]): string | undefined {
  const unread = files.filter((file) => /\.[jt]sx$/.test(file) && inScope(file.slice(0, -1), packages));
  if (unread.length === 0) return undefined;
  return `io-boundary: the scan does not read JSX, so these would ship unchecked: ${unread.join(', ')}; teach scan.ts and typescript-ast.cjs to read them`;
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
 * the real tree).
 *
 * @param sources - Repo-relative path to text
 */
export function scanSources(sources: ReadonlyMap<string, string>): Scan {
  const specifiers = new Map<string, string>();
  const uses = [...sources].flatMap(([file, body]) => {
    const found = scanFile(file, sourceOf(body, file));
    for (const specifier of found.specifiers) if (!specifiers.has(specifier)) specifiers.set(specifier, file);
    return found.uses;
  });
  return { uses: uses.toSorted(byIdentity), specifiers };
}
