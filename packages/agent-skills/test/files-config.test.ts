import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { FS_FAULT_CODE, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, createSymlink, mkdirSyncReal, symlinkCapability, type SymlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, installFaultFs, refuseAsyncFs } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  applyFilesConfig,
  buildArtifactHint,
  collectPreBuildGlobFindings,
  explicitFilesConfigDests,
  preBuildGlobFindingsToIssues,
  globEntryDest,
  mergeFilesConfig,
  verifyFilesIntegrity,
  verifyDestSet,
  type SkillFileEntry,
} from '../src/files-config.js';
import { SKILL_PACKAGING_INPUT_INVALID_CODE } from '../src/packaging-errors.js';

const CLI_SOURCE = 'dist/bin/cli.mjs';
const CLI_DEST = 'scripts/cli.mjs';
const GLOB_PACKS_SOURCE = 'dist/packs/**/*';
const GLOB_PACKS_DEST = 'packs';
const BUILD_ARTIFACT_FRAGMENT = 'build artifact';
/** A repo-internal agent-instruction file — the payload a bad dest can launder. */
const AGENT_INSTRUCTION_FILE = 'CLAUDE.md';
/** A `dest` that names a DIRECTORY, which a single-file entry cannot satisfy. */
const DIR_SHAPED_DEST = 'guides/';

/** Tmp dirs created by applyFilesConfig tests, cleaned up after each. */
const APPLY_TMP_DIRS: string[] = [];
/** Shared filenames/dests used across applyFilesConfig cases. */
const DATA_FILE = 'data.json';
const DATA_DEST = `data/${DATA_FILE}`;
const DATA_SOURCE = `dist/gen/${DATA_FILE}`;
/** Canonical bytes written to the build-artifact source (shared across cases). */
const DATA_BYTES = '{"ok":true}';

/** Create an isolated {projectRoot, skillOutputDir} sandbox with a build artifact source. */
function makeApplySandbox(): { projectRoot: string; skillOutputDir: string } {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-apply-files-'));
  APPLY_TMP_DIRS.push(root);
  const projectRoot = safePath.join(root, 'project');
  const skillOutputDir = safePath.join(root, 'out');
  mkdirSyncReal(safePath.join(projectRoot, 'dist', 'gen'), { recursive: true });
  mkdirSyncReal(skillOutputDir, { recursive: true });
  writeFileSync(safePath.join(projectRoot, 'dist', 'gen', DATA_FILE), DATA_BYTES);
  return { projectRoot, skillOutputDir };
}


// A glob match the machine could not examine (out of descriptors) says nothing about the match:
// the run stops, classified — it is never counted as "not copyable" and silently skipped.
describe('applyFilesConfig - a glob match the machine could not examine', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(['EMFILE', 'EBUSY'])('throws a %s on the match\'s lstat as a capacity fault, never a skip', async (code) => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const match = safePath.join(projectRoot, 'dist', 'gen', DATA_FILE);
    const restore = refuseAsyncFs('lstat', match, code);
    try {
      await expect(applyFilesConfig({ filesConfig: [{ source: 'dist/gen/*', dest: 'data' }], projectRoot, skillOutputDir }))
        .rejects.toMatchObject({ code: FS_FAULT_CODE, errno: code });
    } finally {
      restore();
    }
  });
});

const LOCKED_ENTRY = { source: 'dist/gen/**/*', dest: 'data' };

/**
 * The findings `entries` give under `'report'` while listing `dist/gen/locked` and `dist/gen/shut`
 * answers `errno`. `beside` are files that can be read, under `dist/gen`.
 */
async function reported(entries: Array<typeof LOCKED_ENTRY>, errno: 'EACCES' | 'EMFILE' | 'EBUSY', beside: readonly string[] = []) {
  const { projectRoot } = makeApplySandbox();
  const gen = safePath.join(projectRoot, 'dist', 'gen');
  for (const file of beside) writeFileSync(safePath.join(gen, file), 'x');
  const refused = ['locked', 'shut'].map((name) => safePath.join(gen, name));
  for (const directory of refused) mkdirSyncReal(directory, { recursive: true });
  const session = installFaultFs({ within: projectRoot, faults: refused.map((directory) => ({ family: 'list', path: (p) => p === toForwardSlash(directory), errno })) });
  try {
    return preBuildGlobFindingsToIssues(await collectPreBuildGlobFindings(entries, projectRoot, 'report'), projectRoot);
  } finally {
    session.restore();
  }
}

// The files in a directory the system will not list cannot be named, so leaving them out in silence
// would ship a skill short of files nobody was told about.
describe('a directory a files: pattern searches and cannot list', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each<[string, (projectRoot: string, skillOutputDir: string) => Promise<unknown>]>([
    ['the build', (projectRoot, skillOutputDir) => applyFilesConfig({ filesConfig: [LOCKED_ENTRY], projectRoot, skillOutputDir })],
    ['the check before a build', (projectRoot) => collectPreBuildGlobFindings([LOCKED_ENTRY], projectRoot, 'refuse')],
  ])('stops %s, naming the entry and the directory', async (_lane, run) => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const locked = safePath.join(projectRoot, 'dist', 'gen', 'locked');
    mkdirSyncReal(locked, { recursive: true });
    writeFileSync(safePath.join(locked, 'b.json'), '{}');
    const session = installFaultFs({ within: projectRoot, faults: [{ family: 'list', path: (p) => p === toForwardSlash(locked), errno: 'EACCES' }] });
    try {
      await expect(run(projectRoot, skillOutputDir)).rejects.toMatchObject({
        code: FS_FAULT_CODE,
        side: 'source',
        origin: 'content',
        errno: 'EACCES',
        path: toForwardSlash(locked),
        message: `Could not find every file that files: source 'dist/gen/**/*' names under dist/gen, `
          + `so the skill would ship without some of them (EACCES): ${toForwardSlash(locked)}`,
      });
    } finally {
      session.restore();
    }
  });

  const REFUSALS = ['locked', 'shut'].map((name) => ({ code: 'SCAN_PATH_UNREADABLE', location: `dist/gen/${name}` }));

  it('does not hide what the same entry leaves out among the files that can be read', async () => {
    const issues = await reported([LOCKED_ENTRY], 'EACCES', ['README.md']);

    expect(issues.map(({ code, location }) => ({ code, location }))).toEqual([
      { code: 'FILES_GLOB_DROPPED_NEVER_PACKAGED', location: 'dist/gen/README.md' },
      ...REFUSALS,
    ]);
  });

  // What such an entry ships is not known, so "matched nothing" and "all of them refused" are not said.
  it.each([
    ['no file', '*/*.csv', []],
    ['only a file that never ships', '{README.md,*/*}', [{ code: 'FILES_GLOB_DROPPED_NEVER_PACKAGED', location: 'dist/gen/README.md' }]],
  ])('gives no verdict on an entry that could reach %s', async (_case, pattern, others) => {
    const issues = await reported([{ source: `dist/gen/${pattern}`, dest: 'data' }], 'EACCES', ['README.md']);

    expect(issues.map(({ code, location }) => ({ code, location }))).toEqual([...others, ...REFUSALS]);
  });

  it('is one finding for a run that reports, and the entries that do not need it are still judged', async () => {
    const issues = await reported([LOCKED_ENTRY, { source: 'dist/**/*', dest: 'all' }, { source: 'dist/gen/*.none', dest: 'none' }], 'EACCES');

    expect(issues.map(({ code, location }) => ({ code, location }))).toEqual([
      { code: 'FILES_GLOB_MATCHED_NOTHING', location: 'dist/gen' },
      { code: 'SCAN_PATH_UNREADABLE', location: 'dist/gen/locked' },
      { code: 'SCAN_PATH_UNREADABLE', location: 'dist/gen/shut' },
    ]);
    expect(issues[1]?.message).toContain("dist/gen/locked: read refused with EACCES; files: source 'dist/gen/**/*' needs it");
  });

  // A directory with read permission and no search: its names are listed, and nothing more is told of them.
  it('is refused too when it lists its names and lets none of them be looked at', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const match = toForwardSlash(safePath.join(projectRoot, 'dist', 'gen', DATA_FILE));
    const refusing = async <T>(run: () => Promise<T>): Promise<T> => {
      const session = installFaultFs({ within: projectRoot, faults: [{ op: 'lstat', path: (path) => path === match, errno: 'EACCES' }] });
      try {
        return await run();
      } finally {
        session.restore();
      }
    };
    await expect(refusing(() => applyFilesConfig({ filesConfig: [LOCKED_ENTRY], projectRoot, skillOutputDir })))
      .rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'source', errno: 'EACCES', path: match });
    const { unreadable, skipped } = await refusing(() => collectPreBuildGlobFindings([LOCKED_ENTRY], projectRoot, 'report'));
    expect({ unreadable, skipped }).toEqual({ unreadable: [{ source: LOCKED_ENTRY.source, absPath: match, errno: 'EACCES' }], skipped: [] });
  });

  // `ignore` does nothing for a build, so the way out it is given for other paths is not one here.
  it('is told how to fix it: no severity makes a build go on', async () => {
    const [issue] = await reported([LOCKED_ENTRY], 'EACCES');
    expect(issue?.fix).toMatch(/narrow the pattern/);
    expect(issue?.fix).toMatch(/hides this in `vat audit` only/);
  });

  it.each(['EMFILE', 'EBUSY'] as const)('still stops a run that reports when the machine answers %s', async (errno) => {
    await expect(reported([LOCKED_ENTRY], errno)).rejects.toMatchObject({ code: FS_FAULT_CODE, errno });
  });
});

/**
 * Shared shape for the "glob entry whose matched source is also link-bundled" cases.
 *
 * Source tree: `<projectRoot>/gen/packs/alpha/{GUIDE.md,data.json}`, shipped by the
 * glob entry `gen/packs/**\/*` → dest `packs`. `GUIDE.md` stands in for a matched
 * file that SKILL.md also links by its SOURCE path, so link traversal bundled it
 * and its absolute source path arrives in `bundledFiles`.
 *
 * No `git init` here on purpose: `applyFilesConfig` never crawls a directory and
 * never consults gitignore — it resolves the declared source/dest paths and expands
 * the glob directly. There is no gitignore-dependent branch for a repo-less fixture
 * to silently disable.
 */
const PACK_GLOB_SOURCE = 'gen/packs/**/*';
const PACK_GLOB_DEST = 'packs';
const PACK_GUIDE_BYTES = '# Guide\n\nPack usage guide body.\n';
const PACK_DATA_BYTES = '{"pack":"alpha"}\n';

interface PackGlobSandbox {
  projectRoot: string;
  skillOutputDir: string;
  /** Absolute path of the link-bundled matched source (goes into `bundledFiles`). */
  bundledGuideSource: string;
  /** Skill-output-relative dest the glob entry declares for the bundled guide. */
  guideDest: string;
  /** Skill-output-relative dest the glob entry declares for the un-bundled sibling. */
  dataDest: string;
}

function makePackGlobSandbox(): PackGlobSandbox {
  const { projectRoot, skillOutputDir } = makeApplySandbox();
  const packDir = safePath.join(projectRoot, 'gen', 'packs', 'alpha');
  mkdirSyncReal(packDir, { recursive: true });
  writeFileSync(safePath.join(packDir, 'GUIDE.md'), PACK_GUIDE_BYTES);
  writeFileSync(safePath.join(packDir, 'data.json'), PACK_DATA_BYTES);
  return {
    projectRoot,
    skillOutputDir,
    bundledGuideSource: safePath.resolve(safePath.join(packDir, 'GUIDE.md')),
    guideDest: toForwardSlash(safePath.join(PACK_GLOB_DEST, 'alpha', 'GUIDE.md')),
    dataDest: toForwardSlash(safePath.join(PACK_GLOB_DEST, 'alpha', 'data.json')),
  };
}

describe('mergeFilesConfig', () => {
  it('should return empty array when no defaults and no per-skill', () => {
    expect(mergeFilesConfig(undefined, undefined)).toEqual([]);
  });

  it('should return defaults when no per-skill files', () => {
    const defaults: SkillFileEntry[] = [
      { source: CLI_SOURCE, dest: CLI_DEST },
    ];
    expect(mergeFilesConfig(defaults, undefined)).toEqual(defaults);
  });

  it('should return per-skill when no defaults', () => {
    const perSkill: SkillFileEntry[] = [
      { source: 'dist/bin/tool.mjs', dest: 'scripts/tool.mjs' },
    ];
    expect(mergeFilesConfig(undefined, perSkill)).toEqual(perSkill);
  });

  it('should combine defaults and per-skill when no overlap', () => {
    const defaults: SkillFileEntry[] = [
      { source: 'dist/bin/shared.mjs', dest: 'scripts/shared.mjs' },
    ];
    const perSkill: SkillFileEntry[] = [
      { source: 'dist/bin/tool.mjs', dest: 'scripts/tool.mjs' },
    ];
    const result = mergeFilesConfig(defaults, perSkill);
    expect(result).toHaveLength(2);
    expect(result).toContainEqual(defaults[0]);
    expect(result).toContainEqual(perSkill[0]);
  });

  it('should let per-skill override defaults when dest matches', () => {
    const defaults: SkillFileEntry[] = [
      { source: 'dist/bin/v1.mjs', dest: CLI_DEST },
    ];
    const perSkill: SkillFileEntry[] = [
      { source: 'dist/bin/v2.mjs', dest: CLI_DEST },
    ];
    const result = mergeFilesConfig(defaults, perSkill);
    expect(result).toHaveLength(1);
    expect(result[0]?.source).toBe('dist/bin/v2.mjs');
  });

  it('should detect duplicate dest within same level and throw', () => {
    const perSkill: SkillFileEntry[] = [
      { source: 'dist/a.mjs', dest: CLI_DEST },
      { source: 'dist/b.mjs', dest: CLI_DEST },
    ];
    expect(() => mergeFilesConfig(undefined, perSkill)).toThrow(/duplicate.*dest/i);
  });

  it('should handle empty per-skill array (inherits defaults)', () => {
    const defaults: SkillFileEntry[] = [
      { source: 'dist/bin/shared.mjs', dest: 'scripts/shared.mjs' },
    ];
    const result = mergeFilesConfig(defaults, []);
    expect(result).toEqual(defaults);
  });
});

describe('explicitFilesConfigDests', () => {
  it('returns the dests of non-glob entries only', () => {
    // A glob is a net, not a declaration — it never named the file it caught, so
    // its expansion must not earn the exemption an explicit entry earns.
    const files: SkillFileEntry[] = [
      { source: CLI_SOURCE, dest: CLI_DEST },
      { source: GLOB_PACKS_SOURCE, dest: GLOB_PACKS_DEST },
    ];
    expect(explicitFilesConfigDests(files)).toEqual([CLI_DEST]);
  });

  it('normalizes the spelling so it compares equal to a packaged rel path', () => {
    expect(explicitFilesConfigDests([{ source: 'a/b.md', dest: './notes/CLAUDE.md' }]))
      .toEqual(['notes/CLAUDE.md']);
  });

  it('returns an empty list for no entries', () => {
    expect(explicitFilesConfigDests([])).toEqual([]);
  });
});

/**
 * Sandbox with `<projectRoot>/gen/extras/{keep.json,README.md,CLAUDE.md}`.
 *
 * The SOURCE directory (`gen/extras`) is deliberately not the DEST (`extras`).
 * Where those two spellings coincide, a fixture cannot distinguish a finding
 * anchored at the source file from one anchored at the would-be dest — and that
 * is exactly the distinction the cases below assert.
 */
function makeExtrasSandbox(): string {
  const { projectRoot } = makeApplySandbox();
  const extras = safePath.join(projectRoot, EXTRAS_SRC_DIR);
  mkdirSyncReal(extras, { recursive: true });
  writeFileSync(safePath.join(extras, 'keep.json'), '{}');
  writeFileSync(safePath.join(extras, 'README.md'), '# readme\n');
  writeFileSync(safePath.join(extras, 'CLAUDE.md'), '# guidance\n');
  return projectRoot;
}

const EXTRAS_SRC_DIR = 'gen/extras';
const EXTRAS_DEST = 'extras';
const EXTRAS_GLOB_SOURCE = `${EXTRAS_SRC_DIR}/**/*`;
const EXTRAS_MD_GLOB_SOURCE = `${EXTRAS_SRC_DIR}/*.md`;
/** A glob whose MAGIC remainder climbs above its own static base — unexpandable. */
const PARENT_TRAVERSAL_GLOB_SOURCE = `${EXTRAS_SRC_DIR}/**/../../*`;
const EXTRAS_README_SOURCE = `${EXTRAS_SRC_DIR}/README.md`;
const EXTRAS_CLAUDE_SOURCE = `${EXTRAS_SRC_DIR}/CLAUDE.md`;
const EXTRAS_README_DEST = 'extras/README.md';
const EXTRAS_CLAUDE_DEST = 'extras/CLAUDE.md';
const extrasGlob: SkillFileEntry = { source: EXTRAS_GLOB_SOURCE, dest: EXTRAS_DEST };
/** A glob over an artifact directory the project has not built yet. */
const UNBUILT_GLOB: SkillFileEntry = { source: 'dist/not-built/**/*', dest: 'packs' };
const UNBUILT_BASE = 'dist/not-built';

/**
 * Sandbox with `<projectRoot>/gen/assets/{ok.mjs, sub/inner.mjs, linkdir -> sub}`.
 *
 * `linkdir` is a symlink pointing at the sibling DIRECTORY `sub`. That is the one
 * shape `glob`'s `nodir: true` cannot filter: glob does not follow the link, so it
 * never stats a directory and hands the link back as an ordinary match. `ok.mjs` is
 * the regular sibling that must still ship — without it the case could not tell
 * "skipped the link" from "refused the whole entry".
 */
function makeNonRegularSandbox(skip: () => never): {
  cap: SymlinkCapability;
  projectRoot: string;
  skillOutputDir: string;
} {
  // Handed back, not just used here: a caller adding its own link must thread
  // this one probe's token rather than naming a `cap` local to this function.
  const cap = symlinkCapability() ?? skip();
  const sandbox = makeApplySandbox();
  const assets = safePath.join(sandbox.projectRoot, NON_REGULAR_SRC_DIR);
  mkdirSyncReal(safePath.join(assets, 'sub'), { recursive: true });
  writeFileSync(safePath.join(assets, 'sub', 'inner.mjs'), 'export const inner = 1;\n');
  writeFileSync(safePath.join(assets, 'ok.mjs'), OK_BYTES);
  createSymlink(cap, 'sub', safePath.join(assets, 'linkdir'), 'dir');
  return { cap, ...sandbox };
}

const NON_REGULAR_SRC_DIR = 'gen/assets';
const NON_REGULAR_DEST = 'scripts';
/** Non-recursive on purpose: `**\/*` would also match through the link's target. */
const NON_REGULAR_GLOB_SOURCE = `${NON_REGULAR_SRC_DIR}/*`;
const NON_REGULAR_LINK_SOURCE = `${NON_REGULAR_SRC_DIR}/linkdir`;
const NON_REGULAR_LINK_DEST = 'scripts/linkdir';
const NON_REGULAR_OK_DEST = 'scripts/ok.mjs';
/** Bytes of the regular sibling, asserted through a symlink-to-file copy. */
const OK_BYTES = 'export const ok = 1;\n';
const nonRegularGlob: SkillFileEntry = {
  source: NON_REGULAR_GLOB_SOURCE,
  dest: NON_REGULAR_DEST,
};

/** Project-relative spelling of an absolute path a finding carries. */
function relTo(projectRoot: string, abs: string): string {
  return toForwardSlash(safePath.relative(projectRoot, abs));
}

const byString = (a: string, b: string): number => a.localeCompare(b);

describe('collectPreBuildGlobFindings', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reports each never-packaged file a glob matched, spelled as its would-be dest', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped } = await collectPreBuildGlobFindings([extrasGlob], projectRoot, 'refuse');
    expect(dropped.map(d => d.dest).sort(byString))
      .toEqual([EXTRAS_CLAUDE_DEST, EXTRAS_README_DEST]);
    expect(dropped.every(d => d.source === EXTRAS_GLOB_SOURCE)).toBe(true);
  });

  // The dest names a path that, by definition, does NOT exist — the file was
  // refused. Without the source path the finding cannot be traced back to
  // anything the author can open.
  it('carries the source file behind each drop, not only its would-be dest', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped } = await collectPreBuildGlobFindings([extrasGlob], projectRoot, 'refuse');
    expect(dropped.map(d => relTo(projectRoot, d.absFile)).sort(byString))
      .toEqual([EXTRAS_CLAUDE_SOURCE, EXTRAS_README_SOURCE]);
  });

  it('does not report a drop an explicit entry re-ships (the documented escape hatch)', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped } = await collectPreBuildGlobFindings(
      [extrasGlob, { source: EXTRAS_README_SOURCE, dest: EXTRAS_README_DEST }],
      projectRoot,
      'refuse',
    );
    // Order-independent: the filter is on the FINAL declared dest set, not on the
    // order the two entries were written.
    expect(dropped.map(d => d.dest)).toEqual([EXTRAS_CLAUDE_DEST]);
  });

  it('ignores non-glob entries entirely', async () => {
    const projectRoot = makeExtrasSandbox();
    const findings = await collectPreBuildGlobFindings(
      [{ source: EXTRAS_CLAUDE_SOURCE, dest: 'notes/CLAUDE.md' }],
      projectRoot,
      'refuse',
    );
    expect(findings).toEqual({ dropped: [], refused: [], allRefused: [], unmatched: [], skipped: [], unreadable: [] });
  });

  // --- THREE reported populations (of FOUR verdicts) ------------------------
  //
  // `copyGlobEntry` fails a glob entry in THREE distinct ways and ships happily in
  // a fourth, and the pre-build gate has to tell them apart. Each case below
  // asserts the FULL triple, not just its own bucket: an assertion that only
  // looked at one field could not tell these populations apart at all, which is
  // the failure mode that let two of the three go unreported.
  //
  //   partial     → some matches ship, some refused  → drops, no failure
  //   all-refused → matched, nothing can ship        → build error (exclusion)
  //   unmatched   → matched nothing at all           → build error (has your build run?)
  //   malformed   → '..' in the magic remainder      → build error (unexpandable),
  //                 and NO pre-build finding at all — the known gap pinned below.

  it('partial: reports drops only — the entry still ships something', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped, allRefused, unmatched } = await collectPreBuildGlobFindings(
      [extrasGlob],
      projectRoot,
      'refuse',
    );
    expect(dropped.map(d => d.dest).sort(byString))
      .toEqual([EXTRAS_CLAUDE_DEST, EXTRAS_README_DEST]);
    expect(allRefused).toEqual([]);
    expect(unmatched).toEqual([]);
  });

  // The residual left by the first fix: this entry MATCHED, so it is not
  // "unmatched" — and every match was refused, so it ships nothing and
  // `copyGlobEntry` throws its own distinct error. The gate used to emit only the
  // per-file drops here, i.e. the harmless half, and stay silent about the fact
  // that this entry kills the build.
  it('all-refused: reports the entry as shipping nothing, not as unmatched', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped, allRefused, unmatched } = await collectPreBuildGlobFindings(
      [{ source: EXTRAS_MD_GLOB_SOURCE, dest: EXTRAS_DEST }],
      projectRoot,
      'refuse',
    );
    expect(unmatched).toEqual([]);
    expect(allRefused.map(e => e.source)).toEqual([EXTRAS_MD_GLOB_SOURCE]);
    expect(allRefused.map(e => relTo(projectRoot, e.absBase))).toEqual([EXTRAS_SRC_DIR]);
    expect(allRefused[0]?.absRefused.map(f => relTo(projectRoot, f)).sort(byString))
      .toEqual([EXTRAS_CLAUDE_SOURCE, EXTRAS_README_SOURCE]);
    // One entry-level finding SUPERSEDES the per-file drops, exactly as the build
    // raises one error listing every refused file rather than N receipts. Leaving
    // both would report the same cause at two granularities.
    expect(dropped).toEqual([]);
  });

  // A pre-build gate runs before the artifact exists, so zero matches is the
  // EXPECTED state — and it is also the exact input `copyGlobEntry` dies on. Both
  // are true at once, so the gate reports it at `info` rather than staying silent
  // about the one condition that is certain to fail the build.
  it('unmatched: reports a glob whose base does not exist yet, as neither a drop nor all-refused', async () => {
    const projectRoot = makeExtrasSandbox();
    const { dropped, allRefused, unmatched } = await collectPreBuildGlobFindings(
      [UNBUILT_GLOB],
      projectRoot,
      'refuse',
    );
    expect(dropped).toEqual([]);
    expect(allRefused).toEqual([]);
    expect(unmatched.map(u => u.source)).toEqual([UNBUILT_GLOB.source]);
    expect(unmatched.map(u => relTo(projectRoot, u.absBase))).toEqual([UNBUILT_BASE]);
  });

  /**
   * The fourth verdict, and the one no bucket carries: a `..` segment in the magic
   * remainder makes the pattern unexpandable, so the build dies on it and the
   * pre-build gate says nothing.
   *
   * What this case GUARDS is the half that is settled — the gate stays non-throwing
   * (it runs before an artifact exists and must not abort a whole run over one
   * entry), and it never mislabels the entry as unbuilt or as unshippable, which
   * would send the author to fix a cause that is not theirs. It deliberately does
   * NOT assert the findings object is empty: that would cement the silence, and the
   * day a wrong-shaped-pattern code exists this case should keep passing.
   */
  it('malformed: neither throws nor mislabels a glob whose remainder climbs out of its base', async () => {
    const projectRoot = makeExtrasSandbox();
    const malformed: SkillFileEntry = { source: PARENT_TRAVERSAL_GLOB_SOURCE, dest: EXTRAS_DEST };

    const { dropped, allRefused, unmatched } = await collectPreBuildGlobFindings(
      [malformed],
      projectRoot,
      'refuse',
    );

    expect(unmatched.map(u => u.source)).not.toContain(PARENT_TRAVERSAL_GLOB_SOURCE);
    expect(allRefused.map(e => e.source)).not.toContain(PARENT_TRAVERSAL_GLOB_SOURCE);
    expect(dropped.map(d => d.source)).not.toContain(PARENT_TRAVERSAL_GLOB_SOURCE);
  });

  // The escape hatch does NOT rescue this entry, and the gate must not pretend it
  // does: `copyGlobEntry` throws on an entry whose own kept-set is empty, whatever
  // some other entry ships. Filtering this finding by the declared dest set — the
  // way drops are filtered — would predict a green build that fails.
  it('all-refused: still fires when an explicit entry re-ships one of the refused files', async () => {
    const projectRoot = makeExtrasSandbox();
    const { allRefused } = await collectPreBuildGlobFindings(
      [
        { source: EXTRAS_MD_GLOB_SOURCE, dest: EXTRAS_DEST },
        { source: EXTRAS_README_SOURCE, dest: EXTRAS_README_DEST },
      ],
      projectRoot,
      'refuse',
    );
    expect(allRefused.map(e => e.source)).toEqual([EXTRAS_MD_GLOB_SOURCE]);
  });

  // A FIFTH population, orthogonal to the four verdicts above: those partition by
  // what the never-package POLICY decided, this one by what the matched object
  // physically IS. `glob`'s `nodir: true` filters on what glob itself stat'd, and
  // it does not follow links — so a symlink-to-directory is not a dir to it and
  // arrives in the match list as if it were a file.
  it(
    'non-regular: reports a symlink-to-directory a glob matched, without refusing the entry',
    async ({ skip }) => {
      const { projectRoot } = makeNonRegularSandbox(skip);
      const { dropped, allRefused, unmatched, skipped } = await collectPreBuildGlobFindings(
        [nonRegularGlob],
        projectRoot,
        'refuse',
      );
      expect(skipped.map(s => relTo(projectRoot, s.absFile))).toEqual([NON_REGULAR_LINK_SOURCE]);
      expect(skipped.map(s => s.dest)).toEqual([NON_REGULAR_LINK_DEST]);
      expect(skipped.every(s => s.source === NON_REGULAR_GLOB_SOURCE)).toBe(true);
      // The entry still ships its regular sibling, so it is none of the three
      // failure verdicts — reporting it as `allRefused` would predict a build
      // failure that does not happen.
      expect(allRefused).toEqual([]);
      expect(unmatched).toEqual([]);
      expect(dropped).toEqual([]);
    },
  );
});

describe('preBuildGlobFindingsToIssues', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('anchors a drop at the source file and names the glob that caught it', async () => {
    const projectRoot = makeExtrasSandbox();
    const issues = preBuildGlobFindingsToIssues(
      await collectPreBuildGlobFindings([extrasGlob], projectRoot, 'refuse'),
      projectRoot,
    );
    const readme = issues.find(i => i.location === EXTRAS_README_SOURCE);
    expect(readme?.code).toBe('FILES_GLOB_DROPPED_NEVER_PACKAGED');
    expect(readme?.severity).toBe('warning');
    // Subject first (the file to open), then the entry that caught it.
    expect(readme?.message).toContain(EXTRAS_README_SOURCE);
    expect(readme?.message).toContain(EXTRAS_GLOB_SOURCE);
  });

  // One issue, ONE coordinate system: the drop is about a SOURCE file, so its
  // location must not be a would-be output path that exists nowhere.
  it('never anchors a drop at the dest it did not ship to', async () => {
    const projectRoot = makeExtrasSandbox();
    const issues = preBuildGlobFindingsToIssues(
      await collectPreBuildGlobFindings([extrasGlob], projectRoot, 'refuse'),
      projectRoot,
    );
    expect(issues.map(i => i.location)).not.toContain(EXTRAS_README_DEST);
    expect(issues.map(i => i.location)).not.toContain(EXTRAS_CLAUDE_DEST);
  });

  it('reports an unmatched glob as info naming the build failure it predicts', async () => {
    const projectRoot = makeExtrasSandbox();
    const issues = preBuildGlobFindingsToIssues(
      await collectPreBuildGlobFindings([UNBUILT_GLOB], projectRoot, 'refuse'),
      projectRoot,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('FILES_GLOB_MATCHED_NOTHING');
    expect(issues[0]?.severity).toBe('info');
    expect(issues[0]?.location).toBe(UNBUILT_BASE);
    expect(issues[0]?.message).toContain(UNBUILT_GLOB.source);
    expect(issues[0]?.message).toMatch(/build/i);
  });

  // A separate CODE from the zero-match, because the two have different causes
  // and different remedies: "run your build first" is useless advice for a glob
  // that netted only files VAT never packages, and vice versa.
  it('reports an all-refused glob under its own code, naming every refused file', async () => {
    const projectRoot = makeExtrasSandbox();
    const issues = preBuildGlobFindingsToIssues(
      await collectPreBuildGlobFindings(
        [{ source: EXTRAS_MD_GLOB_SOURCE, dest: EXTRAS_DEST }],
        projectRoot,
        'refuse',
      ),
      projectRoot,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED');
    expect(issues[0]?.severity).toBe('warning');
    expect(issues[0]?.location).toBe(EXTRAS_SRC_DIR);
    expect(issues[0]?.message).toContain(EXTRAS_MD_GLOB_SOURCE);
    // Every refused file, in source coordinates — the same single coordinate
    // system the drop findings use.
    expect(issues[0]?.message).toContain(EXTRAS_CLAUDE_SOURCE);
    expect(issues[0]?.message).toContain(EXTRAS_README_SOURCE);
  });

  // The remedy must be executable. Two ways it could misdirect: sending the
  // reader to re-run a build that already ran (that is the OTHER code's advice),
  // or offering a wider glob — which clears the error while still shipping none
  // of these files, because the never-package filter matches on basename at any
  // width. Advice that looks like it worked and silently did not.
  it('gives an all-refused glob an executable remedy, not the zero-match one', async () => {
    const projectRoot = makeExtrasSandbox();
    const issues = preBuildGlobFindingsToIssues(
      await collectPreBuildGlobFindings(
        [{ source: EXTRAS_MD_GLOB_SOURCE, dest: EXTRAS_DEST }],
        projectRoot,
        'refuse',
      ),
      projectRoot,
    );
    const fix = issues[0]?.fix ?? '';
    expect(fix).toMatch(/explicit/i);
    expect(fix).not.toMatch(/has your build run|run your build|produce the artifact first/i);
    // Widening may be MENTIONED, but only to rule it out — never as the remedy.
    // Checked per sentence rather than with one spanning pattern: a regex that
    // has to reach across a clause to find the negation is both fragile and the
    // shape the linter rejects for backtracking.
    const widenSentence = fix.split('.').find((s) => s.toLowerCase().includes('widen'));
    if (widenSentence !== undefined) {
      expect(widenSentence.toLowerCase()).toMatch(/\bnot\b|\bnever\b/);
    }
  });
});

describe('globEntryDest', () => {
  const PROJECT_ROOT = safePath.resolve('/project');
  const globEntry: SkillFileEntry = { source: GLOB_PACKS_SOURCE, dest: GLOB_PACKS_DEST };
  const abs = (rel: string) => safePath.resolve(PROJECT_ROOT, rel);

  it('rebases a matched source under the declared dest', () => {
    expect(globEntryDest(globEntry, PROJECT_ROOT, abs('dist/packs/alpha/data.json')))
      .toBe('packs/alpha/data.json');
  });

  it('returns undefined for a non-glob entry (its dest is applied by name)', () => {
    expect(globEntryDest({ source: CLI_SOURCE, dest: CLI_DEST }, PROJECT_ROOT, abs(CLI_SOURCE)))
      .toBeUndefined();
  });

  it('returns undefined for a path outside the glob static base', () => {
    expect(globEntryDest(globEntry, PROJECT_ROOT, abs('dist/other/data.json'))).toBeUndefined();
    // The `+ '/'` guard: a sibling directory sharing the base's name prefix.
    expect(globEntryDest(globEntry, PROJECT_ROOT, abs('dist/packsX/data.json'))).toBeUndefined();
  });

  it('rebases a source for a project at the filesystem root', () => {
    const root = safePath.resolve('/');
    expect(globEntryDest({ source: '*.json', dest: GLOB_PACKS_DEST }, root, safePath.join(root, 'data.json'))).toBe('packs/data.json');
  });

  it('returns undefined when the magic remainder does not match', () => {
    // Under the static base, but the glob only takes .json — answering with a dest
    // here would re-point the path map at a file the copy never writes.
    const jsonOnly: SkillFileEntry = { source: 'dist/packs/**/*.json', dest: GLOB_PACKS_DEST };
    expect(globEntryDest(jsonOnly, PROJECT_ROOT, abs('dist/packs/alpha/NOTES.txt'))).toBeUndefined();
    expect(globEntryDest(jsonOnly, PROJECT_ROOT, abs('dist/packs/alpha/data.json')))
      .toBe('packs/alpha/data.json');
  });

  it('returns undefined for a never-packaged basename the glob happened to catch', () => {
    // partitionNeverPackaged DROPS these from the copy, so they have no dest at
    // all — a glob is a net, not a declaration.
    for (const name of ['CLAUDE.md', 'AGENTS.md', 'README.md']) {
      expect(globEntryDest(globEntry, PROJECT_ROOT, abs(`dist/packs/alpha/${name}`)))
        .toBeUndefined();
    }
  });

  it('includes dot files, matching the copy expansion', () => {
    // copyGlobEntry expands with `dot: true`; a predicate that disagreed would
    // leave hidden files packaged twice.
    expect(globEntryDest(globEntry, PROJECT_ROOT, abs('dist/packs/.hidden.json')))
      .toBe('packs/.hidden.json');
  });
});

describe('applyFilesConfig', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('copies a declared source into the skill output dir at its dest', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: DATA_SOURCE, dest: DATA_DEST }];

    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expect(copied).toEqual([DATA_DEST]);
    const destPath = safePath.join(skillOutputDir, 'data', DATA_FILE);
    expect(existsSync(destPath)).toBe(true);
    expect(readFileSync(destPath, 'utf-8')).toBe(DATA_BYTES);
  });

  it('skips the COPY for entries whose source is already bundled, but still reports the dest', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: DATA_SOURCE, dest: DATA_DEST }];
    const bundledFiles = [safePath.resolve(safePath.join(projectRoot, DATA_SOURCE))];

    const { dests } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir, bundledFiles });

    // No second copy — link traversal already placed the file at entry.dest.
    expect(existsSync(safePath.join(skillOutputDir, 'data', DATA_FILE))).toBe(false);
    // The dest is still declared, so it is still reported: whether traversal or
    // this copy materialized it is an ordering accident, and the post-build orphan
    // check must not get a different answer about whether `files:` declared it.
    expect(dests).toEqual([DATA_DEST]);
  });

  it('still runs the integrity byte check on a bundled-skip entry (dest matches source → pass)', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: DATA_SOURCE, dest: DATA_DEST, integrity: true }];
    const bundledFiles = [safePath.resolve(safePath.join(projectRoot, DATA_SOURCE))];
    // Simulate what link traversal (copyAndRewriteFiles) already did: place the
    // bundled file at entry.dest, byte-identical to the source.
    const destPath = safePath.join(skillOutputDir, 'data', DATA_FILE);
    mkdirSyncReal(safePath.join(skillOutputDir, 'data'), { recursive: true });
    writeFileSync(destPath, DATA_BYTES);

    const { dests } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir, bundledFiles });

    // The copy is still skipped (bundled), but the requested integrity check ran.
    expect(dests).toEqual([DATA_DEST]);
    expect(existsSync(destPath)).toBe(true);
  });

  it('fails the integrity byte check on a bundled-skip entry when dest differs from source', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: DATA_SOURCE, dest: DATA_DEST, integrity: true }];
    const bundledFiles = [safePath.resolve(safePath.join(projectRoot, DATA_SOURCE))];
    // A link-bundled dest whose bytes DON'T match the source must not slip past a
    // requested integrity check just because the copy was skipped.
    mkdirSyncReal(safePath.join(skillOutputDir, 'data'), { recursive: true });
    writeFileSync(safePath.join(skillOutputDir, 'data', DATA_FILE), '{"ok":false}');

    await expect(
      applyFilesConfig({ filesConfig, projectRoot, skillOutputDir, bundledFiles }),
    ).rejects.toThrow(/content mismatch/);
    // An integrity post-condition failing is VAT's defect: uncoded.
    await expect(
      applyFilesConfig({ filesConfig, projectRoot, skillOutputDir, bundledFiles }),
    ).rejects.not.toMatchObject({ code: SKILL_PACKAGING_INPUT_INVALID_CODE });
  });

  it('throws when a declared source does not exist', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/gen/missing.json', dest: 'x.json' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /does not exist/,
    );
    // The adopter's to fix, so coded as such — a caller tells it from a defect by code, never message.
    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toMatchObject({
      code: SKILL_PACKAGING_INPUT_INVALID_CODE,
    });
  });

  // The source's link chain is read hop by hop (`lstat`) before the kernel follows it: a hop the OS
  // refused is the source's fault, named — never "does not exist", and the link is never followed.
  it('refuses a declared source whose link chain the OS would not read, without following the link', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const realDir = safePath.join(projectRoot, 'real');
    mkdirSyncReal(realDir, { recursive: true });
    writeFileSync(safePath.join(realDir, DATA_FILE), DATA_BYTES);
    const link = safePath.join(projectRoot, 'dist', 'gen', 'linked.json');
    createSymlink(cap, `../../real/${DATA_FILE}`, link, 'file');
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/gen/linked.json', dest: 'x.json' }];

    const session = installFaultFs({ within: projectRoot, faults: [{ op: 'lstat', path: (path) => path === realDir, errno: 'EACCES' }] });
    try {
      await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir }))
        .rejects.toMatchObject({ code: FS_FAULT_CODE, side: 'source', errno: 'EACCES' });
    } finally {
      session.restore();
    }
    expect(session.calls.filter(c => c.op === 'stat' && c.path === toForwardSlash(link))).toEqual([]);
    expect(existsSync(safePath.join(skillOutputDir, 'x.json'))).toBe(false);
  });

  it('copies what may ship and gives back the links that lead outside: a file named, a pattern, a pattern of only such links', async ({ skip }) => {
    const cap = symlinkCapability() ?? skip();
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    writeFileSync(safePath.join(projectRoot, '../away.json'), DATA_BYTES);
    const links = ['dist/gen/away.json', 'only/away.json'].map((path) => safePath.join(projectRoot, path));
    mkdirSyncReal(safePath.join(projectRoot, 'only'));
    for (const link of links) createSymlink(cap, safePath.join(projectRoot, '../away.json'), link, 'file');
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/gen/*.json', dest: 'some' }, { source: 'only/*.json', dest: 'none' }, { source: 'only/away.json', dest: 'named.json' }];

    const applied = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });
    expect(applied.dests).toEqual([`some/${DATA_FILE}`]);
    expect(applied.refused.map(({ absFile, refusal }) => [absFile, refusal.why])).toEqual([...links, ...links.slice(1)].map((link) => [toForwardSlash(link), 'outside']));
    expect(['some/away.json', 'none/away.json', 'named.json'].filter((path) => existsSync(safePath.join(skillOutputDir, path)))).toEqual([]);
    const predicted = await collectPreBuildGlobFindings(filesConfig, projectRoot, 'refuse');
    expect(predicted.refused).toEqual(applied.refused);
    expect([predicted.unmatched, predicted.allRefused]).toEqual([[], []]);
  });

  it('throws a helpful error when non-glob source is a directory', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    // 'dist/gen' is a directory created by makeApplySandbox
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/gen', dest: 'output' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /use a glob/,
    );
  });

  /**
   * A non-glob `dest` is a FILE path, and a trailing separator says "directory".
   * Left unchecked, `copyFile` happily wrote the source's bytes to a file NAMED
   * `guides`, and two lanes then disagreed with the bundle: the config accounted
   * for `guides/` while the packaged path is `guides`, and — the reason this is
   * more than cosmetic — an agent-instruction file laundered its way in under a
   * basename no detector recognizes. `CLAUDE.md` is deliberately the fixture: an
   * explicit entry sanctions shipping it, but only at the dest the author wrote.
   */
  it('throws on a directory-shaped dest instead of writing the source under that name', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    writeFileSync(safePath.join(projectRoot, AGENT_INSTRUCTION_FILE), '# agent instructions\n');
    const filesConfig: SkillFileEntry[] = [
      { source: AGENT_INSTRUCTION_FILE, dest: DIR_SHAPED_DEST },
    ];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /names a directory/,
    );
    // The laundered artifact: a FILE called `guides` holding CLAUDE.md's bytes.
    expect(existsSync(safePath.join(skillOutputDir, 'guides'))).toBe(false);
  });

  /**
   * The bundled-skip branch never reaches the copy, so a guard placed only there
   * would let the same malformed dest through whenever link traversal happened to
   * materialize the source first — an ordering accident deciding whether config is
   * validated.
   */
  it('throws on a directory-shaped dest even when link traversal already bundled the source', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const absSource = safePath.resolve(safePath.join(projectRoot, AGENT_INSTRUCTION_FILE));
    writeFileSync(absSource, '# agent instructions\n');
    const filesConfig: SkillFileEntry[] = [
      { source: AGENT_INSTRUCTION_FILE, dest: DIR_SHAPED_DEST },
    ];

    await expect(
      applyFilesConfig({ filesConfig, projectRoot, skillOutputDir, bundledFiles: [absSource] }),
    ).rejects.toThrow(/names a directory/);
  });

  /** A GLOB dest is a subtree root, so a trailing separator there is harmless. */
  it('accepts a trailing separator on a GLOB dest, where it names the subtree', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'packs', 'a'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'packs', 'a', 'x.json'), '{"a":1}');
    const filesConfig: SkillFileEntry[] = [
      { source: GLOB_PACKS_SOURCE, dest: `${GLOB_PACKS_DEST}/` },
    ];

    const { dests } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expect(dests).toEqual([toForwardSlash(safePath.join('packs', 'a', 'x.json'))]);
  });

  it('throws with build-artifact hint when missing source looks like a build product', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: CLI_SOURCE, dest: CLI_DEST }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      new RegExp(BUILD_ARTIFACT_FRAGMENT),
    );
  });

  it('throws WITHOUT build-artifact hint when missing source is a plain reference file', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: 'references/data.json', dest: 'data.json' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /does not exist/,
    );
    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.not.toThrow(
      new RegExp(BUILD_ARTIFACT_FRAGMENT),
    );
  });

  it('copies nested glob tree rebased under dest', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    // Create source tree: dist/packs/a/x.json, dist/packs/b/y.json
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'packs', 'a'), { recursive: true });
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'packs', 'b'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'packs', 'a', 'x.json'), '{"a":1}');
    writeFileSync(safePath.join(projectRoot, 'dist', 'packs', 'b', 'y.json'), '{"b":2}');

    const filesConfig: SkillFileEntry[] = [{ source: GLOB_PACKS_SOURCE, dest: GLOB_PACKS_DEST }];
    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    // Derive expected dests using safePath + toForwardSlash (never hardcode separators)
    const expectedA = toForwardSlash(safePath.join('packs', 'a', 'x.json'));
    const expectedB = toForwardSlash(safePath.join('packs', 'b', 'y.json'));
    const sortFn = (a: string, b: string) => a.localeCompare(b);
    expect([...copied].sort(sortFn)).toEqual([expectedA, expectedB].sort(sortFn));

    // Files must land with identical content
    expect(readFileSync(safePath.join(skillOutputDir, 'packs', 'a', 'x.json'), 'utf-8')).toBe('{"a":1}');
    expect(readFileSync(safePath.join(skillOutputDir, 'packs', 'b', 'y.json'), 'utf-8')).toBe('{"b":2}');
  });

  it('copies only *.mjs files via flat glob, excludes non-matching extension', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    // Create source: dist/bin/a.mjs, dist/bin/b.mjs, dist/bin/skip.txt
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'bin'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'bin', 'a.mjs'), 'a');
    writeFileSync(safePath.join(projectRoot, 'dist', 'bin', 'b.mjs'), 'b');
    writeFileSync(safePath.join(projectRoot, 'dist', 'bin', 'skip.txt'), 'skip');

    const filesConfig: SkillFileEntry[] = [{ source: 'dist/bin/*.mjs', dest: 'scripts' }];
    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    const expectedA = toForwardSlash(safePath.join('scripts', 'a.mjs'));
    const expectedB = toForwardSlash(safePath.join('scripts', 'b.mjs'));
    const sortFn = (a: string, b: string) => a.localeCompare(b);
    expect([...copied].sort(sortFn)).toEqual([expectedA, expectedB].sort(sortFn));

    expect(existsSync(safePath.join(skillOutputDir, 'scripts', 'a.mjs'))).toBe(true);
    expect(existsSync(safePath.join(skillOutputDir, 'scripts', 'b.mjs'))).toBe(true);
    expect(existsSync(safePath.join(skillOutputDir, 'scripts', 'skip.txt'))).toBe(false);
  });

  it('throws when glob matches no files', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/nonexistent/**/*', dest: 'out' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /matched no files/,
    );
  });

  it('integrity pass: glob entry with integrity:true resolves and all files present', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'assets'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'assets', 'a.json'), '{"x":1}');
    writeFileSync(safePath.join(projectRoot, 'dist', 'assets', 'b.json'), '{"y":2}');

    const filesConfig: SkillFileEntry[] = [{ source: 'dist/assets/**/*', dest: 'assets', integrity: true }];
    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).resolves.toBeDefined();

    expect(existsSync(safePath.join(skillOutputDir, 'assets', 'a.json'))).toBe(true);
    expect(existsSync(safePath.join(skillOutputDir, 'assets', 'b.json'))).toBe(true);
  });

  it('rebuild-into-clean-dir: after wiping dest dir, only expected files exist', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'pkg'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'pkg', 'main.js'), 'main');

    const filesConfig: SkillFileEntry[] = [{ source: 'dist/pkg/**/*', dest: 'pkg' }];

    // First build — creates pkg/main.js plus a stale file simulating leftover artifact
    await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });
    const staleFile = safePath.join(skillOutputDir, 'pkg', 'stale.js');
    writeFileSync(staleFile, 'stale');

    // Wipe the dest dir (mirrors skill-packager behavior at build start)
    rmSync(safePath.join(skillOutputDir, 'pkg'), { recursive: true, force: true });

    // Second build into clean dir
    await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    // Only expected file; stale is gone because we wiped before re-running
    const pkgDir = safePath.join(skillOutputDir, 'pkg');
    expect(existsSync(safePath.join(pkgDir, 'main.js'))).toBe(true);
    expect(existsSync(staleFile)).toBe(false);
  });

  // H1 — a dest that would escape the skill output dir must be rejected by
  // joinUnderRoot (defense-in-depth beyond the schema refine).
  it('throws when a non-glob dest escapes the skill output dir (joinUnderRoot guard)', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: DATA_SOURCE, dest: '../escape.json' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /escapes root|joinUnderRoot/,
    );
  });

  // H2 — a glob whose MAGIC REMAINDER (the part after the static base) contains
  // a '..' segment must be rejected; it would let `glob` climb above the base.
  it('throws when a glob magic remainder contains a ".." segment', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const filesConfig: SkillFileEntry[] = [{ source: 'dist/gen/*/../../../etc/*', dest: 'out' }];

    await expect(applyFilesConfig({ filesConfig, projectRoot, skillOutputDir })).rejects.toThrow(
      /\.\.|traversal|glob portion/,
    );
  });

  // H2 — the deliberate sibling-base feature (static base with leading '..') must
  // keep working: only the MAGIC REMAINDER is constrained, not the static base.
  it('still expands a sibling-base glob (../pkg/dist/**) whose remainder has no ".."', async () => {
    const { projectRoot } = makeApplySandbox();
    // projectRoot is <root>/project; create a sibling <root>/sibling/lib/x.js
    const siblingLib = safePath.join(projectRoot, '..', 'sibling', 'lib');
    mkdirSyncReal(siblingLib, { recursive: true });
    writeFileSync(safePath.join(siblingLib, 'x.js'), 'export const x = 1;');
    const skillOutputDir = safePath.join(projectRoot, '..', 'sibling-out');
    mkdirSyncReal(skillOutputDir, { recursive: true });
    APPLY_TMP_DIRS.push(skillOutputDir);

    const filesConfig: SkillFileEntry[] = [{ source: '../sibling/lib/**/*.js', dest: 'lib' }];
    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expect(copied).toEqual([toForwardSlash(safePath.join('lib', 'x.js'))]);
    expect(existsSync(safePath.join(skillOutputDir, 'lib', 'x.js'))).toBe(true);
  });

  // M10 — dot-files under a glob source must be included (copy + integrity stay
  // symmetric: both globs pass dot: true).
  it('includes dot-files when expanding a glob source', async () => {
    const { projectRoot, skillOutputDir } = makeApplySandbox();
    const hiddenFile = '.hidden.json';
    mkdirSyncReal(safePath.join(projectRoot, 'dist', 'packs'), { recursive: true });
    writeFileSync(safePath.join(projectRoot, 'dist', 'packs', 'visible.json'), '{"v":1}');
    writeFileSync(safePath.join(projectRoot, 'dist', 'packs', hiddenFile), '{"h":1}');

    const filesConfig: SkillFileEntry[] = [{ source: 'dist/packs/**/*', dest: 'packs', integrity: true }];
    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expect(copied).toContain(toForwardSlash(safePath.join('packs', hiddenFile)));
    expect(existsSync(safePath.join(skillOutputDir, 'packs', hiddenFile))).toBe(true);
    expect(existsSync(safePath.join(skillOutputDir, 'packs', 'visible.json'))).toBe(true);
  });

  // A glob entry whose matched source is ALSO linked from SKILL.md by its source
  // path gets that source in `bundledFiles`. Unlike a non-glob entry — whose
  // bundled copy the packager re-routes TO `entry.dest` via the path map — glob
  // entries are deliberately absent from that path map, so link traversal drops
  // the file at its own resource-named location. Skipping the copy therefore
  // leaves the DECLARED dest subtree short a declared file, silently.
  it('glob entry: a link-bundled matched source still lands at its declared dest and is reported', async () => {
    const s = makePackGlobSandbox();
    const filesConfig: SkillFileEntry[] = [{ source: PACK_GLOB_SOURCE, dest: PACK_GLOB_DEST }];

    const { dests: copied } = await applyFilesConfig({
      filesConfig,
      projectRoot: s.projectRoot,
      skillOutputDir: s.skillOutputDir,
      bundledFiles: [s.bundledGuideSource],
    });

    // Reported: the dest is declared either way (applyFilesConfig's documented contract).
    const sortFn = (a: string, b: string) => a.localeCompare(b);
    expect([...copied].sort(sortFn)).toEqual([s.dataDest, s.guideDest].sort(sortFn));

    // Materialized: the declared dest subtree is COMPLETE, not short the bundled file.
    const guidePath = safePath.join(s.skillOutputDir, PACK_GLOB_DEST, 'alpha', 'GUIDE.md');
    expect(existsSync(guidePath)).toBe(true);
    expect(readFileSync(guidePath, 'utf-8')).toBe(PACK_GUIDE_BYTES);
  });

  // The same defect defeats an opted-in integrity check: the skipped file is in
  // NEITHER the expected rel set NOR the on-disk dest subtree, so verifyDestSet's
  // two sets stay consistent and it passes while the subtree is short a file.
  // An integrity check that is silently defeated is worse than one that fires.
  it('glob entry with integrity:true is not silently satisfied by a link-bundled matched source', async () => {
    const s = makePackGlobSandbox();
    const filesConfig: SkillFileEntry[] = [
      { source: PACK_GLOB_SOURCE, dest: PACK_GLOB_DEST, integrity: true },
    ];

    await expect(
      applyFilesConfig({
        filesConfig,
        projectRoot: s.projectRoot,
        skillOutputDir: s.skillOutputDir,
        bundledFiles: [s.bundledGuideSource],
      }),
    ).resolves.toBeDefined();

    expect(
      existsSync(safePath.join(s.skillOutputDir, PACK_GLOB_DEST, 'alpha', 'GUIDE.md')),
    ).toBe(true);
  });

  // Negative polarity: reporting a link-bundled dest must NOT make the glob path
  // permissive. A file under the dest subtree that the glob never matched is still
  // an unexpected file, and a packaged file no entry accounts for is still absent
  // from the returned dests (so the post-build orphan check still catches it).
  it('glob entry: bundled-source handling stays strict about files it does not account for', async () => {
    const s = makePackGlobSandbox();
    const orphan = safePath.join(s.skillOutputDir, PACK_GLOB_DEST, 'alpha', 'orphan.json');
    mkdirSyncReal(safePath.join(s.skillOutputDir, PACK_GLOB_DEST, 'alpha'), { recursive: true });
    writeFileSync(orphan, '{"orphan":true}');

    const opts = {
      filesConfig: [{ source: PACK_GLOB_SOURCE, dest: PACK_GLOB_DEST }] as SkillFileEntry[],
      projectRoot: s.projectRoot,
      skillOutputDir: s.skillOutputDir,
      bundledFiles: [s.bundledGuideSource],
    };

    // Without integrity: the undeclared file is never reported as accounted for.
    const { dests: copied } = await applyFilesConfig(opts);
    expect(copied).not.toContain(toForwardSlash(safePath.join(PACK_GLOB_DEST, 'alpha', 'orphan.json')));

    // With integrity: the dest-subtree set check still fires on it.
    await expect(
      applyFilesConfig({
        ...opts,
        filesConfig: [{ source: PACK_GLOB_SOURCE, dest: PACK_GLOB_DEST, integrity: true }],
      }),
    ).rejects.toThrow(/unexpected file '[^']*orphan\.json'/);
  });

  // Regression, issue #183. `copyFile` on a symlink-to-directory raises a raw
  // `ENOTSUP` — which on macOS reads "operation not supported on socket" and so
  // actively misdescribes the object — and it escaped as the build's WHOLE
  // explanation, naming neither the `files:` entry nor the path. A hard build
  // failure on an OS errno with no attribution gives the author nothing to act on.
  it(
    'skips a symlink-to-directory instead of dying on a raw ENOTSUP, and still ships the rest',
    async ({ skip }) => {
      const { projectRoot, skillOutputDir } = makeNonRegularSandbox(skip);

      const { dests, skipped } = await applyFilesConfig({
        filesConfig: [nonRegularGlob],
        projectRoot,
        skillOutputDir,
      });

      // The regular sibling still ships — the entry degrades, it does not fail.
      expect(dests).toEqual([NON_REGULAR_OK_DEST]);
      expect(existsSync(safePath.join(skillOutputDir, 'scripts', 'ok.mjs'))).toBe(true);
      // Nothing was written at the link's dest: a directory-shaped object must not
      // arrive in a bundle as a file holding its target's bytes.
      expect(existsSync(safePath.join(skillOutputDir, 'scripts', 'linkdir'))).toBe(false);
      // And the skip is a reported FINDING, not a silent drop: it names the entry
      // that caught it and the path, which is what the raw errno never did.
      expect(skipped.map(s => s.dest)).toEqual([NON_REGULAR_LINK_DEST]);
      expect(skipped.map(s => s.source)).toEqual([NON_REGULAR_GLOB_SOURCE]);
    },
  );

  // The permission half of the same defect. `isCopyableFile` classifies the TYPE
  // of a match and deliberately does not assert readability, so an unreadable
  // REGULAR file reaches `copyFile` and fails there. What must not happen is the
  // raw `EACCES` becoming the build's whole explanation — that is the exact
  // failure #183 set out to eliminate, reached by permissions instead of by type.
  it(
    'names the files: entry and the path when a matched file cannot be read',
    async ({ skip }) => {
      // chmod 0o000 does not restrict access on Windows, and root bypasses
      // permission checks entirely — either makes the fixture assert nothing.
      if (CANNOT_DENY_READS) skip();
      const { projectRoot, skillOutputDir } = makeNonRegularSandbox(skip);
      const locked = safePath.join(projectRoot, NON_REGULAR_SRC_DIR, 'locked.mjs');
      writeFileSync(locked, 'export const secret = 2;\n');
      chmodSync(locked, 0o000);

      try {
        await expect(
          applyFilesConfig({ filesConfig: [nonRegularGlob], projectRoot, skillOutputDir }),
        ).rejects.toThrow(
          // Both, in one message: which entry caught it and which path failed. The
          // bare errno gave neither; the remedy is the refusal table's to append.
          /files: source 'gen\/assets\/\*'[\s\S]*locked\.mjs/,
        );
      } finally {
        // Restore before cleanup — `rm -rf` copes with a 000 FILE, but leaving it
        // would make a failure here cascade into the next test's teardown.
        chmodSync(locked, 0o644);
      }
    },
  );

  // The same class on the OTHER copy path. Attribution was added to the glob loop
  // first and this one was missed entirely — an explicit entry is the spelling
  // that unambiguously says "ship this file", so a bare errno here is if anything
  // worse: the author named the path and got back an errno that did not.
  it.skipIf(CANNOT_DENY_READS)(
    'names a NON-GLOB entry and its path when the declared file cannot be read',
    async () => {
      const { projectRoot, skillOutputDir } = makeApplySandbox();
      const locked = safePath.join(projectRoot, DATA_SOURCE);
      chmodSync(locked, 0o000);

      try {
        await expect(
          applyFilesConfig({
            filesConfig: [{ source: DATA_SOURCE, dest: DATA_DEST }],
            projectRoot,
            skillOutputDir,
          }),
          // Literal, not a RegExp built from the constant: escaping the path's
          // separators back into a pattern is noise, and the point of the case is
          // that the ENTRY's own `source:` string appears verbatim in the message.
          // A source-side fault: the unreadable file is the author's own.
        ).rejects.toMatchObject({
          code: FS_FAULT_CODE,
          side: 'source',
          message: expect.stringContaining(`files: source '${DATA_SOURCE}'`) as unknown,
        });
      } finally {
        chmodSync(locked, 0o644);
      }
    },
  );

  // An unwritable OUTPUT directory is the same class reached from the write side
  // rather than the read side — it fails in `mkdir`, which sat outside the guard
  // when the guard was first added.
  it.skipIf(CANNOT_DENY_READS)(
    'names the entry when the output directory cannot be written',
    async () => {
      const { projectRoot, skillOutputDir } = makeApplySandbox();
      chmodSync(skillOutputDir, 0o500); // r-x: traversable, not writable

      try {
        await expect(
          applyFilesConfig({
            filesConfig: [{ source: DATA_SOURCE, dest: DATA_DEST }],
            projectRoot,
            skillOutputDir,
          }),
          // A refused write says nothing about the layout the skill's `files:` decided:
          // `shapeFromSource` moves only layout classes, so this stays the output's.
        ).rejects.toMatchObject({
          code: FS_FAULT_CODE,
          side: 'destination',
          faultClass: 'refused',
          message: expect.stringMatching(/copy files: source '[^']*' resolved to [\s\S]* into the bundle/) as unknown,
        });
      } finally {
        chmodSync(skillOutputDir, 0o755);
      }
    },
  );

  // The EMITTED finding, not the internal record.
  //
  // Every other case here inspects `skipped: DroppedGlobMatch[]` — source, dest,
  // absFile — and none of them touches the `ValidationIssue` that actually reaches
  // a report. That gap was demonstrated by mutation: changing the emitted code to
  // `FILES_GLOB_DROPPED_NEVER_PACKAGED` left the entire 1,667-test suite green,
  // so the headline claim of this fix — "reported as
  // FILES_GLOB_SKIPPED_NON_REGULAR_FILE" — rested on nothing. The two codes are a
  // union in `globMatchesToIssues`, so a swap typechecks.
  it(
    'emits FILES_GLOB_SKIPPED_NON_REGULAR_FILE, anchored at the source path',
    async ({ skip }) => {
      const { projectRoot } = makeNonRegularSandbox(skip);
      const issues = preBuildGlobFindingsToIssues(
        await collectPreBuildGlobFindings([nonRegularGlob], projectRoot, 'refuse'),
        projectRoot,
      );

      const skipped = issues.filter(i => i.code === 'FILES_GLOB_SKIPPED_NON_REGULAR_FILE');
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.severity).toBe('warning');
      expect(skipped[0]?.location).toBe(NON_REGULAR_LINK_SOURCE);
      // Names the entry that caught it — the second question a reader asks.
      expect(skipped[0]?.message).toContain(NON_REGULAR_GLOB_SOURCE);
      // And is NOT laundered as the policy drop, whose remedy would not work here.
      expect(issues.map(i => i.code)).not.toContain('FILES_GLOB_DROPPED_NEVER_PACKAGED');
    },
  );

  // The one path where the throw is the LAST word about the entry — it aborts the
  // build, so the `skipped` findings never reach a report. A message listing only
  // the policy drops would assert "all of them are never packaged" while silently
  // omitting paths that failed for a completely different reason.
  it(
    'names BOTH causes when a glob nets only never-packaged files and non-files',
    async ({ skip }) => {
      const { projectRoot, skillOutputDir } = makeNonRegularSandbox(skip);
      const assets = safePath.join(projectRoot, NON_REGULAR_SRC_DIR);
      // Leave the entry with nothing shippable: the only regular file it can match
      // is a never-packaged basename, alongside the directory symlink.
      rmSync(safePath.join(assets, 'ok.mjs'));
      writeFileSync(safePath.join(assets, AGENT_INSTRUCTION_FILE), '# guidance\n');

      await expect(
        applyFilesConfig({ filesConfig: [nonRegularGlob], projectRoot, skillOutputDir }),
      ).rejects.toThrow(/never packaged[\s\S]*CLAUDE\.md[\s\S]*not regular files[\s\S]*linkdir/);
    },
  );

  // The third throw in `copyGlobEntry`, and the one with no coverage until now:
  // the glob matched, nothing it matched was a file, and nothing was refused by
  // policy. It must NOT reuse the never-package message — that would name the
  // wrong cause and its remedy ("declare an explicit source: entry") would not
  // work if followed, since an explicit entry cannot package a directory link
  // either.
  it(
    'raises its own error when a glob matches only non-files, not the never-package one',
    async ({ skip }) => {
      const { projectRoot, skillOutputDir } = makeNonRegularSandbox(skip);
      const assets = safePath.join(projectRoot, NON_REGULAR_SRC_DIR);
      // Leave `linkdir` as the ONLY match: no regular file, nothing policy-refused.
      rmSync(safePath.join(assets, 'ok.mjs'));
      rmSync(safePath.join(assets, 'sub'), { recursive: true, force: true });

      const attempt = applyFilesConfig({
        filesConfig: [nonRegularGlob],
        projectRoot,
        skillOutputDir,
      });

      await expect(attempt).rejects.toThrow(/none of them is a regular file[\s\S]*linkdir/);
      await expect(attempt).rejects.not.toThrow(/never packaged/);
    },
  );

  // The control the issue calls out explicitly: a symlink to a FILE is copied by
  // content, which is reasonable behaviour and must NOT be caught by the guard.
  // Without this case an over-broad `isSymbolicLink()` test would pass everything
  // above while silently dropping a legitimate, widely-used shape.
  it(
    'still copies a symlink to a regular file by content',
    async ({ skip }) => {
      const { cap, projectRoot, skillOutputDir } = makeNonRegularSandbox(skip);
      createSymlink(
        cap,
        'ok.mjs',
        safePath.join(projectRoot, NON_REGULAR_SRC_DIR, 'linkfile.mjs'),
        'file',
      );

      const { dests, skipped } = await applyFilesConfig({
        filesConfig: [nonRegularGlob],
        projectRoot,
        skillOutputDir,
      });

      expect(dests).toContain('scripts/linkfile.mjs');
      expect(readFileSync(safePath.join(skillOutputDir, 'scripts', 'linkfile.mjs'), 'utf-8'))
        .toBe(OK_BYTES);
      expect(skipped.map(s => s.dest)).toEqual([NON_REGULAR_LINK_DEST]);
    },
  );
});

// ---------------------------------------------------------------------------
// Never-package defaults: a GLOB honors the list, an EXPLICIT entry does not.
// ---------------------------------------------------------------------------

const EXTRAS_DIR = 'extras';
const EXTRAS_GLOB = `${EXTRAS_DIR}/**/*`;
/** Files a glob must never drag into a skill bundle (tier 1 + tier 2). */
const NEVER_PACKAGED = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'README.md', 'index.md'];
/** Files that must survive the same glob. */
const STILL_PACKAGED = ['data.json', 'notes.md'];
/** A never-packaged basename OUTSIDE the glob's reach — the escape-hatch subject. */
const DOCS_README = 'docs/README.md';

/**
 * `<projectRoot>/extras/` holding both never-packaged and ordinary files, plus
 * (optionally) an untouched `docs/README.md` in a directory the glob does NOT
 * cover — the escape-hatch case needs a file the glob cannot also have shipped,
 * or the assertion passes vacuously ([[fixtures-that-cannot-distinguish]]).
 */
function makeNeverPackageSandbox(
  contents: readonly string[] = [...NEVER_PACKAGED, ...STILL_PACKAGED],
): { projectRoot: string; skillOutputDir: string } {
  const { projectRoot, skillOutputDir } = makeApplySandbox();
  const extras = safePath.join(projectRoot, EXTRAS_DIR);
  mkdirSyncReal(extras, { recursive: true });
  for (const name of contents) {
    writeFileSync(safePath.join(extras, name), `content of ${name}\n`);
  }
  const docs = safePath.join(projectRoot, 'docs');
  mkdirSyncReal(docs, { recursive: true });
  writeFileSync(safePath.join(docs, 'README.md'), 'deliberate front page\n');
  return { projectRoot, skillOutputDir };
}

/** Sorted comparison of skill-output-relative paths (order is not part of the contract). */
function expectSamePaths(actual: readonly string[], expected: readonly string[]): void {
  const byName = (a: string, b: string): number => a.localeCompare(b);
  expect([...actual].sort(byName)).toEqual([...expected].sort(byName));
}

/** The `extras/<name>` dests a glob entry would produce for these basenames. */
function extrasDests(names: readonly string[]): string[] {
  return names.map((n) => `${EXTRAS_DIR}/${n}`);
}

describe('applyFilesConfig never-package defaults', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('drops agent-instruction and navigation files a glob matched, and keeps the rest', async () => {
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
    const filesConfig: SkillFileEntry[] = [{ source: EXTRAS_GLOB, dest: EXTRAS_DIR }];

    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expectSamePaths(copied, extrasDests(STILL_PACKAGED));
    for (const name of NEVER_PACKAGED) {
      expect(existsSync(safePath.join(skillOutputDir, EXTRAS_DIR, name))).toBe(false);
    }
    for (const name of STILL_PACKAGED) {
      expect(existsSync(safePath.join(skillOutputDir, EXTRAS_DIR, name))).toBe(true);
    }
  });

  it('still ships a never-packaged file named by an EXPLICIT entry (the escape hatch)', async () => {
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
    // The explicit entry names docs/README.md, which the glob does not cover — so
    // its presence in the output can only be the explicit entry's doing.
    const filesConfig: SkillFileEntry[] = [
      { source: EXTRAS_GLOB, dest: EXTRAS_DIR },
      { source: DOCS_README, dest: DOCS_README },
    ];

    const { dests: copied } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expect(copied).toContain(DOCS_README);
    expect(existsSync(safePath.join(skillOutputDir, 'docs', 'README.md'))).toBe(true);
    // ...while the glob's own README is still dropped.
    expect(existsSync(safePath.join(skillOutputDir, EXTRAS_DIR, 'README.md'))).toBe(false);
  });

  it('keeps integrity honest: the dest-set check sees exactly the surviving files', async () => {
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
    const filesConfig: SkillFileEntry[] = [
      { source: EXTRAS_GLOB, dest: EXTRAS_DIR, integrity: true },
    ];

    // A dropped file must land in neither `rels` nor the on-disk subtree, or
    // verifyDestSet reports it as missing/unexpected. Asserted as an EXACT list:
    // `arrayContaining` is a superset check that survives deleting the whole
    // never-package filter, so it could never have failed on a regression.
    const { dests } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });
    expectSamePaths(dests, extrasDests(STILL_PACKAGED));
  });

  // The basename lane must use the shared case-insensitive matcher, not a raw
  // Set: on APFS/NTFS a `Claude.md` satisfies Claude Code's project-local
  // instruction lookup exactly as `CLAUDE.md` does, so a case-sensitive check
  // leaves the whole harm reachable by renaming one letter.
  it('drops never-packaged basenames whatever their case', async () => {
    const oddSpellings = ['Claude.md', 'Readme.md', 'INDEX.MD'];
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox([
      ...oddSpellings,
      ...STILL_PACKAGED,
    ]);
    const filesConfig: SkillFileEntry[] = [{ source: EXTRAS_GLOB, dest: EXTRAS_DIR }];

    const { dests, dropped } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    expectSamePaths(dropped.map((d) => d.dest), extrasDests(oddSpellings));
    expectSamePaths(dests, extrasDests(STILL_PACKAGED));
  });

  it('reports each file the never-package list dropped, with the dest it would have had', async () => {
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
    const filesConfig: SkillFileEntry[] = [{ source: EXTRAS_GLOB, dest: EXTRAS_DIR }];

    const { dropped } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

    // Structured, not a stderr line: this is what makes the drop visible in the
    // machine-readable build report (and what feeds the broken-link clause).
    expectSamePaths(dropped.map((d) => d.dest), extrasDests(NEVER_PACKAGED));
    expect(new Set(dropped.map((d) => d.source))).toEqual(new Set([EXTRAS_GLOB]));
  });

  // The escape hatch the drop's own error message (and the guide) prescribes:
  // name the never-packaged file in an EXPLICIT entry so it ships anyway. With
  // `integrity: true` on the glob covering the same subtree, that config used to
  // pass or throw depending purely on the order the two entries appear in —
  // explicit-first threw `unexpected file 'README.md'`, glob-first passed. Same
  // config, opposite verdicts, and the error blamed integrity with no hint that
  // ordering or the never-package list was involved.
  //
  // Both orders are asserted because either one alone is satisfiable by a fix
  // that just re-sorts the entries instead of making the check order-independent.
  describe.each([
    { label: 'explicit entry first', explicitFirst: true },
    { label: 'glob entry first', explicitFirst: false },
  ])('integrity glob + explicit escape hatch ($label)', ({ explicitFirst }) => {
    const explicit: SkillFileEntry = {
      source: `${EXTRAS_DIR}/README.md`,
      dest: `${EXTRAS_DIR}/README.md`,
    };
    const globEntry: SkillFileEntry = {
      source: EXTRAS_GLOB,
      dest: EXTRAS_DIR,
      integrity: true,
    };

    it('ships the explicitly-named file into the integrity-checked dest subtree', async () => {
      const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
      const filesConfig = explicitFirst ? [explicit, globEntry] : [globEntry, explicit];

      const { dests } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

      expectSamePaths(dests, extrasDests([...STILL_PACKAGED, 'README.md']));
      expect(existsSync(safePath.join(skillOutputDir, EXTRAS_DIR, 'README.md'))).toBe(true);
      // The OTHER never-packaged files stay dropped — the escape hatch is per-file.
      expect(existsSync(safePath.join(skillOutputDir, EXTRAS_DIR, 'CLAUDE.md'))).toBe(false);
    });

    // FILES_GLOB_DROPPED_NEVER_PACKAGED says the file "was dropped and did not
    // ship". In the escape-hatch config that sentence is FALSE for README.md —
    // the glob dropped it, the explicit entry shipped it, and the finding would
    // tell an author their documented remediation had failed. A drop is only
    // reportable when nothing else put the file in the bundle.
    it('does not report a drop for a file another entry ships', async () => {
      const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
      const filesConfig = explicitFirst ? [explicit, globEntry] : [globEntry, explicit];

      const { dropped } = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });

      expect(dropped.map((d) => d.dest)).not.toContain(`${EXTRAS_DIR}/README.md`);
      // …but the genuinely-dropped siblings are still reported.
      expect(dropped.map((d) => d.dest)).toContain(`${EXTRAS_DIR}/CLAUDE.md`);
    });

    // The set check must still be a statement about the SHIPPED bundle: an
    // unexpected file no entry accounts for has to fail in both orders too,
    // otherwise "order-independent" was bought by making the check permissive.
    it('still rejects a file under the dest subtree that no entry declares', async () => {
      const { projectRoot, skillOutputDir } = makeNeverPackageSandbox();
      mkdirSyncReal(safePath.join(skillOutputDir, EXTRAS_DIR), { recursive: true });
      writeFileSync(safePath.join(skillOutputDir, EXTRAS_DIR, 'stray.json'), '{"stray":true}');
      const filesConfig = explicitFirst ? [explicit, globEntry] : [globEntry, explicit];

      await expect(
        applyFilesConfig({ filesConfig, projectRoot, skillOutputDir }),
      ).rejects.toThrow(/unexpected file 'stray\.json'/);
    });
  });

  it('reports the exclusion — not "has your build run?" — when only never-packaged files match', async () => {
    const { projectRoot, skillOutputDir } = makeNeverPackageSandbox(NEVER_PACKAGED);
    const filesConfig: SkillFileEntry[] = [{ source: EXTRAS_GLOB, dest: EXTRAS_DIR }];

    const attempt = applyFilesConfig({ filesConfig, projectRoot, skillOutputDir });
    await expect(attempt).rejects.toThrow(/never packaged/);
    await expect(attempt).rejects.not.toThrow(/has your build run/);
  });
});

// ---------------------------------------------------------------------------
// A thrown message from this module is MACHINE-READABLE OUTPUT.
//
// Every throw here reaches `vat skills build`'s stdout verbatim, as
// a `SKILL_PACKAGING_FAILED` finding's `message` — the document adopters paste into issues and CI
// logs. So each path a message states has to be project-relative: an absolute
// one publishes the developer's home directory and whatever the directories
// above the project are called, which this project treats as worse than
// leaking a credential.
//
// Parameterized over EVERY route that throws, deliberately. The pre-existing
// guard for this contract (`build-run-ledger.test.ts`) drove a single NON-GLOB
// fixture, which is the one route whose message never interpolated a path —
// so it certified "no absolute path in the published message" for a feature where the
// glob routes published one ([[fixtures-that-cannot-distinguish]]).
// ---------------------------------------------------------------------------

/**
 * An absolute path in any position a message can put one: POSIX `/x` or Windows
 * `C:\x` / `C:/x`, at a word boundary so a relative `dist/gen` never matches.
 *
 * Shape, not containment: on macOS the temp root resolves through a `/private`
 * symlink, so `not.toContain(projectRoot)` alone can pass over an absolute path
 * that merely spells its prefix the other way.
 */
const ABSOLUTE_PATH_SHAPE = /(?:^|[\s(<'"])(?:\/|[A-Za-z]:[\\/])/;

interface ThrowRoute {
  label: string;
  /** Sandbox + the config that drives THIS route to its throw. */
  setup: () => { projectRoot: string; skillOutputDir: string; filesConfig: SkillFileEntry[] };
  /** Proves the case reached the intended throw and not a different one. */
  reached: RegExp;
}

const THROW_ROUTES: ThrowRoute[] = [
  {
    label: 'non-glob source missing',
    setup: () => ({
      ...makeApplySandbox(),
      filesConfig: [{ source: 'dist/gen/missing.json', dest: 'x.json' }],
    }),
    reached: /does not exist/,
  },
  {
    label: 'non-glob source is a directory',
    setup: () => ({
      ...makeApplySandbox(),
      // `dist/gen` is a directory makeApplySandbox creates.
      filesConfig: [{ source: 'dist/gen', dest: 'output' }],
    }),
    reached: /use a glob/,
  },
  {
    label: 'glob matched nothing',
    setup: () => ({
      ...makeApplySandbox(),
      filesConfig: [{ source: 'dist/nonexistent/**/*', dest: 'out' }],
    }),
    reached: /matched no files/,
  },
  {
    label: 'glob matched only never-packaged files',
    setup: () => ({
      ...makeNeverPackageSandbox(NEVER_PACKAGED),
      filesConfig: [{ source: EXTRAS_GLOB, dest: EXTRAS_DIR }],
    }),
    reached: /never packaged/,
  },
];

describe.each(THROW_ROUTES)('applyFilesConfig failure message ($label)', (route) => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('states no absolute path — the message is published on stdout', async () => {
    const { projectRoot, skillOutputDir, filesConfig } = route.setup();

    const error = await applyFilesConfig({ filesConfig, projectRoot, skillOutputDir }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );

    expect(error?.message).toMatch(route.reached);
    expect(error?.message).not.toContain(projectRoot);
    expect(error?.message).not.toMatch(ABSOLUTE_PATH_SHAPE);
  });
});

const INTEGRITY_TMP_PREFIX = 'vat-integrity-';

/** Create an isolated temp dir and return src + dst paths under it (dst defaults to dst.txt). */
function makeIntegrityPair(dstName = 'dst.txt'): { srcFile: string; dstFile: string } {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), INTEGRITY_TMP_PREFIX));
  APPLY_TMP_DIRS.push(root);
  return { srcFile: safePath.join(root, 'src.txt'), dstFile: safePath.join(root, dstName) };
}

describe('verifyFilesIntegrity', () => {
  const SUBJECT = "files: source 'src.txt'";

  const integrityError = (absSource: string, absDest: string): unknown => {
    try {
      verifyFilesIntegrity(SUBJECT, [{ absSource, absDest }]);
    } catch (error) {
      return error;
    }
    throw new Error('verifyFilesIntegrity did not throw');
  };

  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('passes when all dest files match their sources byte-for-byte', () => {
    const { srcFile, dstFile } = makeIntegrityPair();
    writeFileSync(srcFile, 'hello');
    writeFileSync(dstFile, 'hello');

    expect(() => verifyFilesIntegrity(SUBJECT, [{ absSource: srcFile, absDest: dstFile }])).not.toThrow();
  });

  it('throws when dest content differs from source', () => {
    const { srcFile, dstFile } = makeIntegrityPair();
    writeFileSync(srcFile, 'original');
    writeFileSync(dstFile, 'tampered');

    expect(() => verifyFilesIntegrity(SUBJECT, [{ absSource: srcFile, absDest: dstFile }])).toThrow(
      toForwardSlash(dstFile),
    );
  });

  it('throws when dest file is missing', () => {
    const { srcFile, dstFile } = makeIntegrityPair('missing.txt');
    writeFileSync(srcFile, 'data');

    expect(() => verifyFilesIntegrity(SUBJECT, [{ absSource: srcFile, absDest: dstFile }])).toThrow(
      toForwardSlash(dstFile),
    );
  });

  // The check reads BOTH trees, so each read is classified by the tree it touched: an
  // unreadable dest is the build's output, never the skill's source.
  it.skipIf(CANNOT_DENY_READS)('codes a dest it cannot read as the output\'s fault, naming the verification', () => {
    const { srcFile, dstFile } = makeIntegrityPair();
    writeFileSync(srcFile, 'same');
    writeFileSync(dstFile, 'same');
    chmodSync(dstFile, 0o000);

    try {
      expect(integrityError(srcFile, dstFile)).toMatchObject({
        code: FS_FAULT_CODE,
        side: 'destination',
        faultClass: 'refused',
        action: expect.stringMatching(/^verify .* in the bundle$/) as unknown,
      });
    } finally {
      chmodSync(dstFile, 0o644);
    }
  });

  it.skipIf(CANNOT_DENY_READS)('codes a source it cannot read as the skill\'s refusal', () => {
    const { srcFile, dstFile } = makeIntegrityPair();
    writeFileSync(srcFile, 'same');
    writeFileSync(dstFile, 'same');
    chmodSync(srcFile, 0o000);

    try {
      expect(integrityError(srcFile, dstFile)).toMatchObject({ code: FS_FAULT_CODE, side: 'source', faultClass: 'refused' });
    } finally {
      chmodSync(srcFile, 0o644);
    }
  });
});

const GLOB_SOURCE = 'dist/assets/**/*';

/** Create an isolated dest subtree (tracked for cleanup) and return its absolute path. */
function makeDestDir(): string {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), INTEGRITY_TMP_PREFIX));
  APPLY_TMP_DIRS.push(root);
  const destDir = safePath.join(root, 'assets');
  mkdirSyncReal(destDir, { recursive: true });
  return destDir;
}

describe('verifyDestSet', () => {
  afterEach(() => {
    for (const dir of APPLY_TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('passes when the dest subtree exactly equals the expected rel set', async () => {
    const destDir = makeDestDir();
    writeFileSync(safePath.join(destDir, 'a.json'), '{"x":1}');
    writeFileSync(safePath.join(destDir, 'b.json'), '{"y":2}');

    await expect(
      verifyDestSet(destDir, ['a.json', 'b.json'], GLOB_SOURCE),
    ).resolves.toBeUndefined();
  });

  it('throws naming an unexpected file when the subtree has an extra path', async () => {
    const destDir = makeDestDir();
    writeFileSync(safePath.join(destDir, 'a.json'), '{"x":1}');
    writeFileSync(safePath.join(destDir, 'rogue.json'), '{"z":3}');

    await expect(
      verifyDestSet(destDir, ['a.json'], GLOB_SOURCE),
    ).rejects.toThrow(/unexpected file 'rogue\.json'/);
  });

  it('throws naming a missing file when an expected path is absent', async () => {
    const destDir = makeDestDir();
    writeFileSync(safePath.join(destDir, 'a.json'), '{"x":1}');

    await expect(
      verifyDestSet(destDir, ['a.json', 'b.json'], GLOB_SOURCE),
    ).rejects.toThrow(/missing expected file 'b\.json'/);
  });
});

// ============================================================================
// buildArtifactHint
// ============================================================================

describe('buildArtifactHint', () => {
  // Positives: should return a non-empty hint clause

  it('returns hint for dist/ segment (bin/cli.mjs)', () => {
    expect(buildArtifactHint(CLI_SOURCE)).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for build/ segment', () => {
    expect(buildArtifactHint('build/out.js')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for out/ segment', () => {
    expect(buildArtifactHint('a/out/b.mjs')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for nested dist/ segment in a longer path', () => {
    expect(buildArtifactHint('packages/x/dist/y.cjs')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for .mjs extension alone (no dist segment)', () => {
    expect(buildArtifactHint('scripts/bundle.mjs')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for .cjs extension alone', () => {
    expect(buildArtifactHint('lib/helper.cjs')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for .js extension alone', () => {
    expect(buildArtifactHint('generated/output.js')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  it('returns hint for .bundle.* extension', () => {
    expect(buildArtifactHint('assets/app.bundle.min')).toContain(BUILD_ARTIFACT_FRAGMENT);
  });

  // Negatives: should return empty string

  it('returns empty string for references/data.json (no artifact segment or extension)', () => {
    expect(buildArtifactHint('references/data.json')).toBe('');
  });

  it('returns empty string for README.md', () => {
    expect(buildArtifactHint('README.md')).toBe('');
  });

  it('returns empty string for assets/logo.png', () => {
    expect(buildArtifactHint('assets/logo.png')).toBe('');
  });

  it('returns empty string for redistribute/data.json (dist is NOT a segment match)', () => {
    // "redistribute" contains "dist" as a substring but must NOT match
    expect(buildArtifactHint('redistribute/data.json')).toBe('');
  });

  it('returns hint for a backslash path (toForwardSlash normalization at the call site)', () => {
    // Windows-style backslash path must be normalized before segment matching.
    expect(buildArtifactHint(String.raw`dist\bin\cli.mjs`)).toContain(BUILD_ARTIFACT_FRAGMENT);
  });
});
