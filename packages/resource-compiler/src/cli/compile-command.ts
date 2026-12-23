/**
 * CLI compile command implementation
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import type { Command } from 'commander';

import { compileMarkdownResources } from '../compiler/markdown-compiler.js';

import { printCompilationSummary, exitWithResults } from './compile-utils.js';

export function registerCompileCommand(program: Command): void {
  program
    .command('compile')
    .description('Compile markdown resources to JavaScript and TypeScript')
    .argument('<input>', 'Input directory containing markdown files')
    .argument('<output>', 'Output directory for compiled files')
    .option('-p, --pattern <pattern>', 'Glob pattern for markdown files', '**/*.md')
    .option('-v, --verbose', 'Enable verbose logging', false)
    .action(async (input: string, output: string, options: { pattern: string; verbose: boolean }) => {
      try {
        const results = await compileMarkdownResources({
          inputDir: input,
          outputDir: output,
          pattern: options.pattern,
          verbose: options.verbose,
        });

        // Summary
        console.log('');
        console.log('Compilation complete:');
        printCompilationSummary(results);

        exitWithResults(results);
      } catch (error) {
        console.error('Compilation error:', error instanceof Error ? error.message : String(error));
        process.exit(ExitCode.ERROR);
      }
    });
}
