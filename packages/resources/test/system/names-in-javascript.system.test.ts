/**
 * Plain JavaScript, where TypeScript's binder goes ways of its own: each of them in programs that run beside a planted
 * global, and what is said of every name against ESLint's own scope analysis, in those programs and in files that ship.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { shippedFiles } from '../helpers/name-files.js';
import { SCRIPTS, scriptsOf } from '../helpers/name-scripts.js';
import { judged, seenIn } from '../helpers/names-run.js';
import { judgeScopes, nothingJudged } from '../helpers/names-scopes.js';

/** A little under how many uses in each are called hidden and run. */
const LEAST: Readonly<Record<keyof typeof SCRIPTS, number>> = {
  'bindVariableDeclarationOrBindingElement': 21, 'setCommonJsModuleIndicator and the exports': 6, 'bindThisPropertyAssignment and bindSpecialPropertyAssignment': 10, 'bindJSDoc': 4, 'bindFunctionDeclaration': 3,
};

describe.each(Object.entries(SCRIPTS))('what the binder does for JavaScript in %s', (branch, templates) => {
  const programs = scriptsOf(templates);

  it('has no name called hidden that reaches the global', () => {
    const { wrong, hidden, unrun } = judged(programs, seenIn);
    expect(wrong).toStrictEqual([]);
    expect(unrun).toStrictEqual([]);
    expect(hidden).toBeGreaterThan(LEAST[branch as keyof typeof SCRIPTS]);
  });

  it('changes no answer from what ESLint finds', () => {
    const sum = nothingJudged();
    for (const { text } of programs) judgeScopes(sum, text, text);
    expect(sum.faults).toStrictEqual([]);
  });

  it('is run through to every use', () => {
    expect(programs.filter((program) => seenIn(program).ran.filter(Boolean).length < program.text.split('/*U*/').length - 1).map(({ text }) => text)).toStrictEqual([]);
  });
});

describe('ESLint finds for each name what a map is told', () => {
  it.each([
    // The file `bin/eslint.js` declares one name by a `require` in two blocks.
    ['ESLint itself, CommonJS', () => {
      const root = safePath.join(createRequire(import.meta.url).resolve('eslint/package.json'), '..');
      return ['bin', 'lib'].flatMap((folder) => readdirSync(safePath.join(root, folder), { recursive: true, encoding: 'utf8' }).map((path) => safePath.join(root, folder, path)));
    }, 80_000],
    ['what this repository ships', shippedFiles, 10_000],
  ] as const)('in %s', (_what, files, least) => {
    const sum = nothingJudged();
    for (const path of files().filter((each) => /\.[cm]?js$/.test(each))) judgeScopes(sum, readFileSync(path, 'utf8'), path);
    expect(sum.faults).toStrictEqual([]);
    expect(sum.names).toBeGreaterThan(least);
  });
});
