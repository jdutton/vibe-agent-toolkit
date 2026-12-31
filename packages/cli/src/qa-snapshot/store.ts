/**
 * The QA snapshot's on-disk layout — write one, read one back.
 *
 * ```
 * <dir>/manifest.json
 * <dir>/oracle/enumeration.<laneId>.txt
 * <dir>/oracle/parse-facts.txt
 * ```
 *
 * Two rules here are about the failure modes of a *comparison*, not about
 * tidiness, and both are load-bearing:
 *
 * - **A stale artifact must not survive a re-capture.** A snapshot directory is
 *   replaced wholesale rather than merged into, because an artifact left behind
 *   by a previous capture — a lane captured last time and not this one — reads
 *   to a later `compare` as *unchanged*, which is the one answer it must never
 *   invent.
 * - **A named-but-missing artifact is an error, never an empty string.** An
 *   empty artifact compares as a total deletion and presents as a catastrophic
 *   regression; refusing to load is the only reading that cannot mislead.
 *
 * Artifacts are UTF-8 with LF endings on disk and are LF-normalized on read, so
 * a capture taken on macOS is comparable against a Windows checkout.
 */

import { dirname } from 'node:path';

import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { forEachInOrder, relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { followedKindSync, planTreeChanges, applyTreePlan, mkdir, readdirSync, readFileSync, writeFile } from '@vibe-agent-toolkit/utils/io';

import {
  MANIFEST_FILENAME,
  ORACLE_DIR,
  SnapshotManifestSchema,
  type LoadedSnapshot,
  type SnapshotManifest,
} from './types.js';

/** The two fixed locations inside a snapshot directory. */
export interface SnapshotPaths {
  /** Absolute path to `manifest.json`. */
  manifest: string;
  /** Absolute path to the oracle-artifact subdirectory. */
  oracleDir: string;
}

/**
 * Resolve the fixed locations inside a snapshot directory.
 *
 * @param dir - Snapshot directory, absolute or relative to the cwd
 * @returns Absolute, forward-slashed paths for the manifest and the oracle subdirectory
 */
export function snapshotPaths(dir: string): SnapshotPaths {
  const root = safePath.resolve(dir);
  return {
    manifest: safePath.join(root, MANIFEST_FILENAME),
    oracleDir: safePath.join(root, ORACLE_DIR),
  };
}

/**
 * Write a snapshot directory: the manifest plus every artifact it carries.
 *
 * Creates the directory when it does not exist, and **replaces** it when it is
 * already a snapshot — see the module comment for why a merge is not an option.
 * Refuses to touch a non-empty directory that is not a snapshot, because
 * overwriting an arbitrary path a user typed is not recoverable.
 *
 * The write is ONE tree-change plan: the oracle directory is replaced whole (its
 * staged tree filled with every artifact) and the manifest beside it, together — a
 * failure leaves the previous snapshot exactly as it was, never a new manifest over
 * old artifacts.
 *
 * @param dir - Snapshot directory to write
 * @param manifest - Provenance and per-artifact bookkeeping for this capture
 * @param artifacts - Artifact relative path (forward-slashed, under the oracle directory) → text
 * @returns Nothing
 * @throws {Error} When `dir` is non-empty and holds no `manifest.json`, or an artifact is not under the oracle directory
 */
export async function writeSnapshot(
  dir: string,
  manifest: SnapshotManifest,
  artifacts: Map<string, string>,
): Promise<void> {
  const root = safePath.resolve(dir);
  const paths = snapshotPaths(root);

  assertWritableSnapshotDir(root, paths.manifest);
  const oracleArtifacts = [...artifacts].map(([name, text]) => ({ relative: oracleRelative(root, paths.oracleDir, name), text }));

  // Wholesale replacement, not a merge: an artifact from a previous capture
  // that this one does not produce would otherwise read as "unchanged".
  const plan = await planTreeChanges([
    {
      op: 'replace',
      dest: paths.oracleDir,
      ownership: { kind: 'vat-state' },
      label: 'snapshot oracle',
      fill: {
        from: 'write',
        write: (staged) => forEachInOrder(oracleArtifacts, async ({ relative, text }) => {
          const file = safePath.join(staged, relative);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, toLf(text), { encoding: 'utf8' });
        }),
      },
    },
    { op: 'replace-file', dest: paths.manifest, ownership: { kind: 'vat-state' }, contents: `${JSON.stringify(manifest, null, 2)}\n`, label: 'snapshot manifest' },
  ]);
  await applyTreePlan(plan);
}

/**
 * Where an artifact lies inside the oracle directory. `joinUnderRoot`, not `join`: an
 * artifact name is manifest data, and a `..` inside one must not be able to write outside
 * the snapshot directory. One outside the oracle directory is refused: it would survive a
 * re-capture, the stale artifact the wholesale replacement exists to prevent.
 */
function oracleRelative(root: string, oracleDir: string, name: string): string {
  const relative = safePath.relative(oracleDir, safePath.joinUnderRoot(root, name));
  if (relative === '' || relativeEscapesRoot(relative)) {
    throw new Error(`Snapshot artifact ${name} is not under ${ORACLE_DIR}/: every artifact is replaced with the oracle directory, so none may live elsewhere.`);
  }
  return relative;
}

/**
 * Load a snapshot directory: its manifest and every artifact the manifest names.
 *
 * @param dir - Snapshot directory to read
 * @returns The manifest plus artifact text, LF-normalized
 * @throws {Error} When the directory is not a snapshot, the manifest is
 *   unreadable or not this build's layout, or a named artifact is missing from
 *   disk
 */
export function readSnapshot(dir: string): LoadedSnapshot {
  const root = safePath.resolve(dir);
  const manifest = readManifest(root, snapshotPaths(root).manifest);

  const artifacts = new Map<string, string>();
  for (const name of manifestArtifactNames(manifest)) {
    artifacts.set(name, readArtifact(root, name));
  }

  return { dir: root, manifest, artifacts };
}

/**
 * Refuse to write into a directory that exists, holds files, and is not a
 * snapshot.
 *
 * @param root - Absolute snapshot directory
 * @param manifestPath - Absolute path its manifest would occupy
 * @returns Nothing; returns normally when writing is safe
 * @throws {Error} When the directory is non-empty and holds no manifest
 */
function assertWritableSnapshotDir(root: string, manifestPath: string): void {
  // The snapshot directory is the caller's own: its own `within`, and everything in it is read beneath it.
  if (followedKindSync(root, root) === 'absent') return;
  if (followedKindSync(manifestPath, root) !== 'absent') return;

  const entries = readdirSync(root);
  if (entries.length === 0) return;

  throw new Error(
    `Refusing to write a snapshot into ${root}: it is not empty and contains no ${MANIFEST_FILENAME}, ` +
      `so it is not a snapshot directory and writing here would destroy whatever is in it.\n` +
      `  It holds ${String(entries.length)} entries, including: ${entries.slice(0, 3).join(', ')}\n` +
      `  Pass an empty directory, a previous snapshot directory, or a path that does not exist yet.`,
  );
}

/**
 * Read and validate the manifest.
 *
 * The strict schema is the whole of "may this snapshot be read" — see
 * {@link SnapshotManifestSchema} for why there is no version integer beside it.
 *
 * @param root - Absolute snapshot directory, for error messages
 * @param manifestPath - Absolute path to `manifest.json`
 * @returns The manifest
 * @throws {Error} When it is absent, unparseable, or not this build's layout
 */
function readManifest(root: string, manifestPath: string): SnapshotManifest {
  if (followedKindSync(manifestPath, root) === 'absent') {
    throw new Error(
      `Not a snapshot directory: ${root}\n` +
        `  Expected ${MANIFEST_FILENAME} at its top level. Capture one with captureSnapshot() + writeSnapshot(${root}, …) from a test.`,
    );
  }

  const raw = readFileSync(manifestPath).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Unreadable snapshot manifest at ${manifestPath}: ${quotableParserError(error, manifestPath).message}`);
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`Unreadable snapshot manifest at ${manifestPath}: expected a JSON object.`);
  }

  const validated = SnapshotManifestSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(
      `Not a manifest this build can read, at ${manifestPath}:\n  ${issues}\n` +
        `  Comparing across layouts is refused rather than guessed — the failure mode of guessing is a confidently wrong "nothing changed". Re-capture both sides with the same VAT build.`,
    );
  }

  return validated.data;
}

/**
 * Every artifact path the manifest names, in a stable order.
 *
 * @param manifest - The loaded manifest
 * @returns Artifact relative paths: lanes, then parse facts
 */
function manifestArtifactNames(manifest: SnapshotManifest): string[] {
  const names: string[] = [];

  for (const lane of Array.isArray(manifest.lanes) ? manifest.lanes : []) {
    names.push(lane.artifact);
  }
  if (typeof manifest.parseFactArtifact === 'string') {
    names.push(manifest.parseFactArtifact);
  }

  return names;
}

/**
 * Read one artifact, refusing to substitute an empty string for a missing file.
 *
 * @param root - Absolute snapshot directory
 * @param name - Artifact path relative to it, forward-slashed
 * @returns The artifact text, LF-normalized
 * @throws {Error} When the manifest names a file that is not on disk
 */
function readArtifact(root: string, name: string): string {
  const file = safePath.joinUnderRoot(root, name);

  if (followedKindSync(file, root) === 'absent') {
    throw new Error(
      `Snapshot at ${root} names an artifact that is not on disk: ${name}\n` +
        `  Reading it as an empty string would compare as a wholesale deletion and present as a catastrophic regression, so the load is refused. Re-capture the snapshot.`,
    );
  }

  return toLf(readFileSync(file).toString('utf8'));
}

/**
 * Normalize CRLF to LF so a Windows checkout compares against a macOS capture.
 *
 * @param text - Artifact text as written or as read
 * @returns The same text with LF endings
 */
function toLf(text: string): string {
  return text.replaceAll('\r\n', '\n');
}
