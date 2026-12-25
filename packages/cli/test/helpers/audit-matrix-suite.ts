/**
 * The suites of the audit matrix (`audit-matrix.ts`). What an audit gets wrong today is recorded by its cause in
 * `fixtures/audit-matrix-known.yaml`, and each pair is held to its record exactly: a pair goes red when it is fixed, and
 * when it goes wrong in another way, which an expected failure would hide.
 */
import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { expect, vi } from 'vitest';
import { parse } from 'yaml';

import { auditShape, HOST, pairsOf, type ShapeName, SOUND } from './audit-matrix.js';

/** The shapes of each `audit-matrix-<n>of<all>` file, so that none is over the time a file may take. */
export const FILES: readonly (readonly ShapeName[])[] = [
  ['a plugin', 'a registry file', 'a skill no config declares', 'a directory Claude installs into'],
  ['a plugin with a linked skill', 'a plugin with a skill linked from outside the tree'],
  ['a marketplace with a linked plugin', 'a marketplace that holds a plugin, in a git repository'],
  ['a marketplace that holds a plugin, cloned', 'a skill a config declares', 'a marketplace one plugin of which links back', 'a marketplace two plugins of which link back'],
  ['a marketplace that holds a plugin', 'a marketplace that holds a plugin, with --compat', 'a plugin with a grouped skill'],
  ['a marketplace that is the plugin', 'a marketplace that is the plugin and a skill', 'a plugin that is a skill'],
  ['a plugin beside a marketplace of another', 'a marketplace beside a plugin it does not name', 'a marketplace whose plugin has no manifest', 'a plugin with a plugin in it'],
];

interface KnownWrong {
  readonly wrong: string;
  /** Each shape, and the places an audit of it starts from. */
  readonly at: Readonly<Record<string, readonly string[]>>;
  /** Each part, and what is wrong with it; nothing for a tree with no fault. */
  readonly faults: Readonly<Record<string, readonly string[]>>;
}

const faultsIn = ({ faults }: KnownWrong): string[] =>
  Object.entries(faults).flatMap(([part, harms]) => (harms.length === 0 ? [part] : harms.map((harm) => `${part} ${harm}`)));
const auditsIn = ({ at }: KnownWrong): [string, string][] => Object.entries(at).flatMap(([shape, places]) => places.map((from): [string, string] => [shape, from]));

/** Each recorded wrong as `shape | fault | place: wrong`. */
export function recorded(): string[] {
  const known = parse(readFileSync(safePath.join(import.meta.dirname, '../fixtures/audit-matrix-known.yaml'), 'utf8')) as { wrongs: KnownWrong[] }[];
  return known.flatMap(({ wrongs }) => wrongs).flatMap((entry) => {
    const faults = faultsIn(entry);
    return auditsIn(entry).flatMap(([shape, from]) => faults.map((fault) => `${shape} | ${fault} | ${from}: ${entry.wrong}`));
  });
}

const known = Map.groupBy(recorded(), (line) => line.split(' | ').slice(0, 2).join(' | '));
const inOrder = (lines: readonly string[]): string[] => lines.toSorted((a, b) => a.localeCompare(b));
const knownOf = (shape: ShapeName, fault: string): string[] => (known.get(`${shape} | ${fault}`) ?? []).map((line) => line.split(' | ').slice(2).join(' | '));

/** Plant `fault` in `shape`, audit it, and hold what is wrong to the record. What a sound tree has wrong is not said again. */
async function checkPair(shape: ShapeName, fault: string): Promise<void> {
  const always = new Set(fault === SOUND ? [] : knownOf(shape, SOUND));
  const scratch = tempDirTracker('audit-matrix-');
  try {
    const wrongs = await auditShape(shape, fault, () => scratch.create());
    expect(inOrder(wrongs.filter((wrong) => !always.has(wrong)))).toEqual(inOrder(knownOf(shape, fault)));
  } finally {
    vi.unstubAllEnvs();
    scratch.cleanupAll();
  }
}

/** The tests of file `number`, counted from 1: one for each shape and fault, to be skipped where this host cannot make the fault. */
export function testsOf(number: number): { readonly name: string; readonly skip: boolean; readonly run: () => Promise<void> }[] {
  const shapes = FILES[number - 1];
  if (shapes === undefined) throw new Error(`no shapes for file ${String(number)}`);
  return shapes.flatMap((shape) => pairsOf(shape).map(({ fault, needs }) => ({
    name: `an audit of ${shape} says what it should, but for what is recorded: ${fault}`,
    skip: !needs.every((need) => HOST[need]),
    run: () => checkPair(shape, fault),
  })));
}
