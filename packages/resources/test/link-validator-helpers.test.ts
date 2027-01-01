/**
 * Unit tests for the pure helpers extracted from validateLocalFileLink.
 *
 * These cover the union branches and case-mismatch paths that integration
 * tests exercise end-to-end but that vitest coverage instrumentation only
 * counts for unit tests.
 */

import { issueLocation } from '@vibe-agent-toolkit/utils';
import type { ShippingRefusal } from '@vibe-agent-toolkit/utils/git';
import { type RealpathTable } from '@vibe-agent-toolkit/utils/io';
import { afterEach, describe, expect, it } from 'vitest';

import { DeferredArtifacts } from '../src/deferred-artifacts.js';
import {
  checkAnchor,
  deferredArtifactIssue,
  escapeNonAscii,
  fileExistenceIssue,
  fragmentIndex,
  gitIgnoreSafetyIssue,
  normalizationMismatchIssue,
  resolutionFailureIssue,
  type GitIgnoreCheckOptions,
} from '../src/link-validator.js';
import type { ResourceLink } from '../src/types.js';

function makeLink(href: string, line = 1): ResourceLink {
  return { type: 'local_file', href, text: 'link', line, nodeType: 'link' };
}

const PROJECT_ROOT = '/project';
const SOURCE = `${PROJECT_ROOT}/docs/page.md`;
const TARGET_FOO = `${PROJECT_ROOT}/foo.md`;
const TARGET_MISSING = `${PROJECT_ROOT}/missing.md`;
const TARGET_SECRET = `${PROJECT_ROOT}/secret.md`;
const TARGET_OUTSIDE = '/elsewhere/other.md';
const LINK_FOO = 'foo.md';
const LINK_ABSOLUTE_NO_ROOT = '/foo.md';

/**
 * The filled realpath column `gitIgnoreSafetyIssue` reads — hand-written, and
 * covering the project root as well as every target these tests judge.
 *
 * Identity rows: none of these paths exist on disk, and the production fill
 * answers a path it cannot canonicalize with `safePath.resolve()`, which is the
 * identity for an already-absolute POSIX path. Writing the table by hand instead
 * of calling `fillRealpaths` keeps these unit tests free of both I/O and a
 * platform-dependent root — which is exactly what `realpathRowFrom` taking a table
 * rather than a cache is for. Each row is a canonical path with no fault.
 *
 * ⚠️ A missing row THROWS, so every target below must be listed here.
 */
const REALPATHS: RealpathTable = new Map(
  [PROJECT_ROOT, TARGET_FOO, TARGET_SECRET, TARGET_OUTSIDE].map((p) => [p, { path: p, fault: null }]),
);

function makeOptions(overrides: Partial<GitIgnoreCheckOptions> = {}): GitIgnoreCheckOptions {
  return { projectRoot: PROJECT_ROOT, realpaths: REALPATHS, shipping: new Map([...SHIPPING, ...refusedRows]), ...overrides };
}

/** The filled shipping column: every file these tests judge may ship, but for what {@link refuseOnly} says. */
const SHIPPING: GitIgnoreCheckOptions['shipping'] = new Map([SOURCE, TARGET_FOO, TARGET_SECRET].map((path) => [path, 'ships']));
const refusedRows = new Map<string, ShippingRefusal>();

/** One file may not ship. */
function refuseOnly(refused: string, why: ShippingRefusal['why'], byLink = false, askGitIn?: string): void {
  refusedRows.set(refused, { why, namedBy: 'document', ...(byLink && { link: refused }), ...(askGitIn !== undefined && { askGitIn }) });
}

/** A DeferredArtifacts model whose only entry's `dest` is `relPath` (project-root-relative). */
function makeDeferredArtifactsCovering(relPath: string): DeferredArtifacts {
  return DeferredArtifacts.from(
    [{ files: [{ source: '__unused-source__', dest: relPath }], skillDir: PROJECT_ROOT }],
    PROJECT_ROOT,
  );
}

/** A DeferredArtifacts model whose only entry's `source` is `relPath` (project-root-relative). */
function makeDeferredArtifactsCoveringAsSource(relPath: string): DeferredArtifacts {
  return DeferredArtifacts.from(
    [{ files: [{ source: relPath, dest: '__unused-dest__' }], skillDir: PROJECT_ROOT }],
    PROJECT_ROOT,
  );
}

describe('resolutionFailureIssue', () => {
  it('returns broken_file with documented absolute_no_root message', () => {
    const issue = resolutionFailureIssue(
      { kind: 'absolute_no_root', href: LINK_ABSOLUTE_NO_ROOT, anchor: undefined },
      makeLink(LINK_ABSOLUTE_NO_ROOT),
      SOURCE,
    );
    expect(issue?.code).toBe('LINK_BROKEN_FILE');
    expect(issue?.message).toContain('requires a configured projectRoot');
    expect(issue?.suggestion).toContain('Rewrite as a source-relative link');
  });

  it('returns broken_file with documented absolute_escapes_root message', () => {
    const issue = resolutionFailureIssue(
      { kind: 'absolute_escapes_root', href: '/../etc/passwd', resolvedPath: '/etc/passwd', anchor: undefined },
      makeLink('/../etc/passwd'),
      SOURCE,
    );
    expect(issue?.code).toBe('LINK_BROKEN_FILE');
    expect(issue?.message).toContain('escapes the project root via path traversal');
  });

  it('returns null for resolved kind (caller continues)', () => {
    expect(
      resolutionFailureIssue(
        { kind: 'resolved', resolvedPath: '/project/foo.md', anchor: undefined },
        makeLink('foo.md'),
        SOURCE,
      ),
    ).toBeNull();
  });

  it('returns null for anchor_only kind (defensive no-op)', () => {
    expect(
      resolutionFailureIssue({ kind: 'anchor_only' }, makeLink('#section'), SOURCE),
    ).toBeNull();
  });

  it('preserves the original href in the broken_file message', () => {
    const issue = resolutionFailureIssue(
      { kind: 'absolute_no_root', href: '/some/path.md', anchor: undefined },
      makeLink('/some/path.md'),
      SOURCE,
    );
    expect(issue?.message).toContain('"/some/path.md"');
  });
});

/**
 * The fold-only verdict — the one link outcome whose truth depends on which
 * machine asks.
 *
 * **The fixture is code-generated, and both forms are escape sequences.** A
 * committed accented filename cannot be trusted to arrive decomposed: macOS
 * editors and git checkouts re-normalize, so a literal would silently be NFC on
 * both sides and the test would pin nothing.
 *
 * This block drives the ISSUE layer with a hand-written verdict. The judge that
 * produces `match: 'normalized'` from a real directory listing is pinned
 * separately, in `packages/utils/test/fs-utils.test.ts` — the two halves are in
 * different packages, and one `match` field is the whole seam between them.
 */
describe('normalizationMismatchIssue', () => {
  const NFD_NAME = 'cafe\u0301.md';
  const NFC_NAME = 'caf\u00E9.md';
  const NFC_TARGET = `${PROJECT_ROOT}/${NFC_NAME}`;

  it('has a fixture that differs as bytes and agrees only after folding', () => {
    // Guard the premise. Both assertions have to hold or every case below is
    // demonstrating something other than what it claims.
    //
    // Comparing the two constants to EACH OTHER cannot fail — they are two
    // distinct literals, so that comparison is settled at authoring time and
    // pins nothing. The premise that can actually go false is a property of
    // `NFD_NAME` itself: that it is really decomposed (not silently already
    // NFC) and that folding it lands exactly on `NFC_NAME`.
    expect(NFD_NAME).not.toBe(NFD_NAME.normalize('NFC'));
    expect(NFD_NAME.normalize('NFC')).toBe(NFC_NAME);
  });

  it('warns when the link resolves only by NFC folding', () => {
    // Disk holds the DECOMPOSED name; the link asks for the composed one. The
    // file opens on the author's macOS box and 404s on Linux — and before this
    // code existed the run was silent, because the folded judge answered
    // "exists, exact match".
    const issue = normalizationMismatchIssue(
      { match: 'normalized', resolvedPath: NFC_TARGET, correction: { asked: NFC_NAME, actual: NFD_NAME } },
      makeLink(NFC_NAME),
      SOURCE,
    );

    expect(issue?.code).toBe('LINK_NORMALIZATION_MISMATCH');
    expect(issue?.severity).toBe('warning');
  });

  it('escapes both spellings so the difference is visible at all', () => {
    const issue = normalizationMismatchIssue(
      { match: 'normalized', resolvedPath: NFC_TARGET, correction: { asked: NFC_NAME, actual: NFD_NAME } },
      makeLink(NFC_NAME),
      SOURCE,
    );

    // Quoted verbatim these two render as the same glyphs, so a message that
    // did not escape them would show the reader two identical strings and
    // assert they differ. Both code points must appear.
    expect(issue?.message).toContain(String.raw`caf\u{E9}.md`);
    expect(issue?.message).toContain(String.raw`cafe\u{301}.md`);
    expect(issue?.message).not.toContain(NFD_NAME);
  });

  it('suggests the NFC spelling for BOTH sides, not the raw name on disk', () => {
    // Telling the author to "use the name on disk" would hand them an NFD link
    // that an editor or a git checkout is liable to renormalize straight back.
    // The stable fix renames the file.
    const issue = normalizationMismatchIssue(
      { match: 'normalized', resolvedPath: NFC_TARGET, correction: { asked: NFC_NAME, actual: NFD_NAME } },
      makeLink(NFC_NAME),
      SOURCE,
    );

    expect(issue?.suggestion).toContain(String.raw`caf\u{E9}.md`);
    expect(issue?.suggestion).not.toContain(String.raw`cafe\u{301}.md`);
  });

  it.each([
    // The healthy case. A byte-identical accented filename is not a finding —
    // without this row the warning could fire on every accented name and the
    // suite would not notice.
    { label: 'a byte-exact match', match: 'exact' as const, actual: NFC_NAME },
    // Already reported, as an error, by fileExistenceIssue — which runs first.
    { label: 'a case mismatch', match: 'case_mismatch' as const, actual: 'CAFE.md' },
    { label: 'an absent target', match: 'absent' as const, actual: undefined },
  ])('stays silent for $label', ({ match, actual }) => {
    const fileResult = actual === undefined
      ? { match, resolvedPath: NFC_TARGET }
      : { match, resolvedPath: NFC_TARGET, correction: { asked: NFC_NAME, actual } };

    expect(normalizationMismatchIssue(fileResult, makeLink(NFC_NAME), SOURCE)).toBeNull();
  });
});

describe('escapeNonAscii', () => {
  it('leaves ASCII alone and escapes the rest by code point', () => {
    expect(escapeNonAscii('README.md')).toBe('README.md');
    expect(escapeNonAscii('caf\u00E9')).toBe(String.raw`caf\u{E9}`);
    expect(escapeNonAscii('cafe\u0301')).toBe(String.raw`cafe\u{301}`);
  });

  it('escapes an astral code point as one unit, not as a surrogate pair', () => {
    // Iterating a string by index would split this into two lone surrogates and
    // print two meaningless escapes. Filenames really do contain emoji.
    expect(escapeNonAscii('\u{1F600}.md')).toBe(String.raw`\u{1F600}.md`);
  });
});

describe('fileExistenceIssue', () => {
  it('returns null when file exists', () => {
    expect(
      fileExistenceIssue(
        { exists: true, resolvedPath: '/project/foo.md' },
        makeLink('foo.md'),
        SOURCE,
      ),
    ).toBeNull();
  });

  it('returns broken_file with "File not found" when missing and no case match', () => {
    // 🚨 No project root: the message used to print the ABSOLUTE path while the
    // same issue's `location` was relativised to `process.cwd()` — one issue,
    // two roots. Every message path now goes through the root `location` uses.
    const issue = fileExistenceIssue(
      { exists: false, resolvedPath: TARGET_MISSING },
      makeLink('missing.md'),
      SOURCE,
    );
    expect(issue?.code).toBe('LINK_BROKEN_FILE');
    // The source lies outside cwd, so its cwd-relative spelling climbs: it is
    // no `location`, and is named in the message instead.
    expect(issue?.message).toBe(
      `File not found: ${issueLocation(TARGET_MISSING, process.cwd())} (${issueLocation(SOURCE, process.cwd())})`,
    );
    expect(issue).not.toHaveProperty('location');
  });

  it('carries no `suggestion` when it has none to make', () => {
    // 🪤 `linkExtras(link, source, root, '')` spread an EMPTY suggestion onto
    // the issue — a field that says nothing, present on every missing-file
    // issue, copied to three siblings. Absent, not empty.
    const issue = fileExistenceIssue(
      { exists: false, resolvedPath: TARGET_MISSING },
      makeLink('missing.md'),
      SOURCE,
      PROJECT_ROOT,
    );
    expect(issue).not.toHaveProperty('suggestion');
  });

  it('keeps the absolute path out of the message when projectRoot is known', () => {
    // `location` is project-relative per the issue anchor contract; a message
    // that spells the same file absolutely leaks the developer's home directory
    // into every CI log and contradicts its own sibling field.
    const issue = fileExistenceIssue(
      { exists: false, resolvedPath: '/project/docs/missing.md' },
      makeLink('docs/missing.md'),
      SOURCE,
      '/project',
    );
    expect(issue?.message).toBe('File not found: docs/missing.md');
  });

  it('returns broken_file with case-mismatch hint when the spelling differs', () => {
    const issue = fileExistenceIssue(
      {
        exists: false,
        resolvedPath: '/project/readme.md',
        correction: { asked: 'readme.md', actual: 'README.md' },
      },
      makeLink('readme.md'),
      SOURCE,
    );
    expect(issue?.code).toBe('LINK_BROKEN_FILE');
    expect(issue?.message).toContain('case mismatch');
    expect(issue?.message).toContain('"readme.md"');
    expect(issue?.message).toContain('"README.md"');
    expect(issue?.suggestion).toBe('Use "README.md" instead of "readme.md"');
  });

  it('quotes EVERY wrong component, so following the suggestion opens the file', () => {
    // 🪤 The correction used to be a basename, and with a directory component
    // misspelled too an author who followed it verbatim still had a 404.
    const issue = fileExistenceIssue(
      {
        exists: false,
        resolvedPath: '/project/Docs/Readme.md',
        correction: { asked: 'Docs/Readme.md', actual: 'docs/readme.md' },
      },
      makeLink('Docs/Readme.md'),
      SOURCE,
    );
    expect(issue?.suggestion).toBe('Use "docs/readme.md" instead of "Docs/Readme.md"');
  });
});

describe('deferredArtifactIssue', () => {
  const covering = makeDeferredArtifactsCovering('docs/dist/out.md');

  it('spells the artifact against the project root, like its `location`', () => {
    // The fourth message that printed `resolvedPath` verbatim. Same rule as
    // `fileExistenceIssue`: the root `location` uses is the root the message
    // uses, and with no root that is `process.cwd()`, never an absolute path.
    const withRoot = deferredArtifactIssue(
      { exists: false, resolvedPath: `${PROJECT_ROOT}/docs/dist/out.md` },
      makeLink('dist/out.md'),
      SOURCE,
      covering,
      PROJECT_ROOT,
    );
    expect(withRoot?.code).toBe('LINK_DEFERRED_ARTIFACT');
    expect(withRoot?.message).toContain('docs/dist/out.md');
    expect(withRoot?.message).not.toContain(PROJECT_ROOT);
    expect(withRoot).not.toHaveProperty('suggestion');

    const withoutRoot = deferredArtifactIssue(
      { exists: false, resolvedPath: `${PROJECT_ROOT}/docs/dist/out.md` },
      makeLink('dist/out.md'),
      SOURCE,
      covering,
    );
    expect(withoutRoot?.message).toContain(issueLocation(`${PROJECT_ROOT}/docs/dist/out.md`, process.cwd()));
  });
});

describe('checkAnchor', () => {
  const GUIDE_MD = '/abs/guide.md';
  const PAGE_HTML = '/abs/page.html';
  const PAGE_HTM = '/abs/legacy.htm';
  const index = fragmentIndex([
    [GUIDE_MD, new Set(['my-heading'])],
    [PAGE_HTML, new Set(['Intro', 'legacy'])],
    [PAGE_HTM, new Set(['Section'])],
  ]);

  it('skips targets that are not indexed', () => {
    expect(checkAnchor('anything', '/abs/not-indexed.md', index)).toBe('skip');
  });

  it('matches markdown slugs case-insensitively', () => {
    expect(checkAnchor('My-Heading', GUIDE_MD, index)).toBe('valid');
    expect(checkAnchor('missing', GUIDE_MD, index)).toBe('broken');
  });

  it('skips HTML fragment anchors by default (runtime-defined ids are not statically authoritative)', () => {
    expect(checkAnchor('planning', PAGE_HTML, index)).toBe('skip');
    expect(checkAnchor('planning', PAGE_HTML, index, false)).toBe('skip');
  });

  it('matches HTML ids case-sensitively when checkHtmlAnchors is true', () => {
    expect(checkAnchor('Intro', PAGE_HTML, index, true)).toBe('valid');
    expect(checkAnchor('intro', PAGE_HTML, index, true)).toBe('broken');
  });

  it('still reports a genuinely missing HTML id as broken when checkHtmlAnchors is true', () => {
    // Guards against over-correcting the false-positive fix into a blanket skip.
    expect(checkAnchor('missing', PAGE_HTML, index, true)).toBe('broken');
  });

  it('treats SPA route fragments as skip even with checkHtmlAnchors=true', () => {
    // "#/route" is never a literal element id.
    expect(checkAnchor('/pipeline', PAGE_HTML, index, true)).toBe('skip');
  });

  it('treats hash-param-string fragments as skip even with checkHtmlAnchors=true', () => {
    // "#id=abc123&mode=client" is a hash-encoded param string, never an id.
    expect(checkAnchor('id=abc123&mode=client', PAGE_HTML, index, true)).toBe('skip');
  });

  it('treats the empty fragment and "top" (case-insensitive) as valid on HTML targets', () => {
    // HTML spec: `#` and `#top` always navigate to the top of the document,
    // valid even though neither id is in the index.
    expect(checkAnchor('', PAGE_HTML, index)).toBe('valid');
    expect(checkAnchor('top', PAGE_HTML, index)).toBe('valid');
    expect(checkAnchor('TOP', PAGE_HTML, index)).toBe('valid');
    expect(checkAnchor('Top', PAGE_HTML, index)).toBe('valid');
  });

  it('does not special-case empty/"top" for markdown targets', () => {
    // Markdown behavior is untouched: neither is a real heading slug here.
    expect(checkAnchor('', GUIDE_MD, index)).toBe('broken');
    expect(checkAnchor('top', GUIDE_MD, index)).toBe('broken');
  });

  it('applies the HTML matching rules to the .htm extension too', () => {
    // .htm is HTML: case-sensitive ids + empty/top navigation, same as .html.
    // Fragment resolution is opt-in (checkHtmlAnchors=true); empty/top are
    // always valid regardless of the flag.
    expect(checkAnchor('Section', PAGE_HTM, index, true)).toBe('valid');
    expect(checkAnchor('section', PAGE_HTM, index, true)).toBe('broken');
    expect(checkAnchor('Section', PAGE_HTM, index)).toBe('skip');
    expect(checkAnchor('', PAGE_HTM, index)).toBe('valid');
    expect(checkAnchor('top', PAGE_HTM, index)).toBe('valid');
  });
});

describe('gitIgnoreSafetyIssue', () => {
  afterEach(() => { refusedRows.clear(); });

  it.each([
    ['no-answer', true, 'LINK_TARGET_UNREADABLE', 'git gave no answer about'],
    // Nothing is shipped here, and with no link to follow there is nothing git was needed for.
    ['no-answer', false, undefined, ''],
    ['submodule', true, 'LINK_TARGET_UNREADABLE', 'a submodule whose own repository is not there'],
    ['submodule', false, undefined, ''],
    ['unreadable', false, 'LINK_TARGET_UNREADABLE', 'the system would not show'],
    ['repository', true, undefined, ''],
    ['git', true, undefined, ''],
    ['outside', true, undefined, ''],
  ] as const)('says why a target may not ship: %s, by a link: %s', (why, byLink, code, said) => {
    refuseOnly(TARGET_FOO, why, byLink, PROJECT_ROOT);
    const issue = gitIgnoreSafetyIssue(makeLink(LINK_FOO), SOURCE, TARGET_FOO, makeOptions());
    expect(issue?.code).toBe(code);
    expect(issue?.message ?? '').toContain(said);
    expect(issue?.message ?? '').not.toContain('ship');
  });

  it('leaves a file outside the project that git gave no answer about to the check of what is outside it', () => {
    refuseOnly(TARGET_FOO, 'no-answer', true);
    expect(gitIgnoreSafetyIssue(makeLink(LINK_FOO), SOURCE, TARGET_FOO, makeOptions())).toBeNull();
  });

  it('returns null when skipGitIgnoreCheck is true', () => {
    expect(
      gitIgnoreSafetyIssue(
        makeLink(LINK_FOO),
        SOURCE,
        TARGET_FOO,
        makeOptions({ skipGitIgnoreCheck: true }),
      ),
    ).toBeNull();
  });

  it('returns null when projectRoot is undefined', () => {
    // EMPTY tables on purpose: with no project root the check must
    // return before it reads the column, which is exactly what lets the fill
    // leave it empty in this configuration. A throw here would mean the gate and
    // the fill had drifted apart.
    expect(
      gitIgnoreSafetyIssue(makeLink(LINK_FOO), SOURCE, TARGET_FOO, {
        skipGitIgnoreCheck: false,
        realpaths: new Map(),
        shipping: new Map(),
      }),
    ).toBeNull();
  });

  it('returns null when target is outside the project root', () => {
    // The table holds rows for BOTH the out-of-root target and the root — the
    // containment answer is read, not recomputed, so both must be filled.
    expect(
      gitIgnoreSafetyIssue(makeLink('/other.md'), SOURCE, TARGET_OUTSIDE, makeOptions()),
    ).toBeNull();
  });

  it('returns null when source is itself gitignored (ignored→anything is fine)', () => {
    refuseOnly(SOURCE, 'ignored');
    expect(
      gitIgnoreSafetyIssue(makeLink(LINK_FOO), SOURCE, TARGET_FOO, makeOptions()),
    ).toBeNull();
  });

  it('returns null when target is not gitignored', () => {
    expect(
      gitIgnoreSafetyIssue(makeLink(LINK_FOO), SOURCE, TARGET_FOO, makeOptions()),
    ).toBeNull();
  });

  it('returns link_to_gitignored when non-ignored source links to gitignored target', () => {
    refuseOnly(TARGET_SECRET, 'ignored');
    const issue = gitIgnoreSafetyIssue(
      makeLink('secret.md'),
      SOURCE,
      TARGET_SECRET,
      makeOptions(),
    );
    expect(issue?.code).toBe('LINK_TO_GITIGNORED');
    expect(issue?.message).toContain('Non-ignored file links to gitignored file');
    expect(issue?.message).toContain(TARGET_SECRET);
  });

  // A files:-declared target that already exists on disk and is gitignored is
  // the expected post-build state of a materialized build artifact, not a
  // leak — same exemption as the agent-skills walker's gitignore branch.
  it('returns LINK_DEFERRED_ARTIFACT instead of LINK_TO_GITIGNORED when target is covered by deferredArtifacts', () => {
    refuseOnly(TARGET_SECRET, 'ignored');
    const issue = gitIgnoreSafetyIssue(
      makeLink('secret.md'),
      SOURCE,
      TARGET_SECRET,
      makeOptions({ deferredArtifacts: makeDeferredArtifactsCovering('secret.md') }),
    );
    expect(issue?.code).toBe('LINK_DEFERRED_ARTIFACT');
    expect(issue?.message).toContain(TARGET_SECRET);
  });

  // The gitignore exemption is DEST-only: a files: SOURCE that is materialized and
  // gitignored must NOT be exempted — only a dest gets the "expected
  // post-build state" downgrade. A source is a real file the author pointed
  // at; the leak signal must survive.
  it('still returns LINK_TO_GITIGNORED when the target is covered only as a files: source, not a dest', () => {
    refuseOnly(TARGET_SECRET, 'ignored');
    const issue = gitIgnoreSafetyIssue(
      makeLink('secret.md'),
      SOURCE,
      TARGET_SECRET,
      makeOptions({ deferredArtifacts: makeDeferredArtifactsCoveringAsSource('secret.md') }),
    );
    expect(issue?.code).toBe('LINK_TO_GITIGNORED');
  });

  // Negative control: the exemption is scoped to covered paths only. A
  // deferredArtifacts model that covers a DIFFERENT path must not suppress the
  // leak signal for this target.
  it('still returns LINK_TO_GITIGNORED when deferredArtifacts is present but does not cover the target', () => {
    refuseOnly(TARGET_SECRET, 'ignored');
    const issue = gitIgnoreSafetyIssue(
      makeLink('secret.md'),
      SOURCE,
      TARGET_SECRET,
      makeOptions({ deferredArtifacts: makeDeferredArtifactsCovering('other-file.md') }),
    );
    expect(issue?.code).toBe('LINK_TO_GITIGNORED');
  });
});
