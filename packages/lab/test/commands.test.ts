/**
 * The command registry is a set of claims about vat's command line, and every
 * one of them is falsifiable against vat's own sources:
 *
 * - **The one exit each command commits to.** Every registered command commits
 *   to `0`, its exit on a clean subject; a subject with findings is measured by
 *   the caller committing to `1` for that command, never by a spec accepting
 *   two codes. No command ever commits to vat's system-error code `2`.
 * - **Which take a subject path.** `vat validate` and `vat verify` reject a
 *   positional path (exit 2) and scope themselves from the config at the working
 *   directory, which the harness sets to the subject. A `{subject}` token in
 *   either would make every repeat a usage error.
 * - **What a bare run measures.** `DEFAULT_MEASURED_COMMANDS` is a named
 *   selection from the registry, and its membership and order are what every
 *   already-stored report measured. Growing the registry must not disturb it.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MEASURED_COMMANDS,
  MEASURABLE_COMMAND_NAMES,
  MEASURABLE_COMMANDS,
  MEASURABLE_SEQUENCES,
  measurableCommand,
  measurableSequence,
  type MeasuredCommandSpec,
} from '../src/harness/commands.js';
import { SUBJECT_TOKEN } from '../src/harness/repeat.js';

/** The `vat claude context --all` sweep, by registry name. */
const CONTEXT_SWEEP = 'claude-context-all';

/** The single-path control arm for that sweep, by registry name. */
const CONTEXT_ONE = 'claude-context';

/** What a bare run measures, in this order. */
const DEFAULT_NAMES = ['resources-scan', 'resources-validate', 'audit'];

/** The commands spelled as a bare verb, because each rejects a positional path. */
const PATHLESS_NAMES = ['validate', 'build', 'verify'];

/**
 * Every command that takes its scope from the working directory.
 *
 * Wider than {@link PATHLESS_NAMES}: `claude-context-all` carries a `--all` flag
 * as well as its verb, so it is not spelled as the bare verb, but it takes no
 * subject positional either. A `{subject}` token in any of these would make
 * every repeat a usage error.
 */
/**
 * The commands exactly as CI runs them: cwd-scoped, no flags, committed to exit
 * 0 on a clean subject — so a findings exit fails the measurement.
 */
const CI_ARGV: Readonly<Record<string, readonly string[]>> = {
  'resources-validate-ci': ['resources', 'validate'],
  'resources-check-ci': ['resources', 'check'],
  'skills-validate-ci': ['skills', 'validate'],
  'validate-ci': ['validate'],
  'verify-ci': ['verify'],
};
const CI_NAMES = Object.keys(CI_ARGV);

const CWD_SCOPED_NAMES = [...PATHLESS_NAMES, CONTEXT_SWEEP, 'skills-build', ...CI_NAMES, 'resources-query-graph-count', 'resources-query-floor-count', 'resources-query-search-count', 'resources-query-marks-count', 'resources-query-env-reads-count'];

/** Every command handed the subject as a positional argument. */
const SUBJECT_NAMES = [
  ...DEFAULT_NAMES,
  CONTEXT_ONE,
  'resources-population',
  'resources-query',
  'resources-query-ts-graph',
  'resources-query-data',
  'inventory',
  'skills-validate',
  'skills-list',
];

/** The paired arms that make `vat claude context`'s cost separable. */
const CONTEXT_NAMES = [CONTEXT_SWEEP, CONTEXT_ONE];

/**
 * The registry's spec for a name, or a failure naming the name.
 *
 * Throwing rather than casting: a lookup that started returning `undefined`
 * should fail as a missing command, not as a confusing assertion on `undefined`.
 *
 * @param name - A registry key
 * @returns That command's spec
 * @throws {Error} when the registry does not know the name
 */
function specNamed(name: string): MeasuredCommandSpec {
  const spec = measurableCommand(name);
  if (spec === undefined) throw new Error(`the registry has no command named '${name}'`);
  return spec;
}

describe('MEASURABLE_COMMANDS', () => {
  /** The verbs that report findings by exit: 0 clean, 1 with findings — both a completed run. */
  const GATES = new Set([
    'resources-validate',
    'audit',
    'validate',
    'verify',
    'skills-validate',
    'resources-validate-ci',
    'resources-check-ci',
    'skills-validate-ci',
    'validate-ci',
    'verify-ci',
  ]);

  it.each(MEASURABLE_COMMAND_NAMES)('declares the exits %s completes with — observed, never 2', (name) => {
    expect(specNamed(name).exit).toEqual({ kind: 'observed', completed: GATES.has(name) ? [0, 1] : [0] });
  });

  it.each(PATHLESS_NAMES)('spells %s as the bare verb — it rejects a positional path', (name) => {
    expect(specNamed(name).args).toEqual([name]);
  });

  it.each(CWD_SCOPED_NAMES)('gives %s no subject token — it scopes from the cwd', (name) => {
    expect(specNamed(name).args).not.toContain(SUBJECT_TOKEN);
  });

  it.each(SUBJECT_NAMES)('gives %s the subject to operate on', (name) => {
    expect(specNamed(name).args).toContain(SUBJECT_TOKEN);
  });

  // The four lists above are hand-written, and until this pair of tests they
  // were also silently incomplete: `inventory` and `resources-population` were
  // in none of them, so both shipped with no assertion on their scoping or
  // their exit codes at all. Every `it.each` above iterates a list, so a
  // registry entry nobody adds to a list is not under-tested in a way anyone can
  // see — it is simply absent from every case. These two close that by making
  // the lists total: an entry added tomorrow without being classified reds here
  // rather than passing unmentioned.
  it('classifies every registered command as cwd-scoped or subject-taking, never both', () => {
    const scoped = new Set([...CWD_SCOPED_NAMES, ...SUBJECT_NAMES]);
    const both = CWD_SCOPED_NAMES.filter((name) => SUBJECT_NAMES.includes(name));

    expect(both).toEqual([]);
    expect(MEASURABLE_COMMAND_NAMES.filter((name) => !scoped.has(name))).toEqual([]);
  });

  it('answers to every name it lists, and to nothing else', () => {
    expect(MEASURABLE_COMMAND_NAMES).toEqual(Object.keys(MEASURABLE_COMMANDS));
    expect(measurableCommand('nonesuch')).toBeUndefined();
    // A name from Object.prototype must not resolve to a spec — the lookup is a
    // registry, not a property probe.
    expect(measurableCommand('toString')).toBeUndefined();
  });
});

describe('the CI commands and sequences', () => {
  it.each(CI_NAMES)('spells %s exactly as CI types it', (name) => {
    expect(specNamed(name).args).toEqual(CI_ARGV[name]);
  });

  it('judges the population only on the CI verbs whose reader is wired (resources check, validate)', () => {
    expect(Object.fromEntries(CI_NAMES.map((name) => [name, specNamed(name).provenance]))).toEqual({
      'resources-validate-ci': 'none',
      'resources-check-ci': 'resources-check',
      'skills-validate-ci': 'none',
      'validate-ci': 'validate',
      'verify-ci': 'none',
    });
  });

  it('composes arms A, B and C from the CI commands, in CI order', () => {
    const names = (sequence: string): string[] => measurableSequence(sequence)?.steps.map((step) => step.name) ?? [];
    expect(names('ci-a')).toEqual(['resources-validate-ci', 'skills-validate-ci']);
    expect(names('ci-b')).toEqual(['resources-validate-ci', 'resources-check-ci', 'skills-validate-ci']);
    expect(names('ci-c')).toEqual(['validate-ci']);
    expect(measurableSequence('toString')).toBeUndefined();
  });

  it('agrees on `populates` for every entry naming the same vat verb', () => {
    // Whether a verb writes the projection is the verb's property, not its
    // argv spelling: `resources validate` populates whether or not CI typed it.
    const verbOf = (args: readonly string[]): string => {
      const end = args.findIndex((arg) => arg.startsWith('-') || arg.startsWith('{'));
      return (end === -1 ? args : args.slice(0, end)).join(' ');
    };
    const byVerb = new Map<string, Set<boolean>>();
    for (const spec of Object.values(MEASURABLE_COMMANDS)) {
      const verb = verbOf(spec.args);
      byVerb.set(verb, (byVerb.get(verb) ?? new Set()).add(spec.populates));
    }
    const disagreeing = [...byVerb].filter(([, values]) => values.size > 1).map(([verb]) => verb);
    expect(disagreeing).toEqual([]);
    // Not vacuous: the CI and non-CI spellings of these verbs both exist.
    expect([...byVerb.keys()]).toEqual(expect.arrayContaining(['resources validate', 'validate', 'skills validate']));
  });

  it('asserts the cold rule after the first step of every CI sequence', () => {
    for (const sequence of Object.values(MEASURABLE_SEQUENCES)) {
      expect(sequence.steps[0]?.populates, sequence.name).toBe(true);
    }
  });
});

describe('DEFAULT_MEASURED_COMMANDS', () => {
  it('is exactly the three corpus-enumerating verbs, in this order', () => {
    // Pinned rather than derived: changing membership or order changes what
    // every stored report is understood to have measured.
    expect(DEFAULT_MEASURED_COMMANDS.map((spec) => spec.name)).toEqual(DEFAULT_NAMES);
  });

  it('holds the very specs the registry holds, not copies of them', () => {
    // Identity, so a future edit cannot leave the registry and the default set
    // saying different things about the same command's accepted exit codes.
    expect(DEFAULT_MEASURED_COMMANDS[1]).toBe(MEASURABLE_COMMANDS['resources-validate']);
  });

  it('admits nothing the registry adds beyond those three', () => {
    // Derived rather than a second hand-written list, so a registry entry added
    // tomorrow is checked by this the day it lands.
    const members = new Set(DEFAULT_MEASURED_COMMANDS.map((spec) => spec.name));
    const extras = MEASURABLE_COMMAND_NAMES.filter((name) => !DEFAULT_NAMES.includes(name));

    expect(extras.filter((name) => members.has(name))).toEqual([]);
  });
});

describe('the vat claude context arms', () => {
  it('registers both, so the sweep and its single-path control are measurable', () => {
    expect(Object.keys(MEASURABLE_COMMANDS)).toEqual(expect.arrayContaining(CONTEXT_NAMES));
    expect(MEASURABLE_COMMAND_NAMES).toEqual(expect.arrayContaining(CONTEXT_NAMES));
    for (const name of CONTEXT_NAMES) expect(specNamed(name).name).toBe(name);
  });

  it('sweeps with --all and nothing else — --all takes no subject positional', () => {
    expect(specNamed(CONTEXT_SWEEP).args).toEqual(['claude', 'context', '--all']);
  });

  it('gives the control arm exactly one subject path', () => {
    expect(specNamed(CONTEXT_ONE).args).toEqual(['claude', 'context', SUBJECT_TOKEN]);
  });

});
