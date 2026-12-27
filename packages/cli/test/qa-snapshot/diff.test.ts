/**
 * Unit tests for the snapshot comparison.
 *
 * The load-bearing one is `pins the blind spot in the cheap line counter`: the
 * counter is an order-insensitive multiset difference, so a pure reordering
 * counts 0/0 while the texts differ. Status must therefore come from string
 * equality. Without that test, a future change could quietly start deriving
 * status from the counts and every reordering would report as `same` — a
 * confidently wrong "nothing changed", which is the one failure mode this whole
 * instrument exists to avoid.
 */

import { describe, expect, it } from 'vitest';

import type { EnumerationRoute } from '../../src/pipeline-oracles/types.js';
import {
  compareSnapshots,
  countLineDelta,
  extractHeaderFacts,
  headlineChanges,
  renderUnifiedDiff,
} from '../../src/qa-snapshot/diff.js';
import { renderCompareSummary } from '../../src/qa-snapshot/render.js';
import {
  type ArtifactDelta,
  type CompareReport,
  type LoadedSnapshot,
  type SnapshotManifest,
} from '../../src/qa-snapshot/types.js';

const BEFORE_DIR = '/snapshots/before';
const AFTER_DIR = '/snapshots/after';
const CORPUS_ROOT = '/workspaces/vibe-agent-toolkit';
const LANE_ARTIFACT = 'oracle/enumeration-resources.txt';
const PARSE_ARTIFACT = 'oracle/parse-facts.txt';
const LANE_SELECTOR = 'enumeration.resources';
const DOC_A_ROW = '0\tdocs/a.md';
const DOC_B_ROW = '1\tdocs/b.md';

/** A content key as `content-key.ts` renders it — no schema version in it. */
const CONTENT_KEY = 'markdown.deadbeef12345678';

/** Only what a test actually varies; everything else gets a fixed default. */
interface SnapshotOverrides {
  dir?: string;
  cacheNamespace?: string;
  platform?: string;
  corpusRoot?: string;
  corpusGitHead?: string | null;
  /** The lane's route; the walk route claims no portable order. */
  route?: EnumerationRoute;
  parseFactArtifact?: string | null;
  artifacts?: Readonly<Record<string, string>>;
}

/**
 * Build a `LoadedSnapshot` with one lane and no commands.
 *
 * @param overrides - The fields this test is about
 * @returns A loaded snapshot
 */
function loadedSnapshot(overrides: SnapshotOverrides = {}): LoadedSnapshot {
  const manifest: SnapshotManifest = {
    vatVersion: '0.1.42',
    cacheNamespace: overrides.cacheNamespace ?? '0.1.42',
    capturedAtIso: '2026-08-08T00:00:00.000Z',
    corpusRoot: overrides.corpusRoot ?? CORPUS_ROOT,
    corpusLabel: 'vat',
    platform: overrides.platform ?? 'darwin',
    nodeVersion: 'v22.11.0',
    corpusGitHead: overrides.corpusGitHead === undefined ? 'abc1234' : overrides.corpusGitHead,
    corpusGitDirty: false,
    lanes: [
      {
        laneId: 'resources',
        artifact: LANE_ARTIFACT,
        route: overrides.route ?? 'git-ls-files',
        orderPortable: overrides.route !== 'walk',
        enumeratedCount: 2,
        admittedCount: 2,
        collisionCount: 0,
        restatementDriftCount: 0,
        buildError: null,
      },
    ],
    parseFactArtifact: overrides.parseFactArtifact ?? null,
    parseFactBlobCount: null,
    parseFactKeyDisagreementCount: null,
    warnings: [],
  };

  return {
    dir: overrides.dir ?? BEFORE_DIR,
    manifest,
    artifacts: new Map(Object.entries(overrides.artifacts ?? {})),
  };
}

/**
 * Compare two snapshots that differ only in the artifacts and the overrides given.
 *
 * @param beforeArtifacts - Artifact map for the earlier side
 * @param afterArtifacts - Artifact map for the later side
 * @param beforeOverrides - Manifest overrides for the earlier side
 * @param afterOverrides - Manifest overrides for the later side
 * @returns The comparison report
 */
function comparePair(
  beforeArtifacts: Readonly<Record<string, string>>,
  afterArtifacts: Readonly<Record<string, string>>,
  beforeOverrides: SnapshotOverrides = {},
  afterOverrides: SnapshotOverrides = {},
): CompareReport {
  return compareSnapshots(
    loadedSnapshot({ ...beforeOverrides, dir: BEFORE_DIR, artifacts: beforeArtifacts }),
    loadedSnapshot({ ...afterOverrides, dir: AFTER_DIR, artifacts: afterArtifacts }),
  );
}

/**
 * Enumeration-oracle text with the header the real renderer emits.
 *
 * @param enumeratedCount - Value for the `enumeratedCount` header line
 * @param body - Rows after the header's terminating blank line
 * @returns Artifact text, LF-terminated
 */
function oracleText(enumeratedCount: number, body: readonly string[]): string {
  return [
    '# enumeration-snapshot',
    'lane: resources',
    `enumeratedCount: ${String(enumeratedCount)}`,
    '',
    '## enumerated (ordered, pre-deduplication)',
    ...body,
    '',
  ].join('\n');
}

/**
 * Find one row of a report by its selector.
 *
 * @param report - The comparison
 * @param name - The selector to look up
 * @returns The matching row
 */
function rowFor(report: CompareReport, name: string): ArtifactDelta {
  const delta = report.deltas.find((candidate) => candidate.name === name);
  if (delta === undefined) {
    throw new Error(`no delta named ${name}`);
  }
  return delta;
}

describe('countLineDelta', () => {
  it('counts an inserted line as added and nothing as removed', () => {
    expect(countLineDelta('a\nb', 'a\nx\nb')).toEqual({ addedLines: 1, removedLines: 0 });
  });

  it('counts a deleted line as removed and nothing as added', () => {
    expect(countLineDelta('a\nx\nb', 'a\nb')).toEqual({ addedLines: 0, removedLines: 1 });
  });

  it('counts a modified line as one added and one removed', () => {
    expect(countLineDelta('a\nb\nc', 'a\nB\nc')).toEqual({ addedLines: 1, removedLines: 1 });
  });

  it('counts a repeated line by multiplicity, not by presence', () => {
    expect(countLineDelta('a\na\na', 'a')).toEqual({ addedLines: 0, removedLines: 2 });
  });
});

describe('the blind spot in the cheap line counter', () => {
  const rows = [DOC_A_ROW, DOC_B_ROW];
  const reordered = [DOC_B_ROW, DOC_A_ROW];

  it('reports 0/0 for a pure reordering even though the texts differ', () => {
    const before = oracleText(2, rows);
    const after = oracleText(2, reordered);

    expect(before).not.toBe(after);
    expect(countLineDelta(before, after)).toEqual({ addedLines: 0, removedLines: 0 });
  });

  it('still marks a pure reordering as changed, because status comes from string equality', () => {
    const report = comparePair(
      { [LANE_ARTIFACT]: oracleText(2, rows) },
      { [LANE_ARTIFACT]: oracleText(2, reordered) },
    );

    const delta = rowFor(report, LANE_SELECTOR);
    expect(delta.status).toBe('changed');
    expect(delta.addedLines).toBe(0);
    expect(delta.removedLines).toBe(0);
    expect(report.changedCount).toBe(1);
  });
});

describe('extractHeaderFacts', () => {
  it('stops at the first blank line and ignores a key/value in a body row', () => {
    const facts = extractHeaderFacts(oracleText(265, ['bodyKey: not-a-header']));

    expect(facts.get('lane')).toBe('resources');
    expect(facts.get('enumeratedCount')).toBe('265');
    expect(facts.has('bodyKey')).toBe(false);
  });
});

describe('headlineChanges', () => {
  it('reports only the keys whose value moved, as name before→after', () => {
    expect(headlineChanges(oracleText(265, []), oracleText(267, []))).toEqual([
      'enumeratedCount 265→267',
    ]);
  });

  it('reports nothing when every header value held', () => {
    expect(headlineChanges(oracleText(265, ['x']), oracleText(265, ['y']))).toEqual([]);
  });
});

describe('compareSnapshots constraints', () => {
  it('compares content keys directly across builds — there is nothing to mask', () => {
    // Keys no longer carry a schema version, so the same bytes key identically
    // under any build of VAT. A key that DOES move is therefore real signal,
    // and must show up as a change rather than being masked away.
    const parseBefore = ['# parse-fact-snapshot', 'blobCount: 1', '', `## blob ${CONTENT_KEY}`, ''].join('\n');
    const parseAfter = ['# parse-fact-snapshot', 'blobCount: 1', '', '## blob markdown.0123456789abcdef', ''].join('\n');
    const lane = oracleText(2, [DOC_A_ROW]);

    const report = comparePair(
      { [LANE_ARTIFACT]: lane, [PARSE_ARTIFACT]: parseBefore },
      { [LANE_ARTIFACT]: lane, [PARSE_ARTIFACT]: parseAfter },
      { cacheNamespace: '0.1.42', parseFactArtifact: PARSE_ARTIFACT },
      { cacheNamespace: '0.1.43-dev-abc123', parseFactArtifact: PARSE_ARTIFACT },
    );

    expect(rowFor(report, 'parse-facts').status).toBe('changed');
    expect(report.constraints.some((note) => note.startsWith('MASKED:'))).toBe(false);
  });

  // ⚠️ There is no "refuses across format versions" case here any more, and the
  // guarantee did not move — it got EARLIER and stronger. `readSnapshot` now
  // validates each manifest against the strict `SnapshotManifestSchema` and
  // throws, so two incompatible layouts never reach `compareSnapshots` at all;
  // `store.test.ts` pins that. The integer this replaced sat in front of a blind
  // cast, so a manifest whose shape was wrong compared happily as long as the
  // number matched — and it only ever fired when a human remembered to move it.
  // An artifact present on one side only was never a layout question: see the
  // ADDED/REMOVED cases below.


  it('states that a different corpus root may make the snapshots incomparable', () => {
    const report = comparePair(
      { [LANE_ARTIFACT]: oracleText(2, []) },
      { [LANE_ARTIFACT]: oracleText(2, []) },
      { corpusRoot: CORPUS_ROOT },
      { corpusRoot: '/workspaces/some-other-repo' },
    );

    expect(report.constraints.some((note) => note.startsWith('CORPUS:'))).toBe(true);
  });

  it('names an artifact present on one side only', () => {
    const report = comparePair({ [LANE_ARTIFACT]: oracleText(2, []) }, {});

    expect(rowFor(report, LANE_SELECTOR).status).toBe('removed');
    expect(report.constraints.some((note) => note.startsWith('REMOVED:'))).toBe(true);
  });

  it('counts a whole one-sided artifact on the side that has it', () => {
    const text = oracleText(2, [DOC_A_ROW]);
    const lines = text.split('\n').length;

    expect(rowFor(comparePair({}, { [LANE_ARTIFACT]: text }), LANE_SELECTOR)).toMatchObject({ status: 'added', addedLines: lines, removedLines: 0 });
    expect(rowFor(comparePair({ [LANE_ARTIFACT]: text }, {}), LANE_SELECTOR)).toMatchObject({ status: 'removed', addedLines: 0, removedLines: lines });
    // Captured, and empty: a different claim from never captured, and no lines at all.
    expect(rowFor(comparePair({}, { [LANE_ARTIFACT]: '' }), LANE_SELECTOR)).toMatchObject({ status: 'added', addedLines: 0 });
  });

  it('reports parse facts only one capture named', () => {
    const report = comparePair({}, { [PARSE_ARTIFACT]: 'facts' }, {}, { parseFactArtifact: PARSE_ARTIFACT });

    expect(rowFor(report, 'parse-facts')).toMatchObject({ status: 'added', artifact: PARSE_ARTIFACT });
  });

  /** One artifact both sides hold, so only provenance differs. */
  const held = { [LANE_ARTIFACT]: oracleText(2, []) };

  it('states that a different commit may explain the differences, and a corpus with no commit as -', () => {
    const constraints = (before: string | null, after: string | null): string[] =>
      comparePair(held, held, { corpusGitHead: before }, { corpusGitHead: after }).constraints;

    expect(constraints('abc1234', 'def5678')).toStrictEqual([expect.stringContaining('corpusGitHead differs (abc1234 → def5678)')]);
    expect(constraints(null, 'def5678')).toStrictEqual([expect.stringContaining('(- → def5678)')]);
    expect(constraints('abc1234', null)).toStrictEqual([expect.stringContaining('(abc1234 → -)')]);
    expect(constraints(null, null)).toStrictEqual([]);
  });

  it('warns across hosts only about lanes whose order is the filesystem\'s', () => {
    const across = (route: EnumerationRoute): string[] =>
      comparePair(held, held, { platform: 'darwin' }, { platform: 'linux', route }).constraints;

    expect(across('walk')).toStrictEqual([expect.stringMatching(/^PLATFORM: platform differs \(darwin → linux\).*: resources\.$/u)]);
    expect(across('git-ls-files')).toStrictEqual([]);
  });
});

describe('renderUnifiedDiff', () => {
  it('says identical texts are identical, in no hunk', () => {
    expect(renderUnifiedDiff('a\nb', 'a\nb', { maxLines: 50, context: 1 })).toStrictEqual({ text: 'identical\n', truncated: false, totalHunks: 0 });
  });

  it.each([
    ['an insertion', 'a\nc', 'a\nb\nc', '@@ -1,2 +1,3 @@\n a\n+b\n c\n'],
    ['a deletion', 'a\nb\nc', 'a\nc', '@@ -1,3 +1,2 @@\n a\n-b\n c\n'],
    ['a line kept between two changes', 'a\nk\nb', 'A\nk\nB', '@@ -1,3 +1,3 @@\n-a\n+A\n k\n-b\n+B\n'],
    ['lines added around one kept', 'x\nk\nq', 'k\ny\nz', '@@ -1,3 +1,3 @@\n-x\n k\n-q\n+y\n+z\n'],
    ['an addition ahead of a kept line', 'k\nx', 'n\nk\ny', '@@ -1,2 +1,3 @@\n+n\n k\n-x\n+y\n'],
  ])('aligns %s', (_name, before, after, text) => {
    expect(renderUnifiedDiff(before, after, { maxLines: 50, context: 1 })).toStrictEqual({ text, truncated: false, totalHunks: 1 });
  });

  it('numbers a side with no line in its hunk 0, as an insertion with no context has', () => {
    expect(renderUnifiedDiff('a\nc', 'a\nb\nc', { maxLines: 50, context: 0 }).text).toBe('@@ -0,0 +2,1 @@\n+b\n');
    expect(renderUnifiedDiff('a\nb\nc', 'a\nc', { maxLines: 50, context: 0 }).text).toBe('@@ -2,1 +0,0 @@\n-b\n');
  });

  it('gives changes far apart a hunk each, numbered on its own lines', () => {
    const lines = ['1', '2', '3', '4', '5', '6', '7'];
    const after = lines.with(0, 'one').with(6, 'seven');

    const result = renderUnifiedDiff(lines.join('\n'), after.join('\n'), { maxLines: 50, context: 1 });

    expect(result).toStrictEqual({ text: '@@ -1,2 +1,2 @@\n-1\n+one\n 2\n@@ -6,2 +6,2 @@\n 6\n-7\n+seven\n', truncated: false, totalHunks: 2 });
  });

  it('refuses to align past the line budget, and compares by position', () => {
    // One line longer than the budget, on either side alone.
    const long = `${'same\n'.repeat(20_000)}last`;
    const short = 'same\nother';

    const grown = renderUnifiedDiff(short, long, { maxLines: 10, context: 1 });
    expect(grown).toMatchObject({ truncated: true, totalHunks: 1 });
    expect(grown.text).toContain('2 before / 20001 after lines exceed the 20000-line LCS budget');
    expect(grown.text).toContain('-2: other\n+2: same\n');
    expect(grown.text).toContain('1 position(s) differ; 19999 line(s) of length difference are not shown');
    expect(renderUnifiedDiff(long, short, { maxLines: 10, context: 1 }).text).toContain('20001 before / 2 after');
  });

  it('emits a hunk header and the changed lines when the diff fits', () => {
    const result = renderUnifiedDiff('a\nb\nc', 'a\nB\nc', { maxLines: 50, context: 1 });

    expect(result.truncated).toBe(false);
    expect(result.totalHunks).toBe(1);
    expect(result.text).toContain('@@');
    expect(result.text).toContain('-b');
    expect(result.text).toContain('+B');
  });

  it('sets truncated and states the cap rather than silently cutting the text', () => {
    const before = Array.from({ length: 30 }, (_, index) => `old-${String(index)}`).join('\n');
    const after = Array.from({ length: 30 }, (_, index) => `new-${String(index)}`).join('\n');

    const result = renderUnifiedDiff(before, after, { maxLines: 5, context: 0 });

    expect(result.truncated).toBe(true);
    expect(result.text).toContain('TRUNCATED');
    expect(result.text).toContain('of 61 diff lines');
  });

  it('names the real bail reason when it is the table budget, not the line budget', () => {
    const before = Array.from({ length: 3000 }, (_, index) => `old-${String(index)}`).join('\n');
    const after = Array.from({ length: 3000 }, (_, index) => `new-${String(index)}`).join('\n');

    const result = renderUnifiedDiff(before, after, { maxLines: 6, context: 1 });

    expect(result.truncated).toBe(true);
    expect(result.text).toContain('POSITIONAL');
    expect(result.text).not.toContain('20000-line');
  });
});

describe('renderCompareSummary', () => {
  it('collapses an all-identical report to a few lines that name no artifact', () => {
    const lane = oracleText(2, [DOC_A_ROW]);
    const report = comparePair({ [LANE_ARTIFACT]: lane }, { [LANE_ARTIFACT]: lane });

    const lines = renderCompareSummary(report).trimEnd().split('\n');

    expect(report.changedCount).toBe(0);
    expect(lines.length).toBeLessThan(12);
    expect(lines.join('\n')).not.toContain(LANE_SELECTOR);
    expect(lines.join('\n')).toContain('All 1 artifacts identical.');
  });

  it('shows a table with counts and a detail hint once something moved', () => {
    const report = comparePair(
      { [LANE_ARTIFACT]: oracleText(265, [DOC_A_ROW]) },
      { [LANE_ARTIFACT]: oracleText(267, [DOC_A_ROW, DOC_B_ROW]) },
    );

    const text = renderCompareSummary(report);

    expect(text).toContain('artifact');
    expect(text).toContain(LANE_SELECTOR);
    expect(text).toContain('enumeratedCount 265→267');
    expect(text).toContain('1 of 1 artifacts changed.');
    // The drill-down hint names the API a caller reaches for and the artifact
    // to pass it. It named `vat pipeline compare … --detail` until that verb was
    // deleted; a hint that names a command nobody can run is worse than none.
    expect(text).toContain('renderDetailHeader + renderUnifiedDiff');
    expect(text).toContain(`'${LANE_SELECTOR}'`);
  });
});
