/**
 * Comment-density ceilings, one per package with a `src/`, in percent of
 * non-blank lines. Read by `comment-density.ts` and asserted both ways by
 * the structure gate: a package may not rise above its entry, and an entry
 * more than a point above its package must be lowered. The table only moves
 * down, with one exception: a file that moves between packages may raise the
 * package it left, by the amount the move caused, and the entry says so. Re-seed with `bun run comment-density --print-ceilings` after a
 * deliberate prose reduction; never to admit growth.
 *
 * ⚠️ The tolerance is ASYMMETRIC by design — zero upward, one point downward.
 * A package sitting exactly at its ceiling (seeded to 0.1) reds the full tier
 * on ONE added comment line unless code lines come with it — including the
 * `-- reason` that `eslint-comments/require-description` requires on every
 * directive. That first red is not a flake: it is the ratchet asking whether
 * the prose earns its place, and the honest answers are to cut a line
 * elsewhere in the package or to lower nothing and add code.
 */
export const COMMENT_DENSITY_CEILINGS: Readonly<Record<string, number>> = {
  'agent-skills': 50.7,
  'claude-marketplace': 42.6,
  'cli': 43.2,
  // 29.7 → 31.7 when the 565-row unused-exports allowlist moved out of src
  // into a data file: those rows counted as CODE, so the seed was inflated by
  // ~1,000 lines of data and the ratio rose with no prose added. Banked to
  // 30.6 when the built-output path evaluator landed, and to 28.3 when the I/O boundary checks did.
  'dev-tools': 28.3,
  'discovery': 42.1,
  'lab': 49.1,
  'projection-sqlite': 53.7,
  'rag': 47.4,
  'rag-lancedb': 41.4,
  'resource-compiler': 37.8,
  // 54.7 -> 54.8 when `cache-root.ts` moved to utils (`io/fs/cache-root.ts`): the ratio rose
  // with no prose added, as for `dev-tools` above.
  'resources': 53.4,
  'schema': 41,
  'utils': 51.2,
  'vibe-agent-toolkit': 11.1,
};
