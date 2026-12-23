/**
 * vendor-manifest.ts — per-file SHA-256 hash manifest for the vendored
 * skill-creator directory. Used by preflight to detect mutation or tampering.
 *
 * Two public entry points:
 *   regenerateVendoredManifest(vendorDir)  — rewrite vendored.manifest.json
 *   verifyVendoredManifest(vendorDir)      — returns false on any mismatch
 */

import { createHash } from 'node:crypto';

import { compareCodeUnits, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { outside, requireFollowedStatSync, followedKindSync } from '@vibe-agent-toolkit/utils/io';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Schema (strict — VAT-produced output)
// ---------------------------------------------------------------------------

/** Maps forward-slash relative path → sha256 hex. */
export const VendoredManifestSchema = z
  .object({ files: z.record(z.string(), z.string()) })
  .strict();

export type VendoredManifest = z.infer<typeof VendoredManifestSchema>;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MANIFEST_FILENAME = 'vendored.manifest.json';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Walk `dir` recursively, collecting all regular files in deterministic
 * (sorted) order. Returns forward-slash paths relative to `baseDir`.
 */
function collectFiles(dir: string, baseDir: string): string[] {
  const results: string[] = [];

  const walk = (current: string): void => {
    const entries = outside.readdirSync('vatAsset', current).sort(compareCodeUnits);
    for (const name of entries) {
      const abs = safePath.join(current, name);
      // Followed beneath the vendored tree: every link's chain is read by its text first.
      const st = requireFollowedStatSync(abs, baseDir);
      if (st.isDirectory()) {
        walk(abs);
      } else {
        const rel = toForwardSlash(safePath.relative(baseDir, abs));
        results.push(rel);
      }
    }
  };

  walk(dir);
  return results;
}

/** Compute SHA-256 hex of a single file's bytes. */
function hashFile(absPath: string): string {
  const bytes = outside.readFileSync('vatAsset', absPath);
  return createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Walk `vendorDir`, hash every file (excluding the manifest itself), and
 * write `vendorDir/vendored.manifest.json` with a `{ files: Record<string,string> }`
 * shape.
 *
 * Deterministic: files are sorted lexicographically; keys are forward-slash
 * relative paths from `vendorDir`.
 */
export function regenerateVendoredManifest(vendorDir: string): void {
  const allFiles = collectFiles(vendorDir, vendorDir);
  // Exclude the manifest file itself so hashing is idempotent
  const filesToHash = allFiles.filter((rel) => rel !== MANIFEST_FILENAME);

  const files: Record<string, string> = {};
  for (const rel of filesToHash) {
    const abs = safePath.join(vendorDir, rel);
    files[rel] = hashFile(abs);
  }

  const manifest: VendoredManifest = { files };
  const manifestPath = safePath.join(vendorDir, MANIFEST_FILENAME);
  outside.writeFileSync('vatAsset', manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8' });
}

/**
 * Verify the integrity of `vendorDir` against its stored manifest.
 *
 * Fail-closed: returns `false` when:
 *   - `vendored.manifest.json` is absent, unparseable, or of the wrong shape
 *     (a manifest the OS REFUSES to read throws instead — that is not tampering)
 *   - Any listed file is missing on disk
 *   - Any listed file's current hash differs from the stored hash
 *   - Any on-disk file (other than the manifest itself) is NOT listed in the
 *     manifest — an extra/injected file is treated as tampering, not allowed.
 */
export function verifyVendoredManifest(vendorDir: string): boolean {
  const manifestPath = safePath.join(vendorDir, MANIFEST_FILENAME);
  // The vendored tree is the one probed: a refused probe or link chain throws — it is not tampering.
  if (followedKindSync(manifestPath, vendorDir) === 'absent') {
    return false;
  }

  let manifest: VendoredManifest;
  try {
    const raw = outside.readFileSync('vatAsset', manifestPath).toString('utf8');
    manifest = VendoredManifestSchema.parse(JSON.parse(raw));
  } catch (error) {
    // Not JSON, or JSON of the wrong shape: tampered, fail closed. A manifest the
    // OS refused to hand over has not been shown to be either — `false` here
    // fails preflight with the word "tampered" and sends the operator to reinstall
    // bytes that are fine — so a refusal propagates with its errno.
    if (error instanceof SyntaxError || error instanceof z.ZodError) return false;
    throw error;
  }

  for (const [rel, expectedHash] of Object.entries(manifest.files)) {
    const abs = safePath.join(vendorDir, rel);
    if (followedKindSync(abs, vendorDir) === 'absent') {
      return false;
    }
    const actualHash = hashFile(abs);
    if (actualHash !== expectedHash) {
      return false;
    }
  }

  // Fail-closed on extra files: every on-disk file (except the manifest itself)
  // must be accounted for in the manifest. An unlisted file is tampering.
  const onDisk = collectFiles(vendorDir, vendorDir);
  for (const rel of onDisk) {
    if (rel === MANIFEST_FILENAME) continue;
    if (!(rel in manifest.files)) {
      return false;
    }
  }

  return true;
}
