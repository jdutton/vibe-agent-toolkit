/**
 * Which facet imports another, as `docs/facets.md` states it: a facet depends on the envelope and the
 * harness, so splitting the lab stays a move. A dynamic import counts as one. What two facets share belongs in `src/harness/`.
 */

import { readdirSync, readFileSync } from 'node:fs';

import { compareCodeUnits, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { expect, it } from 'vitest';

const FACETS = safePath.resolve(import.meta.dirname, '..', 'src', 'facets');

/** The two that do, each to be moved to the harness when its facet is next split or reworked. */
const KNOWN = ['memory/capture.ts imports ../perf/stats.js', 'verdict/union.ts imports ../perf/arms-report-file.js'];

it('no facet imports another but the two the docs name', () => {
  const found = readdirSync(FACETS, { recursive: true, encoding: 'utf8' })
    .map((file) => toForwardSlash(file))
    .filter((file) => /\.c?ts$/.test(file))
    .flatMap((file) =>
      [...readFileSync(safePath.join(FACETS, file), 'utf8').matchAll(/(?: from |import\()'(\.\.\/[a-z][^']*)'/g)].map(([, specifier = '']) => `${file} imports ${specifier}`),
    );
  expect(found.toSorted(compareCodeUnits)).toEqual(KNOWN);
});
