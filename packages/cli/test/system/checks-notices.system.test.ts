/**
 * 🔑 A supervised checks child prints no operator notices; the process the operator invoked prints
 * each ONCE.
 *
 * The child reads the same config and keys the same store as the process that spawned it, and its
 * stderr is inherited — so before the rule every notice it printed was a second copy: an unknown
 * config key warned twice per run, the "not a git repository" store notice twice
 * under `vat validate`. Counted on a config-only root (no git), which is the one tree that earns
 * both notices, under every way the checks run: as `vat validate`'s phase, standalone (supervised),
 * and standalone in process (`--budget 0`).
 *
 * Each notice is also pinned to the process that prints it (`child-only-tag-stderr.mjs` tags the
 * child's lines): a count of one cannot tell a silenced child from a silenced supervisor. The store
 * notice is the CHILD's under a standalone `vat resources check` — that supervisor opens no store —
 * and the invoked process's everywhere else.
 */

import { spawnSync } from 'node:child_process';

import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { fs, safePath } from './test-common.js';
import { checksPhase, count, preload, type Run, TXT_ROWS, vat, writeConfig } from './test-helpers/checks-phase.js';

// ⛔ Disposal paths: every `vat` process (and its checks child) inherits the scratch TMPDIR.
const scratch = useScratchTmpdir('vat-scratch-checks-notices-');

/** The config loader's warning for a key VAT has no field for. */
const UNKNOWN_KEY = 'Ignoring the unknown key(s) and continuing';
/** The projection store's notice for a tree it cannot key. */
const UNKEYABLE = 'it is not a git repository, or git could not read it';
/** What `child-only-tag-stderr.mjs` prefixes each of the checks child's stderr writes with. */
const CHILD_TAG = '[checks child] ';

/** Which process printed the one line carrying `needle`: the checks child, or the invoked process. */
function printedBy(stderr: string, needle: string): 'child' | 'invoked' | 'nobody' {
  const line = stderr.split('\n').find((candidate) => candidate.includes(needle));
  if (line === undefined) return 'nobody';
  return line.startsWith(CHILD_TAG) ? 'child' : 'invoked';
}

/** A project root with a config carrying one unknown key, and no git — never committed, never `git init`ed. */
function configOnlyRoot(): string {
  const root = safePath.join(scratch(), 'config-only');
  fs.mkdirSync(safePath.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(safePath.join(root, 'docs', 'a.md'), '# Alpha\n', 'utf-8');
  writeConfig(root, [['quick', TXT_ROWS]], 'notAVatKey: 1\n');
  return root;
}

/**
 * Every way the checks run, and where its population origin is read: under `vat validate` it is
 * the checks phase's data — the positive control that the child ran, so a second copy of each
 * notice had somewhere to come from.
 */
const SURFACES: ReadonlyArray<readonly [string, readonly string[], (run: Run) => unknown, 'child' | 'invoked']> = [
  ['vat validate', ['validate'], (run) => checksPhase(run).data?.['population'], 'invoked'],
  ['vat resources check (supervised)', ['resources', 'check'], (run) => run.data['population'], 'child'],
  ['vat resources check --budget 0 (in process)', ['resources', 'check', '--budget', '0'], (run) => run.data['population'], 'invoked'],
];

describe('the checks child is silent; the invoked process prints each notice once', () => {
  it.each(SURFACES)('%s', (_surface, args, population, storeNoticeBy) => {
    const run = vat(configOnlyRoot(), args, { NODE_OPTIONS: preload('child-only-tag-stderr.mjs') });

    expect(population(run), run.stderr).toBe('derived');
    expect(count(run.stderr, UNKNOWN_KEY)).toBe(1);
    expect(count(run.stderr, UNKEYABLE)).toBe(1);
    expect(printedBy(run.stderr, UNKNOWN_KEY), run.stderr).toBe('invoked');
    expect(printedBy(run.stderr, UNKEYABLE), run.stderr).toBe(storeNoticeBy);
  });
});

/** A git root whose every file is gitignored: the population is empty, so the writer refuses the run. */
function emptyPopulationRoot(): string {
  const root = safePath.join(scratch(), 'all-ignored');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(safePath.join(root, '.gitignore'), '*\n', 'utf-8');
  writeConfig(root, [['quick', TXT_ROWS]]);
  spawnSync(gitExecutable(), ['init', '--quiet'], { cwd: root });
  return root;
}

/**
 * A finding prints ONCE across the parent/child boundary. The writer's run-integrity refusal is
 * the one finding a supervised child's own writer adds, so it is the one a parent reporting the
 * forwarded document would print a second time.
 */
describe('a finding prints once across the parent/child boundary', () => {
  it.each(SURFACES.filter(([, args]) => !args.includes('--budget')))('%s', (_surface, args) => {
    const run = vat(emptyPopulationRoot(), args);

    expect(run.findings.map((finding) => finding.code), run.stderr).toContain('RESOURCE_CHECK_BROKEN');
    const refusals = run.stderr.split('\n').filter((line) => line.endsWith('[RESOURCE_CHECK_BROKEN]'));
    expect(refusals.length, run.stderr).toBeGreaterThan(0);
    expect(refusals, run.stderr).toEqual([...new Set(refusals)]);
  });
});

/** What a run narrowed by `--check` says it left out. */
const NARROWED = 'This run was asked for ';

describe('a run narrowed by --check says a full run judges more, once, on stderr alone', () => {
  it.each(SURFACES.filter(([, args]) => args.includes('check')))('%s', (_surface, args) => {
    const root = configOnlyRoot();
    const tagged = { NODE_OPTIONS: preload('child-only-tag-stderr.mjs') };
    const narrowed = vat(root, [...args, '--check', 'quick', '--check=claude-rule-glob-inert', '--check=quick'], tagged);

    expect(narrowed.data['checksRun'], narrowed.stderr).toBe(2);
    expect(narrowed.stderr).toContain(`${NARROWED}quick, claude-rule-glob-inert alone.`);
    expect(count(narrowed.stderr, NARROWED)).toBe(1);
    expect(printedBy(narrowed.stderr, NARROWED), narrowed.stderr).toBe('invoked');
    expect(JSON.stringify(narrowed.document)).not.toContain(NARROWED);
    expect(count(vat(root, args, tagged).stderr, NARROWED)).toBe(0);
    // A refused name ran no check.
    expect(count(vat(root, [...args, '--check', 'quick', '--check', 'nope'], tagged).stderr, NARROWED)).toBe(0);
  });
});
