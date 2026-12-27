/** What the tests over the real tree share: the bins ESLint is never asked about, and a use to plant. */

/** Every bin written by hand, which no build output stands in for. A package that gains or loses one edits this. */
export const HAND_WRITTEN_BINS = ['packages/resource-compiler/bin/vat-compile-resources', 'packages/vibe-agent-toolkit/bin/vat'];

/** A use no shipping file makes, on a line of its own whatever the file ends with. */
export const PLANTED = '\n;globalThis.fetch;\n';
export const PLANTED_USE = 'global fetch';
