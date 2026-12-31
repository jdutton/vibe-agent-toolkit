/**
 * What VAT has TypeScript read before any file uses each regular expression of its scanner and its parser as often as
 * the engine compiles it. It fails when an upgrade adds one there, or the script no longer reaches one. It does not see
 * one that they reach in another of TypeScript's sources: today only the one that words an error, which is named here.
 */

import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript, useExpressions } from '../src/vendored-typescript.js';

const typescript = await loadVendoredTypeScript();

/** `formatStringFromArgs`, in TypeScript's utilities. What it reads is TypeScript's own English. */
const WORDS_AN_ERROR = String.raw`\{(\d+)\}`;

/** The regular expressions written in one of the sources the vendored file joins. */
function writtenIn(bundle: string, source: string): string[] {
  const start = bundle.indexOf(`\n// src/compiler/${source}\n`);
  const tree = typescript.createSourceFile('a.js', bundle.slice(start, bundle.indexOf('\n// src/', start + 1)), typescript.ScriptTarget.Latest);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (typescript.isRegularExpressionLiteral(node)) found.push(node.text.slice(1, node.text.lastIndexOf('/')));
    if (typescript.isNewExpression(node) && node.expression.getText(tree) === 'RegExp') found.push('made');
    typescript.forEachChild(node, visit);
  };
  visit(tree);
  if (start === -1 || found.length === 0) throw new Error(`${source} is not found, or has no expression`);
  return found;
}

/** Counts each expression's uses on text of one byte a character, and on wider text. */
function countUses(): ReadonlyMap<string, { narrow: number; wide: number }> {
  const uses = new Map<string, { narrow: number; wide: number }>();
  const { exec } = RegExp.prototype;
  vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, text: string) {
    const counted = uses.get(this.source) ?? { narrow: 0, wide: 0 };
    counted[text.includes('\u65E5') ? 'wide' : 'narrow'] += 1;
    uses.set(this.source, counted);
    return exec.call(this, text);
  });
  return uses;
}

describe('useExpressions', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('uses each one twice or more on text of either width', () => {
    const bundle = readFileSync(new URL('../src/vendor/typescript.cjs', import.meta.url), 'utf8');
    const written = [...writtenIn(bundle, 'scanner.ts'), ...writtenIn(bundle, 'parser.ts')];
    const uses = countUses();
    useExpressions(typescript);
    vi.restoreAllMocks();

    const scarce = (source: string): boolean => { const { narrow, wide } = uses.get(source) ?? { narrow: 0, wide: 0 }; return narrow < 2 || wide < 2; };
    // The one place that makes an expression makes one for each argument of a `///` line.
    const made = [...uses.keys()].filter((source) => source.startsWith(String.raw`(\s`));
    expect(written.filter((source) => source === 'made')).toHaveLength(1);
    expect(made).toHaveLength(7);
    expect([...written.filter((source) => source !== 'made'), ...made].filter((source) => scarce(source))).toEqual([]);
    expect(uses.get(WORDS_AN_ERROR)?.narrow).toBeGreaterThanOrEqual(2);
  });
});
