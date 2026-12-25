import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { countBySeverity, resultStatus, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { recordSuppressedFault, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import type * as Utils from '@vibe-agent-toolkit/utils/io';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';

import { AUDIT_REPORT_SCHEMA } from '../../../src/commands/audit-schema.js';
import { buildAuditDocument } from '../../../src/commands/audit.js';
import type * as Audit from '../../../src/commands/audit.js';
import type { PluginRow } from '../../../src/commands/corpus/report.js';
import {
  auditOnePlugin,
  buildAuditOutcome,
  buildReviewOutcome,
  type SkillReviewSection,
  unlistedDirectorySections,
} from '../../../src/commands/corpus/runner.js';
import type { PluginEntry } from '../../../src/commands/corpus/seed.js';
import type * as Review from '../../../src/commands/skill/review.js';
import { CommandRefusalError } from '../../../src/utils/command-refusal.js';
import type { Logger } from '../../../src/utils/logger.js';
import { reportData } from '../../report-envelope.js';

/** The in-process audit, replaced only where a test makes it throw; every other call runs the real one. */
const { buildAuditReport } = vi.hoisted(() => ({ buildAuditReport: vi.fn() }));
vi.mock('../../../src/commands/audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Audit>();
  buildAuditReport.mockImplementation(actual.buildAuditReport);
  return { ...actual, buildAuditReport };
});

/** The in-process review, replaced only where a test makes it throw or speak; every other call runs the real one. */
const { reviewSkill } = vi.hoisted(() => ({ reviewSkill: vi.fn() }));
vi.mock('../../../src/commands/skill/review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Review>();
  reviewSkill.mockImplementation(actual.reviewSkill);
  return { ...actual, reviewSkill };
});

/** The local-source probe, replaced only where a test makes it throw; every other call runs the real one. */
const { pathPresent } = vi.hoisted(() => ({ pathPresent: vi.fn() }));
vi.mock('@vibe-agent-toolkit/utils/io', async (importOriginal) => {
  const actual = await importOriginal<typeof Utils>();
  pathPresent.mockImplementation(actual.pathPresent);
  return { ...actual, pathPresent };
});

/** The clone step, replaced whole: no unit test reaches the network. */
const { withClonedRepo } = vi.hoisted(() => ({ withClonedRepo: vi.fn() }));
vi.mock('../../../src/commands/audit/git-url-clone.js', () => ({ withClonedRepo }));

const META = {
  bucket: 'official',
  confidence: 'first-party',
  maturity: 'production',
} as const;

const RUN_DIR_PREFIX = 'vat-corpus-rundir-';

/** The code the run-integrity refusal carries, shared with every other gate. */
const RUN_INTEGRITY_CODE = 'RESOURCE_CHECK_BROKEN';

/** Where the builder cases say their document goes; the builder only carries it. */
const AUDIT_DOC = 'x-audit.yaml';

function makeRunDir(): string {
  return mkdtempSync(safePath.join(normalizedTmpdir(), RUN_DIR_PREFIX));
}

function makePluginDir(skillBody: string): string {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-runner-'));
  const skillDir = safePath.join(root, 'plugins', 'foo');
  mkdirSyncReal(skillDir, { recursive: true });
  writeFileSync(
    safePath.join(skillDir, 'SKILL.md'),
    `---\nname: foo\ndescription: ${skillBody}\n---\n\n# foo\n\nBody.\n`,
    'utf-8'
  );
  return root;
}

/**
 * Create a plugin directory with SKILL.md at the root — the shape `vat skill
 * review` expects (a single skill directory, not a multi-skill plugin tree).
 * Used by --with-review tests where the runner runs `vat skill review`'s own review
 * against the plugin source directly.
 */
function makeReviewablePluginDir(name: string, skillBody: string): string {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-review-'));
  writeFileSync(
    safePath.join(root, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${skillBody}\n---\n\n# ${name}\n\nBody.\n`,
    'utf-8'
  );
  return root;
}

describe('auditOnePlugin — local source', () => {
  it('returns a PluginRow with status ok when the plugin audits cleanly', async () => {
    const pluginDir = makePluginDir(
      'A simple test skill that demonstrates a working SKILL.md frontmatter for the runner unit test.'
    );
    const runDir = makeRunDir();

    const entry: PluginEntry = { source: pluginDir, name: 'foo', ...META };

    const row = await auditOnePlugin(entry, { runDir, withReview: false, debug: false, leftovers: [] });

    expect(row.source).toBe(pluginDir);
    expect(row.name).toBe('foo');
    expect(row.validation_applied).toBe(false);
    expect(row.audit.status).toBe('ok');
    expect(row.audit.output_path).toBe('foo-audit.yaml');
    expect(row.review.status).toBe('skipped');
    // The per-plugin document is the `vat audit` report, parsed by the verb's own schema.
    const document = AUDIT_REPORT_SCHEMA.parse(yaml.parse(readFileSync(safePath.join(runDir, 'foo-audit.yaml'), 'utf-8')));
    expect(document.status).toBe('ok');
    expect(document.examined).toBe(1);
  });

  it('records unloadable when the local source path does not exist', async () => {
    const runDir = makeRunDir();
    const entry: PluginEntry = { source: '/absolutely/does/not/exist', name: 'ghost', ...META };

    const row = await auditOnePlugin(entry, { runDir, withReview: false, debug: false, leftovers: [] });

    expect(row.audit.status).toBe('unloadable');
    expect(row.audit.error).toMatch(/not found|does not exist/i);
    expect(row.audit.output_path).toBeUndefined();
  });
});

describe('auditOnePlugin — a local source the probe cannot answer for', () => {
  const entry = (): PluginEntry => ({ source: '/probe/target', name: 'probed', ...META });
  const runDir = (): string => mkdtempSync(safePath.join(normalizedTmpdir(), RUN_DIR_PREFIX));

  it('records the probe\'s coded refusal as the entry\'s unloadable row', async () => {
    pathPresent.mockImplementationOnce(() => {
      throw new CommandRefusalError('INPUT_UNREADABLE', 'Path cannot be read (EACCES): /probe/target');
    });

    const row = await auditOnePlugin(entry(), { runDir: runDir(), withReview: false, debug: false, leftovers: [] });

    expect(row.audit).toMatchObject({ status: 'unloadable', error: 'Path cannot be read (EACCES): /probe/target' });
  });

  it('lets an uncoded throw through — a defect in the probe is not a row message', async () => {
    const defect = new TypeError('probe defect');
    pathPresent.mockImplementationOnce(() => {
      throw defect;
    });

    await expect(auditOnePlugin(entry(), { runDir: runDir(), withReview: false, debug: false, leftovers: [] })).rejects.toBe(defect);
  });
});

describe('auditOnePlugin — a URL source whose clone is refused', () => {
  // The refusal is the entry's row; a clone directory the OS would not then remove is still on
  // disk, so it must reach the scan's leftovers rather than vanish with the caught error.
  it('keeps a clone left behind for the scan to report, beside the unloadable row', async () => {
    const refusal = new CommandRefusalError('INPUT_UNREADABLE', 'git clone failed: repository not found');
    const leftover = new Error('could not remove the temporary directory vat-audit-x');
    recordSuppressedFault(refusal, leftover);
    withClonedRepo.mockRejectedValueOnce(refusal);
    const leftovers: unknown[] = [];

    const row = await auditOnePlugin({ source: 'https://github.com/example/plugin.git', name: 'url-refused', ...META }, { runDir: makeRunDir(), withReview: false, debug: false, leftovers });

    expect(row.audit).toMatchObject({ status: 'unloadable', error: 'git clone failed: repository not found' });
    expect(leftovers).toEqual([leftover]);
  });
});

describe('auditOnePlugin — a defect inside the audit', () => {
  // An uncoded throw from a validator is a VAT defect, not a property of the plugin:
  // it must end the scan loudly, never become an unloadable row at exit 0.
  const defect = (): TypeError => new TypeError('validator defect');

  it('lets it through for a local source', async () => {
    const thrown = defect();
    buildAuditReport.mockRejectedValueOnce(thrown);
    const entry: PluginEntry = { source: makePluginDir('A test skill whose audit is made to throw a defect in the runner unit test.'), name: 'local-defect', ...META };

    await expect(auditOnePlugin(entry, { runDir: makeRunDir(), withReview: false, debug: false, leftovers: [] })).rejects.toBe(thrown);
  });

  it('still records a coded audit refusal as the entry\'s unloadable row', async () => {
    buildAuditReport.mockRejectedValueOnce(new CommandRefusalError('INPUT_UNREADABLE', 'Path cannot be read (EACCES): x'));
    const entry: PluginEntry = { source: makePluginDir('A test skill whose audit is made to refuse in the runner unit test.'), name: 'local-refused', ...META };

    const row = await auditOnePlugin(entry, { runDir: makeRunDir(), withReview: false, debug: false, leftovers: [] });

    expect(row.audit).toMatchObject({ status: 'unloadable', error: 'Path cannot be read (EACCES): x' });
  });
});

/** The source's own config, which a scan must neither change nor apply when the entry has a `validation:` block. */
const OWN_CONFIG = `skills:
  include: ['**/SKILL.md']
  defaults:
    validation:
      severity:
        LINK_MISSING_TARGET: warning
`;

/** One skill linking a file that is not there, beside {@link OWN_CONFIG}. */
function makeBrokenLinkPluginDir(): string {
  const root = makePluginDir('Audits one broken link so a severity override has something to act on in the runner unit test.');
  appendFileSync(safePath.join(root, 'plugins', 'foo', 'SKILL.md'), '\nRead [the guide](missing.md).\n');
  writeFileSync(safePath.join(root, CONFIG_FILE), OWN_CONFIG, 'utf-8');
  return root;
}

const CONFIG_FILE = 'vibe-agent-toolkit.config.yaml';
const MISSING_TARGET = 'LINK_MISSING_TARGET';

/** Audit `pluginDir` and answer its row with the severities its one broken link was given. */
async function auditBrokenLink(pluginDir: string, validation: PluginEntry['validation']): Promise<{ row: PluginRow; severities: string[] }> {
  const runDir = makeRunDir();
  const entry: PluginEntry = { source: pluginDir, name: 'overlay', ...META, ...(validation === undefined ? {} : { validation }) };
  const row = await auditOnePlugin(entry, { runDir, withReview: false, debug: false, leftovers: [] });
  const document = AUDIT_REPORT_SCHEMA.parse(yaml.parse(readFileSync(safePath.join(runDir, 'overlay-audit.yaml'), 'utf-8')));
  return { row, severities: document.findings.filter((f) => f.code === MISSING_TARGET).map((f) => f.severity) };
}

describe('auditOnePlugin — validation overlay', () => {
  it('never writes to a local source: its own config is byte-identical and no file is added', async () => {
    const pluginDir = makeBrokenLinkPluginDir();

    const { row } = await auditBrokenLink(pluginDir, { severity: { [MISSING_TARGET]: 'info' } });

    expect(row.validation_applied).toBe(true);
    expect(readFileSync(safePath.join(pluginDir, CONFIG_FILE), 'utf-8')).toBe(OWN_CONFIG);
    expect(readdirSync(pluginDir).sort((a, b) => a.localeCompare(b))).toEqual(['plugins', CONFIG_FILE]);
  });

  it('applies the block in place of the source\'s own validation, for that entry only', async () => {
    const pluginDir = makeBrokenLinkPluginDir();

    const own = await auditBrokenLink(pluginDir, undefined);
    const overridden = await auditBrokenLink(pluginDir, { severity: { [MISSING_TARGET]: 'info' } });
    const emptied = await auditBrokenLink(pluginDir, {});
    const after = await auditBrokenLink(pluginDir, undefined);

    expect(own).toMatchObject({ severities: ['warning'], row: { validation_applied: false } });
    expect(overridden.severities).toEqual(['info']);
    // The registry default, not the source's `warning`: the block replaces, never merges.
    expect(emptied.severities).toEqual(['error']);
    expect(after.severities).toEqual(['warning']);
  });

  it('makes a block no project config would accept that entry\'s unloadable row', async () => {
    const pluginDir = makeBrokenLinkPluginDir();
    const row = await auditOnePlugin(
      { source: pluginDir, name: 'typo', ...META, validation: { severity: { NOT_A_CODE: 'info' } } },
      { runDir: makeRunDir(), withReview: false, debug: false, leftovers: [] },
    );

    expect(row).toMatchObject({ validation_applied: false, audit: { status: 'unloadable', error: expect.stringContaining('severity.NOT_A_CODE') } });
  });
});

function makeMultiSkillPluginDir(skillNames: string[]): string {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-multiskill-'));
  for (const name of skillNames) {
    const skillDir = safePath.join(root, 'plugins', name);
    mkdirSyncReal(skillDir, { recursive: true });
    writeFileSync(
      safePath.join(skillDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Multi-skill plugin tree fixture skill ${name} that exercises the per-skill review enumeration code path.\n---\n\n# ${name}\n\nBody.\n`,
      'utf-8'
    );
  }
  return root;
}

async function runReviewedAudit(pluginDir: string, name: string, validation?: PluginEntry['validation']): Promise<string> {
  const runDir = makeRunDir();
  const entry: PluginEntry = { source: pluginDir, name, ...META, ...(validation === undefined ? {} : { validation }) };
  const row = await auditOnePlugin(entry, { runDir, withReview: true, debug: false, leftovers: [] });
  expect(row.review.status).toBe('ok');
  expect(row.review.output_path).toBe(`${name}-review.md`);
  // A real clean run carries the distribution too.
  expect(row.review.summary?.failed).toBe(0);
  expect(row.review.summary?.reviewed).toBe(row.review.summary?.skills_scanned);
  return safePath.join(runDir, `${name}-review.md`);
}

describe('auditOnePlugin — --with-review', () => {
  it('writes an aggregated review.md and records review.status=ok when withReview is true', async () => {
    // Single-skill plugin tree: SKILL.md at the root. The runner now discovers
    // SKILL.md via discovery.scan() and reviews each skill directory, then
    // wraps results in an aggregated markdown file.
    const pluginDir = makeReviewablePluginDir(
      'reviewed',
      'Skill that runs the review pipeline end-to-end so the runner test exercises the with-review path.'
    );
    const reviewPath = await runReviewedAudit(pluginDir, 'reviewed');

    expect(existsSync(reviewPath)).toBe(true);
    const contents = readFileSync(reviewPath, 'utf-8');
    expect(contents).toContain('# Skill review: reviewed');
    expect(contents).toContain('Reviewed 1 of 1 skills');
    expect(contents).toContain('## SKILL.md');
  });

  it('reviews every SKILL.md in a multi-skill plugin tree', async () => {
    const pluginDir = makeMultiSkillPluginDir(['alpha', 'beta']);
    const reviewPath = await runReviewedAudit(pluginDir, 'multi');

    const contents = toForwardSlash(readFileSync(reviewPath, 'utf-8'));
    expect(contents).toContain('Reviewed 2 of 2 skills');
    expect(contents).toContain('## plugins/alpha/SKILL.md');
    expect(contents).toContain('## plugins/beta/SKILL.md');
  });

  it('records review.status=error when no SKILL.md is found under the source', async () => {
    // Both lanes see the same empty tree, and both must say so. The review lane
    // always did; the audit lane used to record `status: success` over
    // `files_scanned: 0` — "an empty tree audits cleanly" — which is the same
    // row a clean plugin produces. It is loadable (not `unloadable`: the path
    // exists and the audit ran), and it carries the non-overridable run-integrity
    // finding at error, because a row that audited nothing is not a verdict.
    const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-empty-'));
    const runDir = makeRunDir();

    const entry: PluginEntry = { source: root, name: 'empty', ...META };

    const row = await auditOnePlugin(entry, { runDir, withReview: true, debug: false, leftovers: [] });

    expect(row.audit.status).toBe('findings');
    expect(row.audit.summary).toEqual({ errors: 1, warnings: 0, info: 0 });
    expect(row.audit.files_scanned).toBe(0);
    expect(row.audit.findings_emitted).toBe(1);
    // The finding itself lives in the per-plugin audit report, beside the
    // (empty) file rows, so the row's counts are backed by a message.
    const auditDoc = AUDIT_REPORT_SCHEMA.parse(yaml.parse(readFileSync(safePath.join(runDir, 'empty-audit.yaml'), 'utf-8')));
    expect(reportData(auditDoc).files).toEqual([]);
    expect(auditDoc.findings.map((i) => [i.code, i.severity])).toEqual([[RUN_INTEGRITY_CODE, 'error']]);
    expect(auditDoc.findings[0]?.message).toContain('0 files');
    expect(row.review.status).toBe('error');
    expect(row.review.error).toMatch(/No SKILL\.md/i);
    expect(row.review.summary).toEqual({ skills_scanned: 0, reviewed: 0, failed: 0 });
  });

  it('drops a finding the entry allows from the review, on every path', async () => {
    const pluginDir = makeBrokenLinkPluginDir();
    const plain = readFileSync(await runReviewedAudit(pluginDir, 'plain', {}), 'utf-8');
    const allowed = readFileSync(await runReviewedAudit(pluginDir, 'allowed', { allow: [{ code: MISSING_TARGET, reason: 'known upstream' }] }), 'utf-8');

    expect(plain).toContain(`[${MISSING_TARGET}]`);
    expect(allowed).not.toContain(MISSING_TARGET);
  });

  it('records a skill whose review refuses as a failed section carrying the refusal', async () => {
    const pluginDir = makeReviewablePluginDir('refused', 'Refuses its review because the config governing this skill cannot be loaded.');
    writeFileSync(safePath.join(pluginDir, CONFIG_FILE), 'skills: {}\n', 'utf-8');
    const runDir = makeRunDir();

    const row = await auditOnePlugin({ source: pluginDir, name: 'refused', ...META }, { runDir, withReview: true, debug: false, leftovers: [] });

    expect(row.review).toMatchObject({ status: 'error', summary: { skills_scanned: 1, reviewed: 0, failed: 1 } });
    expect(readFileSync(safePath.join(runDir, 'refused-review.md'), 'utf-8')).toMatch(/\*\*\[review failed\]\*\*\n\nFailed to load config: .*\n {2}skills\.include/);
  });

  // The audit lane's rule, in the review lane: a defect in VAT and a run that could not write end the
  // scan. Only a refusal that is about the skill is that skill's failed section.
  it.each([
    ['a defect in VAT', new TypeError('validator defect')],
    ['a write the run could not make', new CommandRefusalError('RUN_INCOMPLETE', 'Could not write x')],
  ])('lets %s through instead of recording it as a failed review', async (_name, thrown) => {
    reviewSkill.mockRejectedValueOnce(thrown);
    const entry: PluginEntry = { source: makeReviewablePluginDir('defect', 'Reviews one skill whose review is made to throw in the runner unit test.'), name: 'defect', ...META };

    await expect(auditOnePlugin(entry, { runDir: makeRunDir(), withReview: true, debug: false, leftovers: [] })).rejects.toBe(thrown);
  });

  it.each([true, false])('shows the review\'s debug lines on stderr only under --debug (%s)', async (debug) => {
    reviewSkill.mockImplementationOnce((_path: string, _options: unknown, logger: Logger) => {
      logger.debug('review detail');
      return Promise.resolve();
    });
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => written.push(String(chunk)) > 0);
    const entry: PluginEntry = { source: makeReviewablePluginDir('debugged', 'Reviews one skill whose review logs a debug line in the runner unit test.'), name: 'debugged', ...META };

    try {
      await auditOnePlugin(entry, { runDir: makeRunDir(), withReview: true, debug, leftovers: [] });
    } finally {
      stderr.mockRestore();
    }

    expect(written.includes('[DEBUG] review detail\n')).toBe(debug);
  });

  it('records review.status=skipped when audit was unloadable', async () => {
    const runDir = makeRunDir();
    const entry: PluginEntry = { source: '/does/not/exist', name: 'ghost', ...META };

    const row = await auditOnePlugin(entry, { runDir, withReview: true, debug: false, leftovers: [] });

    // Audit is unloadable so review is skipped (don't review what didn't audit)
    expect(row.audit.status).toBe('unloadable');
    expect(row.review.status).toBe('skipped');
    // Nothing ran, so there is no distribution to report.
    expect(row.review.summary).toBeUndefined();
  });
});

/**
 * One fixture builder, driven by a per-skill ok/fail pattern, so the
 * partially-failed and fully-successful runs differ ONLY in that pattern.
 */
function makeSections(oks: readonly boolean[]): SkillReviewSection[] {
  return oks.map((ok, index) => ({
    relativePath: `plugins/skill-${index}/SKILL.md`,
    ok,
    body: ok ? 'Review output.' : '**[review failed]**\n\nvat skill review exited with code 2',
  }));
}

const TEN_SKILLS = 10;

describe('unlistedDirectorySections', () => {
  // A directory the review scan could not list holds skills that were never
  // reviewed. It enters the aggregate on the existing per-skill channel — a
  // failed section, keyed by the directory — so `buildReviewOutcome` reports
  // the run as error and the review.md says which subtree is missing, while
  // every skill that WAS reviewed keeps its section. Never a shorter review.
  it('turns each refused directory into a failed section anchored at the directory', () => {
    const scanPath = safePath.resolve('/corpus/plugin');
    const sections = unlistedDirectorySections(
      [
        { kind: 'directory_unreadable', code: 'EACCES', directory: `${scanPath}/skills/locked`, transient: false },
        { kind: 'directory_unreadable', code: 'EMFILE', directory: scanPath, transient: true },
      ],
      scanPath,
    );

    expect(sections.map((s) => [s.relativePath, s.ok])).toEqual([
      ['skills/locked', false],
      ['.', false],
    ]);
    expect(sections[0]?.body).toContain('EACCES');
    expect(sections[0]?.body).toContain('not reviewed');
    expect(sections[1]?.body).toContain('transient');
    expect(buildReviewOutcome(sections, 'r.md', 1).status).toBe('error');
  });

  it('adds nothing when every directory was listed', () => {
    expect(unlistedDirectorySections([], '/corpus/plugin')).toEqual([]);
  });
});

describe('buildReviewOutcome', () => {
  it('reports the failure count and a non-success status when 9 of 10 reviews failed', () => {
    const sections = makeSections([true, ...Array.from<boolean>({ length: 9 }).fill(false)]);

    const outcome = buildReviewOutcome(sections, 'partial-review.md', 42);

    expect(outcome.summary).toEqual({ skills_scanned: TEN_SKILLS, reviewed: 1, failed: 9 });
    expect(outcome.status).not.toBe('ok');
    expect(outcome.status).toBe('error');
    expect(outcome.error).toContain('9 of 10');
    expect(outcome.output_path).toBe('partial-review.md');
  });

  it('reports success with zero failures when every review ran to completion', () => {
    const sections = makeSections(Array.from<boolean>({ length: TEN_SKILLS }).fill(true));

    const outcome = buildReviewOutcome(sections, 'clean-review.md', 42);

    expect(outcome.summary).toEqual({ skills_scanned: TEN_SKILLS, reviewed: TEN_SKILLS, failed: 0 });
    expect(outcome.status).toBe('ok');
    expect(outcome.error).toBeUndefined();
    expect(outcome.output_path).toBe('clean-review.md');
  });

  it('still reports error when every review failed', () => {
    const sections = makeSections(Array.from<boolean>({ length: 3 }).fill(false));

    const outcome = buildReviewOutcome(sections, 'dead-review.md', 7);

    expect(outcome.summary).toEqual({ skills_scanned: 3, reviewed: 0, failed: 3 });
    expect(outcome.status).toBe('error');
    expect(outcome.error).toContain('3 of 3');
  });
});

/** One per-file audit result carrying the given issues — the unit `files_scanned` counts. */
function auditResult(issues: Array<Pick<ValidationIssue, 'code' | 'severity'>>) {
  const published = issues.map((i) => ({ ...i, message: `${i.code} fired` }));
  return {
    path: safePath.resolve('/corpus-b/SKILL.md'),
    type: 'agent-skill' as const,
    status: resultStatus(published),
    description: 'fixture',
    issues: published,
    unread: [],
    summary: countBySeverity(published),
  };
}

/**
 * The pure half of the audit lane, so the zero-file refusal is pinned without
 * an audit on disk. The review lane already refused an empty tree; this is
 * the same function, on the same fixture, answering the same way.
 */
describe('buildAuditOutcome', () => {
  const outcomeOf = (results: ReadonlyArray<ReturnType<typeof auditResult>>): ReturnType<typeof buildAuditOutcome> =>
    buildAuditOutcome(buildAuditDocument(results, { root: safePath.resolve('/corpus-b'), compatMap: undefined, verbose: false, hierarchical: null, durationMs: 12 }), AUDIT_DOC);

  it('refuses an audit over zero files as findings with ONE run-integrity finding', () => {
    // 🔑 The reproduced case. Delete the run-integrity pass and this reds: zero
    // results summarize to zero findings, and zero findings is `ok`.
    const { audit, document } = outcomeOf([]);

    expect(audit.status).toBe('findings');
    expect(audit.summary).toEqual({ errors: 1, warnings: 0, info: 0 });
    expect(audit.files_scanned).toBe(0);
    expect(audit.findings_emitted).toBe(1);
    expect(audit.output_path).toBe(AUDIT_DOC);
    expect(reportData(AUDIT_REPORT_SCHEMA.parse(document)).files).toEqual([]);
    expect(document.examined).toBe(0);
    expect(document.findings.map((f) => f.code)).toEqual([RUN_INTEGRITY_CODE]);
    expect(document.findings[0]?.severity).toBe('error');
  });

  it('says what did not run and what to do, without calling the plugin broken', () => {
    const { document } = outcomeOf([]);
    const message = document.findings[0]?.message ?? '';

    expect(message).toContain('0 files');
    expect(message).toContain('skills.include');
    expect(message).not.toMatch(/invalid plugin|broken skill/i);
  });

  it('stays silent over a populated audit, however clean', () => {
    // 🔑 The over-correction guard: a clean plugin must not start reporting
    // an error, and its document must carry no finding.
    const { audit, document } = outcomeOf([auditResult([])]);

    expect(audit.status).toBe('ok');
    expect(audit.summary).toEqual({ errors: 0, warnings: 0, info: 0 });
    expect(audit.files_scanned).toBe(1);
    expect(audit.findings_emitted).toBe(0);
    expect(document.findings).toEqual([]);
  });

  it('rolls real findings up unchanged', () => {
    const { audit, document } = outcomeOf([auditResult([{ code: 'SKILL_DESCRIPTION_TOO_LONG', severity: 'warning' }])]);

    expect(audit.status).toBe('findings');
    expect(audit.summary).toEqual({ errors: 0, warnings: 1, info: 0 });
    expect(audit.files_scanned).toBe(1);
    expect(audit.findings_emitted).toBe(1);
    // A finding with no `location` inherits its file's row path.
    expect(document.findings.map((f) => f.location)).toEqual(['SKILL.md']);
  });
});
