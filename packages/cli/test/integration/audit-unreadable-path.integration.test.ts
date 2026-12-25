/**
 * Regression, issue #180: one unreadable subdirectory used to abort the WHOLE
 * `vat audit` run — `status: error`, exit 2, and zero findings, discarding every
 * finding already collected from readable siblings. A single root-owned or
 * quarantined directory under `~/.claude/plugins` killed the flagship
 * `vat audit --user` invocation outright.
 *
 * `chmod 000` is the whole fixture, so these cases are POSIX-only: on Windows the
 * mode bits do not deny directory enumeration to the owning process, and the
 * fixture would silently assert nothing. They are skipped rather than rewritten
 * because the failure is about `readdir` raising `EACCES`, which is exactly what
 * Windows would not do here.
 *
 * The suite also refuses to run as root, where `chmod 000` is not a barrier at
 * all — without that guard these would pass by scanning the directory normally
 * and finding nothing to report, which looks identical to a working fix.
 */

import fs from 'node:fs';
import { basename } from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { runAudit, runAuditCli, writerUnder } from '../test-helpers.js';

/** `items`, each once: several steps of an audit may need one refused path, and each says so in its own words. */
const distinct = <T>(items: readonly T[]): T[] => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];

const UNREADABLE = 0o000;
const READABLE = 0o755;

const SKILL_DIR = 'demo';
const UNREADABLE_SUBDIR = 'sub';
const AGENT_INSTRUCTION_FILE = 'CLAUDE.md';

/** `chmod 000` denies nothing to uid 0 — see the file header. */

let tempDir: string;
let skillDir: string;
let unreadableDir: string;

/**
 * A skill tree with an agent-instruction file at its ROOT and a second one inside
 * a subdirectory that the tests then make unreadable. The root-level file is the
 * load-bearing half: it is the finding that must survive, and without it these
 * cases could not tell "degraded correctly" from "reported nothing at all".
 */
beforeAll(() => {
  tempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-unreadable-'));
  skillDir = safePath.join(tempDir, SKILL_DIR);
  unreadableDir = safePath.join(skillDir, UNREADABLE_SUBDIR);
  mkdirSyncReal(unreadableDir, { recursive: true });
  fs.writeFileSync(
    safePath.join(skillDir, 'SKILL.md'),
    '---\nname: demo\ndescription: A demo skill used to exercise the unreadable-path guard.\n---\n\n# Demo\n',
  );
  fs.writeFileSync(safePath.join(skillDir, AGENT_INSTRUCTION_FILE), '# guidance\n');
  fs.writeFileSync(safePath.join(unreadableDir, AGENT_INSTRUCTION_FILE), '# nested guidance\n');
});

afterAll(() => {
  // Restore the mode FIRST: `rm -rf` cannot remove a 000 directory's contents.
  if (fs.existsSync(unreadableDir)) fs.chmodSync(unreadableDir, READABLE);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function auditSkillDir() {
  return runAudit(skillDir);
}

describe.skipIf(CANNOT_DENY_READS)('vat audit with an unreadable subdirectory', () => {
  it('baseline: reports the agent-instruction file at both depths while readable', async () => {
    fs.chmodSync(unreadableDir, READABLE);
    const results = await auditSkillDir();

    const codes = results.flatMap(r => r.issues.map(i => i.code));
    expect(codes.filter(c => c === 'PACKAGED_AGENT_INSTRUCTION_FILE')).toHaveLength(2);
    expect(codes).not.toContain('SCAN_PATH_UNREADABLE');
  });

  it('keeps the readable siblings findings and names the directory it could not enter', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const results = await auditSkillDir();

    const codes = results.flatMap(r => r.issues.map(i => i.code));
    // THE regression: this finding came from the readable root and used to be
    // destroyed along with everything else the run had collected.
    expect(codes).toContain('PACKAGED_AGENT_INSTRUCTION_FILE');
    // And the gap is stated rather than silently swallowed — a scan that reports
    // success while having skipped a subtree is the same failure shape as a
    // detector that quietly disables itself.
    expect(codes).toContain('SCAN_PATH_UNREADABLE');
  });

  it('degrades to warning rather than erroring the whole run', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const results = await auditSkillDir();

    expect(results.some(r => r.summary.errors > 0)).toBe(false);
    const unreadable = results.find(r => r.issues.some(i => i.code === 'SCAN_PATH_UNREADABLE'));
    expect(unreadable?.summary.errors).toBe(0);
    expect(unreadable?.summary.warnings).toBeGreaterThan(0);
  });

  it('anchors the finding at the unreadable directory, relative to the scan root', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const results = await auditSkillDir();

    const issue = results
      .flatMap(r => r.issues)
      .find(i => i.code === 'SCAN_PATH_UNREADABLE');
    expect(issue?.location).toBe(UNREADABLE_SUBDIR);
    // The OS text still reaches the operator — it distinguishes a permissions
    // problem from a vanished mount — but it is no longer the run's only output.
    expect(issue?.message).toMatch(/EACCES|permission denied/i);
  });

  // Two lanes meet this directory: the audit's own walk (`scanDirectory` reads it
  // and files the synthetic result) and the distributed-tree detector, which crawls
  // the skill's own directory at any depth and now reports what it could not list
  // rather than throwing or shortening. Each says so, and of no other path.
  it('reports the unreadable directory and no other, though two lanes reach it', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const results = await auditSkillDir();

    const unreadable = results.flatMap(r => r.issues).filter(i => i.code === 'SCAN_PATH_UNREADABLE');
    expect(distinct(unreadable.map(i => i.location))).toEqual([UNREADABLE_SUBDIR]);
  });

  // A third lane on the same skill: the unreferenced-file check lists the skill's own directory,
  // and meets `sub` before the distributed-tree detector does.
  it.each([['the skill directory', () => skillDir], ['the SKILL.md', () => safePath.join(skillDir, 'SKILL.md')]])(
    'reports it and no other with --warn-unreferenced-files, scanning %s',
    async (_target, target) => {
      fs.chmodSync(unreadableDir, UNREADABLE);
      const results = await runAudit(target(), { warnUnreferencedFiles: true });

      const unreadable = results.flatMap(r => r.issues).filter(i => i.code === 'SCAN_PATH_UNREADABLE');
      expect(distinct(unreadable.map(i => i.location))).toEqual([UNREADABLE_SUBDIR]);
      expect(unreadable.map(i => i.message)).toContainEqual(expect.stringContaining('an unreferenced file beneath it is not reported'));
    },
  );

  // The skill's own rating speaks for the skill. The walk met the directory too, and says so
  // at the project's rating.
  it.each([
    ['ignore', undefined, [['unknown', 'warning']]],
    ['ignore', 'error', [['unknown', 'error']]],
    ['info', 'error', [['unknown', 'error'], ['agent-skill', 'info']]],
    ['info', undefined, [['unknown', 'warning'], ['agent-skill', 'info']]],
    ['error', undefined, [['unknown', 'warning'], ['agent-skill', 'error']]],
    ['error', 'error', [['unknown', 'error'], ['agent-skill', 'error']]],
  ] as const)('is still reported when the skill rates it %s and the project %s', async (ofSkill, ofProject, expected) => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const config = safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml');
    const severity = (value: string, indent: string): string => `${indent}validation:\n${indent}  severity:\n${indent}    SCAN_PATH_UNREADABLE: ${value}\n`;
    // Outside `include`, so the skill has a block by its name and no config declares it.
    fs.writeFileSync(config, 'version: 1\nskills:\n  include: ["none/*/SKILL.md"]\n'
      + (ofProject === undefined ? '' : `  defaults:\n${severity(ofProject, '    ')}`)
      + `  config:\n    demo:\n${severity(ofSkill, '      ')}`);
    try {
      const results = await runAudit(skillDir, { warnUnreferencedFiles: true });
      expect(distinct(results.flatMap(r => r.issues.filter(i => i.code === 'SCAN_PATH_UNREADABLE').map(i => [r.type, i.severity])))).toEqual(expected);
    } finally {
      fs.rmSync(config);
    }
  });

  // The directory is no file, so no file count has it: the line is chosen by the findings, as the exit code is.
  it.each([
    ['error', 1, 'Audit found 0 file(s) with errors, and 1 path(s) it could not read'],
    ['warning', 0, 'Audit passed with warnings: 0 file(s), and 1 path(s) it could not read'],
  ])('does not call an audit successful when the one finding is a directory rated %s', (severity, exit, line) => {
    const root = fs.mkdtempSync(safePath.join(tempDir, 'line-'));
    const locked = safePath.join(root, 'locked');
    mkdirSyncReal(locked);
    mkdirSyncReal(safePath.join(root, 'fine'));
    fs.writeFileSync(safePath.join(root, 'fine', 'SKILL.md'), '---\nname: fine\ndescription: Formats a report into tables. Use when a report needs tables and totals.\n---\n\n# Fine\n');
    fs.writeFileSync(safePath.join(root, 'vibe-agent-toolkit.config.yaml'), `resources:\n  validation:\n    severity:\n      SCAN_PATH_UNREADABLE: ${severity}\n`);
    fs.chmodSync(locked, UNREADABLE);
    try {
      const { status, stderr } = runAuditCli(root);
      expect(status).toBe(exit);
      expect(stderr).toContain(line);
      expect(stderr).not.toContain('successful');
    } finally {
      fs.chmodSync(locked, READABLE);
      fs.rmSync(root, { recursive: true });
    }
  });

  // Excluded on purpose, so no lane says it was not read; the files that can be are still judged.
  it.each(['sub', 'sub/**'])('says nothing of it under --exclude %s, and still names an unreferenced file', async (pattern) => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const note = safePath.join(skillDir, 'note.md');
    fs.writeFileSync(note, '# note\n');
    try {
      const codes = (await runAudit(skillDir, { warnUnreferencedFiles: true, exclude: [pattern] })).flatMap(r => r.issues.map(i => i.code));
      expect(codes).not.toContain('SCAN_PATH_UNREADABLE');
      expect(codes).toContain('SKILL_UNREFERENCED_FILE');
    } finally {
      fs.rmSync(note);
    }
  });

  // Bundled resources live there, so the link check has to list it. What it cannot see costs the skill nothing it can.
  it.each([
    ['the directory above', (dir: string) => dir],
    ['the skill directory', (dir: string) => safePath.join(dir, 'broken')],
    ['the SKILL.md', (dir: string) => safePath.join(dir, 'broken', 'SKILL.md')],
  ])('reports the errors of a skill whose assets/ it cannot list, scanning %s', async (_target, target) => {
    const parent = fs.mkdtempSync(safePath.join(tempDir, 'assets-'));
    const assets = safePath.join(parent, 'broken', 'assets');
    mkdirSyncReal(assets, { recursive: true });
    fs.writeFileSync(safePath.join(parent, 'broken', 'SKILL.md'), '---\nname: Bad_Name\ndescription: x\n---\n\nSee [gone](gone.md).\n');
    fs.chmodSync(assets, UNREADABLE);
    try {
      const results = await runAudit(target(parent));
      expect(results.map(r => r.type).filter(type => type !== 'unknown')).toEqual(['agent-skill']);
      const issues = results.flatMap(r => r.issues);
      expect(issues.filter(i => i.severity === 'error').map(i => i.code)).toEqual(expect.arrayContaining(['SKILL_NAME_INVALID', 'LINK_INTEGRITY_BROKEN']));
      expect(distinct(issues.filter(i => i.code === 'SCAN_PATH_UNREADABLE').map(i => basename(i.location ?? '')))).toEqual(['assets']);
    } finally {
      fs.chmodSync(assets, READABLE);
      fs.rmSync(parent, { recursive: true });
    }
  });

  it('files it on a skill and on the skill around it, both searched for unreferenced files', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const outer = safePath.join(tempDir, 'SKILL.md');
    fs.writeFileSync(outer, '---\nname: outer\ndescription: A skill that holds another skill in its directory.\n---\n\n# Outer\n');
    try {
      const results = await runAudit(tempDir, { warnUnreferencedFiles: true });
      const holders = results.flatMap(r => r.issues.filter(i => i.code === 'SCAN_PATH_UNREADABLE').map(i => [r.metadata?.name, i.location]));
      expect(distinct(holders)).toEqual([undefined, 'outer', 'demo'].map(name => [name, `${SKILL_DIR}/${UNREADABLE_SUBDIR}`]));
    } finally {
      fs.rmSync(outer);
    }
  });

  // The lane the walk never covers: naming the SKILL.md directly. There is no
  // directory scan at all, so the ONLY pass that meets `sub` is the detector's
  // crawl of the skill's own directory. Dropping its refusal because "the walk
  // already reports directories under the scan root" would be exactly wrong here —
  // nothing else reports it — and the same is true whenever the walk skips a
  // subtree the detector enters (`--no-recursive`, an ignored or excluded dir).
  it('reports the unreadable sibling exactly once when the SKILL.md is named directly', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const skillMd = safePath.join(skillDir, 'SKILL.md');

    const results = await runAudit(skillMd);

    const codes = results.flatMap(r => r.issues.map(i => i.code));
    expect(codes).toContain('PACKAGED_AGENT_INSTRUCTION_FILE');
    expect(results.some(r => r.summary.errors > 0)).toBe(false);
    const unreadable = results.flatMap(r => r.issues).filter(i => i.code === 'SCAN_PATH_UNREADABLE');
    expect(unreadable.map(i => i.location)).toEqual([UNREADABLE_SUBDIR]);
    expect(unreadable[0]?.message).toMatch(/EACCES/);
  });

  it('loses only the findings that were under the unreadable directory', async () => {
    fs.chmodSync(unreadableDir, UNREADABLE);
    const results = await auditSkillDir();

    const instructionFindings = results
      .flatMap(r => r.issues)
      .filter(i => i.code === 'PACKAGED_AGENT_INSTRUCTION_FILE');
    // One, not two: the nested copy genuinely could not be seen. Asserting the
    // exact count is what stops a future "fix" from papering over the gap by
    // reporting a file it never read.
    expect(instructionFindings).toHaveLength(1);
    expect(instructionFindings[0]?.location).toBe(AGENT_INSTRUCTION_FILE);
  });
});

/**
 * The other half of the same defect, and the one the first fix missed: guarding
 * only `readdir` left an unreadable FILE aborting the whole run exactly as
 * before. Under `~/.claude/plugins` — the flagship `vat audit --user` target,
 * populated by sudo installs and macOS quarantine — a root-owned FILE is at
 * least as likely as a root-owned directory.
 *
 * A separate tree from the suite above so the two failures cannot mask each
 * other: here every directory is readable and only a SKILL.md is not.
 */
describe.skipIf(CANNOT_DENY_READS)('vat audit with an unreadable file', () => {
  let fileTempDir: string;
  let scanRoot: string;
  let lockedSkillMd: string;

  beforeAll(() => {
    fileTempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-unreadable-file-'));
    scanRoot = safePath.join(fileTempDir, 'skills');
    const goodDir = safePath.join(scanRoot, 'good');
    const badDir = safePath.join(scanRoot, 'bad');
    mkdirSyncReal(goodDir, { recursive: true });
    mkdirSyncReal(badDir, { recursive: true });
    fs.writeFileSync(
      safePath.join(goodDir, 'SKILL.md'),
      '---\nname: good\ndescription: A readable skill that must survive an unreadable sibling.\n---\n\n# Good\n',
    );
    // The finding that must survive — the load-bearing half, exactly as above.
    fs.writeFileSync(safePath.join(goodDir, AGENT_INSTRUCTION_FILE), '# guidance\n');
    lockedSkillMd = safePath.join(badDir, 'SKILL.md');
    fs.writeFileSync(
      lockedSkillMd,
      '---\nname: bad\ndescription: A skill whose SKILL.md cannot be opened by the scan.\n---\n\n# Bad\n',
    );
  });

  afterAll(() => {
    if (fs.existsSync(lockedSkillMd)) fs.chmodSync(lockedSkillMd, 0o644);
    fs.rmSync(fileTempDir, { recursive: true, force: true });
  });

  async function auditScanRoot() {
    return runAudit(scanRoot);
  }

  it('baseline: both skills scan while the file is readable', async () => {
    fs.chmodSync(lockedSkillMd, 0o644);
    const results = await auditScanRoot();

    expect(results.flatMap(r => r.issues.map(i => i.code))).not.toContain('SCAN_PATH_UNREADABLE');
    expect(results.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the readable siblings findings instead of aborting the run', async () => {
    fs.chmodSync(lockedSkillMd, UNREADABLE);
    const results = await auditScanRoot();

    const codes = results.flatMap(r => r.issues.map(i => i.code));
    // THE regression: this came from the readable sibling and used to be
    // destroyed along with every other finding the run had collected.
    expect(codes).toContain('PACKAGED_AGENT_INSTRUCTION_FILE');
    expect(codes).toContain('SCAN_PATH_UNREADABLE');
    expect(results.some(r => r.summary.errors > 0)).toBe(false);
  });

  it('anchors the finding at the unreadable file itself', async () => {
    fs.chmodSync(lockedSkillMd, UNREADABLE);
    const results = await auditScanRoot();

    const issue = results.flatMap(r => r.issues).find(i => i.code === 'SCAN_PATH_UNREADABLE');
    expect(issue?.location).toBe('bad/SKILL.md');
    expect(issue?.message).toMatch(/EACCES|permission denied/i);
  });

  // The lane the first fix missed entirely. Guarding the directory walk left every
  // OTHER way into a validator unprotected — naming a `SKILL.md` directly is the
  // simplest of them, and it still ended the run with `status: error`, exit 2 and
  // zero findings. The suite could not have caught it: every case above scans a
  // DIRECTORY, so none of them reaches the dispatch path at all.
  it('degrades when the unreadable path is named directly, not reached by the walk', async () => {
    fs.chmodSync(lockedSkillMd, UNREADABLE);
    const results = await runAudit(lockedSkillMd);

    expect(results.flatMap(r => r.issues).map(i => i.code)).toContain('SCAN_PATH_UNREADABLE');
    expect(results.some(r => r.summary.errors > 0)).toBe(false);
  });

  // `issueLocation` is `path.relative`, so it answers '' when the subject IS the
  // anchor — which is the ordinary shape of `vat audit <that-path>`. It reached the
  // report as `location: ""` and rendered the detail as a bare ": EACCES …".
  it('never publishes an empty location, even when the scan target is the unreadable path', async () => {
    fs.chmodSync(lockedSkillMd, UNREADABLE);
    const results = await runAudit(lockedSkillMd);

    const issue = results.flatMap(r => r.issues).find(i => i.code === 'SCAN_PATH_UNREADABLE');
    expect(issue?.location).toBeTruthy();
    expect(issue?.message).not.toMatch(/\(: /);
  });
});


/**
 * The CONFIG-AWARE half, which neither suite above can reach: both fixtures are
 * bare directories with no `vibe-agent-toolkit.config.yaml`, so skill discovery
 * never runs and the refusal it throws is never exercised.
 *
 * Under a config, `skills.include` is expanded by the crawler, and the crawler
 * REFUSES a directory it cannot list (`DirectoryListingRefusedError`) rather
 * than handing back a shorter list. That refusal used to be swallowed twice on
 * its way up — a bare `catch { return null; }` in `resolveSkillPackagingConfig`
 * and a `logger.debug` in `buildVATProjectContext` — so ONE `chmod 000` sibling
 * downgraded EVERY skill under the config to the weaker config-free validator:
 * `DESCRIPTION_TOO_VAGUE` vanished from a perfectly readable skill, the report
 * went `warning` → `success`, exit 0, and the directory was named only under
 * `--debug`. The contract `resolveGoverningConfig` documents for an unloadable
 * config — warn once on stderr AND file a finding — applies to a refused
 * discovery for the same reason, and this suite pins it on both lanes.
 *
 * Driven through the built CLI, not the in-process pipeline: stderr and the
 * top-level `status` are two of the assertions, and only the CLI publishes both.
 */
describe.skipIf(CANNOT_DENY_READS)('vat audit under a config whose skills.include reaches an unreadable directory', () => {
  const CONFIG_AWARE_CODE = 'DESCRIPTION_TOO_VAGUE';
  const LOCKED_DIR = 'locked';
  /** The stderr sentence `recordRefusedDiscovery` prints — matched by phrase, not by path, because
   *  the human findings summary on stderr also names `skills/locked/SKILL.md` while it is readable. */
  const DISCOVERY_WARNING = 'skipped an unreadable directory';
  let projectDir: string;
  let lockedDir: string;
  let alphaSkillMd: string;

  interface ReportIssue { code: string; location?: string; message: string }
  interface ReportFile { path: string; type: string }
  interface Report { status: string; findings: ReportIssue[]; data: { files: ReportFile[] } }

  /** Each lane's target and where it anchors the refused directory. */
  const lanes: Array<{ lane: string; target: () => string; expectedLocation: string; outsideRoot: boolean; alphaPath: string }> = [
    { lane: 'directory', target: () => projectDir, expectedLocation: `skills/${LOCKED_DIR}`, outsideRoot: false, alphaPath: 'skills/alpha/SKILL.md' },
    { lane: 'single-file', target: () => alphaSkillMd, expectedLocation: `../${LOCKED_DIR}`, outsideRoot: true, alphaPath: 'SKILL.md' },
  ];

  function audit(target: string): { exit: number | null; stderr: string; report: Report } {
    const result = runAuditCli(target, ['--verbose']);
    return { exit: result.status, stderr: result.stderr, report: parseYaml(result.stdout) as Report };
  }

  function issuesWithCode(report: Report, code: string): ReportIssue[] {
    return report.findings.filter((i) => i.code === code);
  }

  function discoveryWarnings(stderr: string): string[] {
    return stderr.split('\n').filter((l) => l.includes(DISCOVERY_WARNING));
  }

  beforeAll(() => {
    projectDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-locked-include-'));
    fs.writeFileSync(
      safePath.join(projectDir, 'vibe-agent-toolkit.config.yaml'),
      'skills:\n  include:\n    - "skills/*/SKILL.md"\n',
    );
    // `description: Short.` is the control: config-aware validation flags it as
    // DESCRIPTION_TOO_VAGUE and the config-free validator does not, so its
    // presence is what tells "validated under the config" from "downgraded".
    const write = (name: string): string => {
      const dir = safePath.join(projectDir, 'skills', name);
      mkdirSyncReal(dir, { recursive: true });
      const target = safePath.join(dir, 'SKILL.md');
      fs.writeFileSync(target, `---\nname: ${name}\ndescription: Short.\n---\n\n# ${name}\n\nBody.\n`);
      return target;
    };
    alphaSkillMd = write('alpha');
    write(LOCKED_DIR);
    lockedDir = safePath.join(projectDir, 'skills', LOCKED_DIR);
  });

  afterAll(() => {
    // Restore the mode FIRST: `rm -rf` cannot clear a 000 directory.
    if (fs.existsSync(lockedDir)) fs.chmodSync(lockedDir, READABLE);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it.each(lanes)('control ($lane lane): while every directory is readable, validation is config-aware and nothing is refused', ({ target }) => {
    fs.chmodSync(lockedDir, READABLE);
    const { exit, stderr, report } = audit(target());

    expect(exit).toBe(0);
    expect(issuesWithCode(report, CONFIG_AWARE_CODE).length).toBeGreaterThan(0);
    expect(issuesWithCode(report, 'SCAN_PATH_UNREADABLE')).toEqual([]);
    expect(discoveryWarnings(stderr)).toEqual([]);
  });

  it.each(lanes)('$lane lane: files the refusal once, on the directory, and the status says so', ({ target, expectedLocation, outsideRoot }) => {
    fs.chmodSync(lockedDir, UNREADABLE);
    const { exit, report } = audit(target());

    // A warning is a finding, not a failure: `findings`, and nothing at error severity to gate on.
    expect(exit).toBe(0);
    expect(report.status).toBe('findings');
    // In the directory lane TWO lanes meet `skills/locked` — the walk's per-entry
    // guard and the refused discovery — and the report must carry the fact once.
    // In the single-file lane there is no walk, so the refused discovery is the
    // ONLY report, anchored against the skill's own root.
    // A directory outside the run's root (`../locked`) is no `location`: it closes the message instead.
    const anchors = issuesWithCode(report, 'SCAN_PATH_UNREADABLE').map((i) => [i.location, i.message.endsWith(` (${expectedLocation})`)]);
    expect(anchors).toEqual([outsideRoot ? [undefined, true] : [expectedLocation, false]]);
  });

  it.each(lanes)('$lane lane: warns once on stderr, naming the directory, WITHOUT --debug', ({ target }) => {
    fs.chmodSync(lockedDir, UNREADABLE);
    const { stderr } = audit(target());

    const warnings = discoveryWarnings(stderr);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`skills/${LOCKED_DIR}`);
    // ...and the remedy the crawler attaches, so the operator knows which knob is theirs.
    expect(warnings[0]).toContain('skills.include');
  });

  /** Audit `target` with the sibling locked and return alpha's row and the findings located in it. */
  const alphaUnderLockedSibling = (target: () => string, alphaPath: string) => {
    fs.chmodSync(lockedDir, UNREADABLE);
    const { report } = audit(target());
    return {
      row: report.data.files.find((f) => f.path === alphaPath),
      findings: report.findings.filter((f) => f.location === alphaPath),
    };
  };

  it.each(lanes)('$lane lane: the readable skill is still validated, not dropped with the directory', ({ target, alphaPath }) => {
    expect(alphaUnderLockedSibling(target, alphaPath).row?.type).toBe('agent-skill');
  });

  // THE regression as the operator sees it: the config loaded, alpha is readable
  // and declared, and yet one unreadable SIBLING cost it every config-aware check.
  // Making that loud (above) is necessary; keeping alpha under its config is the
  // rest of the fix — audit's config-aware lane hands `discoverSkillsFromConfig`
  // a degrade handler so discovery enumerates AROUND the refused directory
  // instead of refusing, and every other caller keeps the refuse-by-name default.
  it.each(lanes)('$lane lane: the readable skill keeps its config-aware finding despite the unreadable sibling', ({ target, alphaPath }) => {
    expect(alphaUnderLockedSibling(target, alphaPath).findings.map((i) => i.code)).toContain(CONFIG_AWARE_CODE);
  });
});

/**
 * A PLUGIN whose skills include one SKILL.md the scan cannot open and one whose
 * frontmatter is not a mapping.
 *
 * Both facts are the SKILL's findings, and the skill lane files them with their
 * own codes: `SCAN_PATH_UNREADABLE` for the file it could not open,
 * `SKILL_MISSING_FRONTMATTER` for the block that is not `key: value` fields. The
 * plugin inventory carries the same two facts on `parseErrors[]`, and the
 * plugin's own result says them too: the refusal as a refusal, never as
 * `PLUGIN_INVALID_JSON` at error severity, and each at the path it is about,
 * scan-root-relative like every other finding in the report.
 */
describe.skipIf(CANNOT_DENY_READS)('vat audit of a plugin with a SKILL.md it cannot read or parse', () => {
  let pluginTempDir: string;
  let pluginDir: string;
  let lockedSkillMd: string;

  beforeAll(() => {
    pluginTempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-plugin-unreadable-skill-'));
    pluginDir = safePath.join(pluginTempDir, 'plug');
    const write = writerUnder(pluginDir);
    write('.claude-plugin/plugin.json', '{"name":"plug","version":"1.0.0","description":"A plugin with one skill the scan cannot open."}\n');
    write('skills/good/SKILL.md', '---\nname: good\ndescription: A readable skill that must survive its siblings.\n---\n\n# Good\n');
    write('skills/badfm/SKILL.md', '---\n- just\n- a list\n---\n\n# Bad\n');
    lockedSkillMd = write('skills/lockedfile/SKILL.md', '---\nname: lockedfile\ndescription: A skill whose SKILL.md cannot be opened.\n---\n\n# Locked\n');
    fs.chmodSync(lockedSkillMd, UNREADABLE);
  });

  afterAll(() => {
    if (fs.existsSync(lockedSkillMd)) fs.chmodSync(lockedSkillMd, 0o644);
    fs.rmSync(pluginTempDir, { recursive: true, force: true });
  });

  /**
   * Both ways a plugin is reached: named directly (the inventory-driven skill
   * lane) and found by the walk from its parent (the directory lane). Both
   * are pinned; the expected locations differ by
   * one `plug/` segment because each lane anchors at its own scan root.
   */
  const lanes = [
    { lane: 'plugin-target', target: () => pluginDir, prefix: '' },
    { lane: 'directory', target: () => pluginTempDir, prefix: 'plug/' },
  ];

  async function audit(target: string) {
    return runAudit(target);
  }

  it.each(lanes)('$lane lane: files each fact on the skill under its own code, and a refusal never as PLUGIN_INVALID_JSON', async ({ target, prefix }) => {
    const results = await audit(target());
    const issues = results.flatMap((r) => r.issues);

    // The plugin could not use the skill with the bad frontmatter, and says that as its own finding.
    expect(issues.filter((i) => i.code === 'PLUGIN_INVALID_JSON').map((i) => i.location)).toEqual([`${prefix}skills/badfm/SKILL.md`]);
    const unreadable = issues.filter((i) => i.code === 'SCAN_PATH_UNREADABLE');
    expect(distinct(unreadable.map((i) => i.location))).toEqual([`${prefix}skills/lockedfile/SKILL.md`]);
    const badFrontmatter = issues.filter((i) => i.code === 'SKILL_MISSING_FRONTMATTER');
    expect(badFrontmatter.map((i) => i.location)).toEqual([`${prefix}skills/badfm/SKILL.md`]);
    // The readable sibling still scanned — the denominator this suite exists to protect.
    expect(results.some((r) => r.path.endsWith('skills/good/SKILL.md'))).toBe(true);
  });

  it.each(lanes)('$lane lane: never spells the build host into a message — every path in the report is scan-root-relative', async ({ target, prefix }) => {
    const results = await audit(target());
    const leaking = results.flatMap((r) => r.issues).filter((i) => i.message.includes(pluginDir));

    expect(leaking.map((i) => `${i.code} ${i.location ?? ''}`)).toEqual([]);
    // And the refusal still says what was refused, and why.
    const unreadable = results.flatMap((r) => r.issues).find((i) => i.code === 'SCAN_PATH_UNREADABLE');
    expect(unreadable?.message).toMatch(/EACCES|permission denied/i);
    expect(unreadable?.message).toContain(`${prefix}skills/lockedfile/SKILL.md`);
  });
});

/**
 * A skill DIRECTORY the OS refuses, inside a plugin. The plugin inventory's
 * whole-tree crawl records the refusal on `parseErrors[]`, and every
 * `parseErrors[]` row used to reach the report as `PLUGIN_INVALID_JSON` at
 * error severity: an `EACCES` on `skills/<name>` read as a broken manifest, and
 * the audit exited 1 over a mode bit. A refused path is the RUN degrading —
 * `SCAN_PATH_UNREADABLE`, warning, exit 0 — whichever step meets the directory.
 *
 * And the other half, driven through the CLI: a ROOT the OS will not list is
 * not a degraded run but one that could not start — exit 2, the same ending
 * `vat resources validate`, `check`, `query` and `scan` give the same argument.
 * It used to be scanned anyway and end on the zero-files refusal at exit 1: one
 * outcome, two codes across verbs.
 */
describe.skipIf(CANNOT_DENY_READS)('vat audit of a plugin with a skill directory it cannot list', () => {
  let pluginTempDir: string;
  let pluginDir: string;
  let lockedSkillDir: string;

  beforeAll(() => {
    pluginTempDir = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-audit-plugin-unreadable-dir-'));
    pluginDir = safePath.join(pluginTempDir, 'plug');
    const write = writerUnder(pluginDir);
    write('.claude-plugin/plugin.json', '{"name":"plug","version":"1.0.0","description":"A plugin with one skill directory the scan cannot list."}\n');
    write('skills/good/SKILL.md', '---\nname: good\ndescription: A readable skill that must survive its siblings.\n---\n\n# Good\n');
    write('skills/lockeddir/SKILL.md', '---\nname: lockeddir\ndescription: A skill whose directory cannot be listed.\n---\n\n# Locked\n');
    lockedSkillDir = safePath.join(pluginDir, 'skills', 'lockeddir');
    fs.chmodSync(lockedSkillDir, UNREADABLE);
  });

  afterAll(() => {
    if (fs.existsSync(lockedSkillDir)) fs.chmodSync(lockedSkillDir, READABLE);
    fs.rmSync(pluginTempDir, { recursive: true, force: true });
  });

  it('files the refusal as SCAN_PATH_UNREADABLE on the plugin — never as PLUGIN_INVALID_JSON — and exits 0', () => {
    const result = runAuditCli(pluginDir);
    const report = parseYaml(result.stdout) as {
      status: string;
      summary: { errors: number; warnings: number };
      findings: Array<{ code: string; location?: string }>;
      data: { counts: Record<string, number>; files: Array<{ path: string }> };
    };
    const issues = report.findings;

    expect(result.status, result.stderr).toBe(0);
    expect(report.status).toBe('findings');
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBeGreaterThan(0);
    expect(issues.map((i) => i.code)).not.toContain('PLUGIN_INVALID_JSON');
    expect(distinct(issues.filter((i) => i.code === 'SCAN_PATH_UNREADABLE').map((i) => i.location))).toEqual(['skills/lockeddir']);
    // The readable sibling still scanned, and the refusal is not a scanned file.
    expect(report.data.files.some((f) => f.path.endsWith('skills/good/SKILL.md'))).toBe(true);
    expect(report.data.counts['pathsUnreadable']).toBe(0);
  });

  it('files it on the skill that searches it for unreferenced files, and on its plugin too', async () => {
    const inside = safePath.join(pluginDir, 'skills', 'good', 'sub');
    mkdirSyncReal(inside, { recursive: true });
    fs.chmodSync(inside, UNREADABLE);
    try {
      const results = await runAudit(pluginDir, { warnUnreferencedFiles: true });
      const holders = results.flatMap(r => r.issues.filter(i => i.location === 'skills/good/sub').map(({ code }) => `${r.type} ${code}`));
      expect(distinct(holders)).toEqual(['claude-plugin SCAN_PATH_UNREADABLE', 'agent-skill SCAN_PATH_UNREADABLE']);
    } finally {
      fs.chmodSync(inside, READABLE);
      fs.rmSync(inside, { recursive: true, force: true });
    }
  });

  it('a root the OS will not list could not be audited at all: exit 2, the invocation\'s ending', () => {
    const result = runAuditCli(lockedSkillDir);
    const report = parseYaml(result.stdout) as { status: string; error?: { code: string; message: string } };

    expect(result.status, result.stderr).toBe(2);
    expect(report.status).toBe('error');
    expect(report.error?.code).toBe('INPUT_UNREADABLE');
    expect(report.error?.message).toContain('(EACCES)');
  });
});
