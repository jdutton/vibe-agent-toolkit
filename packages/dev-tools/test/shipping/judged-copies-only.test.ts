/** Each banned call, planted in a folder that ships and in one that does not, as this repository's own blocks apply the rule. */

import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { rule, SHIPPING_FILES, SHIPPING_FUNCTIONS } from '../../src/shipping/judged-copies-only.cjs';

const MARKETPLACE = 'packages/cli/src/commands/claude/marketplace/a.ts';
const COPIES = 'packages/cli/src/utils/marketplace-io.ts';
const LINTED = ['packages/agent-skills/src/a.ts', 'packages/cli/src/commands/claude/plugin/a.ts', 'packages/cli/src/commands/skills/a.ts', MARKETPLACE, COPIES];
const EXCLUDED = ['packages/agent-skills/src/skill-test/a.ts', 'packages/agent-skills/src/skill-source/a.ts', 'packages/cli/src/commands/claude/org/a.ts', 'packages/cli/src/commands/claude/plugin/install.ts', 'packages/cli/src/utils/a.ts'];

/** The rule's findings on `code` in `filename`, by message. */
function found(code: string, filename: string): (string | undefined)[] {
  const plugins = { ship: { rules: { it: rule } } };
  const allowing = (functions: readonly string[]): Linter.RulesRecord => ({ 'ship/it': ['error', { functions }] });
  return new Linter().verify(code, [
    { ...SHIPPING_FILES, plugins, rules: allowing([]) },
    ...Object.entries(SHIPPING_FUNCTIONS).map(([file, functions]) => ({ files: [file], rules: allowing(functions) })),
  ], { filename }).filter(({ ruleId }) => ruleId === 'ship/it').map(({ messageId }) => messageId);
}

const WRITES: Readonly<Record<string, string>> = {
  'a text write': "writeFile('a', 'b');",
  'a write under a root': "writeFileUnder('a', 'b', 'c');",
  'an outside write': "outside.writeFileSync('why', 'a', 'b');",
  'a file copy': "copyRegularFile('a', 'b', 'c');",
  'a tree copy': "async () => { await copyTree('a', 'b'); };",
  'a tree copied into a marketplace': "copyTreeIntoMarketplace('a', 'b');",
  'an archive': "zipOfDirectory('a');",
  'a link': "createSymlink('a', 'b');",
  'one handed on': "each(copyRegularFile);",
  'one imported under another name': "import { copyTree as move } from 'x';",
  'one taken under another name': "const { zipOfDirectory: pack } = await import('x');",
};

describe('ship/judged-copies-only', () => {
  it.each(Object.entries(WRITES))('reports %s where VAT ships, and nowhere else', (_what, code) => {
    expect(LINTED.map((file) => found(code, file))).toEqual(LINTED.map(() => ['write']));
    expect(EXCLUDED.flatMap((file) => found(code, file))).toEqual([]);
  });

  it('reports a tree plan filled by a copy', () => {
    const plan = (from: string): string => `planTreeChanges([{ op: 'replace', fill: { from: '${from}', source } }]);`;
    expect(LINTED.map((file) => found(plan('copy'), file))).toEqual(LINTED.map(() => ['plan']));
    expect([...LINTED.map((file) => found(plan('write'), file)), ...EXCLUDED.map((file) => found(plan('copy'), file))].flat()).toEqual([]);
  });

  it('reports a file read to be published, where a marketplace is published', () => {
    expect(LINTED.map((file) => found('readInputFile(path, absent);', file))).toEqual(LINTED.map((file) => (file === MARKETPLACE ? ['read'] : [])));
  });

  it('takes the write of a function that asks, by its name in its own file', () => {
    const code = (name: string): string => `async function ${name}() { await inside(() => copyRegularFile('a')); }`;
    expect([found(code('copyFileIntoMarketplace'), COPIES), found(code('another'), COPIES), found(code('copyFileIntoMarketplace'), MARKETPLACE)]).toEqual([[], ['write'], ['write']]);
  });

  it('says nothing of what neither writes nor renames', () => {
    expect(found("import { copyTree } from 'x'; import { a as b } from 'x'; const { c: d, readFile } = x; readFile('a'); f({ from: 'write' });", LINTED[0] ?? '')).toEqual([]);
  });
});
