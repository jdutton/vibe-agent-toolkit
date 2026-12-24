/**
 * Version information and context detection
 */

import { outside, resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';

/**
 * This CLI's own version, from its own manifest. A function, not a value read as the module loads:
 * the entry point calls it once its last-resort exit is in place, so a manifest that cannot be read
 * ends as an error of VAT's rather than as Node's.
 */
export function vatVersion(): string {
  const manifest = outside.readFileSync('vatAsset', resolveFromImportMeta(import.meta.url, '../package.json'));
  return (JSON.parse(manifest.toString('utf8')) as { version: string }).version;
}

export interface VersionContext {
  type: 'dev' | 'local' | 'global';
  path?: string;
}

/**
 * The version line alone: `<ver>` plus whatever the cwd-derived context adds.
 *
 * Kept private because it is exactly the string that could not identify a
 * binary — `global` and "no context" both collapse to a bare `<ver>`.
 */
function formatVersionLine(ver: string, context: VersionContext | null): string {
  if (!context) {
    return ver;
  }

  switch (context.type) {
    case 'dev':
      return `${ver}-dev (${context.path ?? 'unknown'})`;
    case 'local':
      return `${ver} (local: ${context.path ?? 'unknown'})`;
    case 'global':
      return ver;
  }
}

/**
 * Format the `--version` output: the version line, then the resolved path of
 * the binary that produced it.
 *
 * **Why the binary path is unconditional.** The `-dev (<path>)` suffix is
 * CWD-derived: `bin/vat.ts` computes its context from
 * `findNodeWorkspaceRoot` of the working directory, so the *same* branch build invoked by
 * absolute path from an adopter checkout resolves `Context: global` and printed
 * a bare `0.1.41-rc.8` — byte-identical to what the released rc.8 prints. The
 * only way to tell them apart was `VAT_DEBUG=1` plus knowing to look for the
 * `Binary:` line. Every adopter delta test runs in exactly that directory, so
 * the identity check the whole testing protocol depends on was unperformable
 * where the tests actually run.
 *
 * `binaryPath` is a property of what ACTUALLY ran (derived from the entry
 * module's own `import.meta.filename`, not from the cwd), which is why it can
 * answer the question the context label cannot. It is a required parameter on
 * purpose: a defaulted one would let a caller be added that silently ships the
 * old, unidentifiable output.
 *
 * The version stays on line 1 so `--version` output still matches
 * `/^\d+\.\d+\.\d+/`; the provenance is appended, never prepended.
 */
export function getVersionString(
  ver: string,
  context: VersionContext | null,
  binaryPath: string
): string {
  return `${formatVersionLine(ver, context)}\n  binary: ${binaryPath}`;
}
