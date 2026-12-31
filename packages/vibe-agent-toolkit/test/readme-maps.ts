/** The code the README shows, as an adopter would copy it, so that none goes stale. */

import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';

const textOf = (path: string): string => readFileSync(resolveFromImportMeta(import.meta.url, path), 'utf8').replaceAll('\r\n', '\n');
export const README = textOf('../README.md');
/** The skill that shows the same example to an agent. */
const SKILL = textOf('../../vat-development-agents/resources/skills/vat-knowledge-resources.md');

/** The skill for a check over many files, with an example of its own. */
const CHECKS_SKILL = textOf('../../vat-development-agents/resources/skills/vat-repo-checks.md');

/** The path a block's first line gives it, in a comment. */
const pathOf = (code: string): string | undefined => /^(?:\/\/|#) (\S+\.\w+)\n/.exec(code)?.[1];
/** One fenced block: its text, the line that text starts on, and the line above the fence. */
export interface Fence { readonly language: string; readonly code: string; readonly line: number; readonly above: string }
export const fencesOf = (text: string): readonly Fence[] => [...text.matchAll(/^```(\w+)\n([\s\S]*?)^```/gm)].map(({ index, 1: language = '', 2: code = '' }) => {
  const before = text.slice(0, index).split('\n');
  return { language, code, line: before.length + 1, above: before.at(-2) ?? '' };
});
const blocksOf = (text: string): readonly string[] => fencesOf(text).map(({ code }) => code);
const filesOf = (text: string): Readonly<Record<string, string>> => Object.fromEntries(blocksOf(text).flatMap((code) => {
  const path = pathOf(code);
  return path === undefined ? [] : [[path, code]];
}));
/** The table of what each code asks, row by row. */
const codesOf = (text: string): readonly string[] => (text.split('| Code | What it asks of you |\n')[1]?.split('\n\n')[0] ?? '').split('\n');

/** Every block that defines a map and says no path, in the README's order. */
export const README_MAPS: readonly string[] = blocksOf(README).filter((code) => code.includes('defineMap({') && pathOf(code) === undefined);

/** The files of the README's worked example, by path. */
export const README_EXAMPLE: Readonly<Record<string, string>> = filesOf(README);
const inFolder = (folder: string): readonly string[] => Object.keys(README_EXAMPLE).filter((path) => dirname(path) === folder);
export const EXAMPLE_SERVICES = inFolder('services');
export const EXAMPLE_TESTS = inFolder('test');
/** All but the services: the map, the reduce, the config and the test, and the reduce that follows imports. */
export const EXAMPLE_PARTS = Object.fromEntries(Object.entries(README_EXAMPLE).filter(([path]) => !EXAMPLE_SERVICES.includes(path)));

/** The files of the skill's example, which shows no service, and the table of codes of each. */
export const SKILL_EXAMPLE: Readonly<Record<string, string>> = filesOf(SKILL);
/** The files of the example of the skill for checks: its map, its config and its test. */
export const CHECKS_EXAMPLE: Readonly<Record<string, string>> = filesOf(CHECKS_SKILL);
/** What each shows of a file's imports and of packages: the config of a rule that follows them, whose module says its path, the query of what is re-exported, and that of packages no map reads. */
const importsOf = (text: string): readonly string[] => ['FROM ts_import_targets', 'JOIN ts__routes', 'FROM workspace_packages'].map((sql) => blocksOf(text).find((code) => code.includes(sql)) ?? '');
export const TS_IMPORTS = { readme: importsOf(README), skill: importsOf(SKILL) };
/** The condition that leaves out of that rule what no compiler reads. */
export const WITHOUT_ASSETS = /`(WHERE \(specifier [^`]+)`/.exec(README)?.[1] ?? '';
/** The `tsconfig.json` that the README has modules checked by. */
export const TYPE_CHECK = blocksOf(README).find((code) => code.includes('allowImportingTsExtensions')) ?? '{}';
export const CODES = { readme: codesOf(README), skill: codesOf(SKILL) };
