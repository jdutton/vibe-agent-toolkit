/**
 * The parse policy's rule on a repeated option (`src/command-tree.ts`): commander keeps the last
 * value of an option given twice and says nothing, so `--check a --check b` would run only `b`.
 * The whole real tree is held to it in `integration/excess-arguments.integration.test.ts`.
 */

import { Command, CommanderError } from 'commander';
import { describe, expect, it } from 'vitest';

import { applyCommandTreePolicy } from '../src/command-tree.js';
import { collectRepeated } from '../src/utils/repeatable-option.js';

/** Parse `argv` against a fresh `vat run`: its options, or the error it ended on. */
function parse(argv: readonly string[]): { readonly options?: Record<string, unknown>; readonly error?: CommanderError } {
  const root = new Command('vat').configureOutput({ writeErr: () => {} });
  const run = new Command('run')
    .option('-c, --check <name>', 'one value')
    .option('--level [n]', 'an optional value')
    .option('--format <format>', 'defaulted', 'yaml')
    .option('--param <value>', 'repeatable', collectRepeated)
    .option('--debug', 'a switch')
    .action(() => {});
  root.addCommand(run);
  applyCommandTreePolicy(root);
  try {
    root.parse(['run', ...argv], { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return { error };
    throw error;
  }
  return { options: run.opts() };
}

describe('applyCommandTreePolicy on a repeated option', () => {
  it.each([
    ['--check <name>', ['--check', 'a', '--check', 'b']],
    ['--check <name>', ['--check=a', '-c', 'b']],
    ['--check <name>', ['--check', 'a', '--check', 'a']],
    ['--level [n]', ['--level', '--level', '2']],
    ['--format <format>', ['--format', 'json', '--format', 'yaml']],
  ])('refuses %s in %j, naming it', (flags, argv) => {
    const { error } = parse(argv);

    expect(error?.exitCode).not.toBe(0);
    expect(error?.message).toContain(flags);
    expect(error?.message).toContain('more than once');
  });

  it('accepts each option once, over a default', () => {
    expect(parse(['--check', 'a', '--level', '1', '--format', 'json']).options).toMatchObject({ check: 'a', level: '1', format: 'json' });
  });

  it('keeps every value of a repeatable option, and accepts a repeated switch', () => {
    expect(parse(['--param', 'a', '--param', 'b', '--debug', '--debug']).options).toMatchObject({ param: ['a', 'b'], debug: true });
  });
});
