/**
 * Markdown compiler orchestrator - coordinates the compilation pipeline
 */

import { dirname } from 'node:path';

import { toForwardSlash, safePath } from '@vibe-agent-toolkit/utils';
import { expandFilePattern, filePatternReach, type UnreadablePathRuling } from '@vibe-agent-toolkit/utils/expand';
import { mkdirSyncReal, writeFileSync } from '@vibe-agent-toolkit/utils/io';

import { generateTypeScriptDeclarations } from './dts-generator.js';
import { generateJavaScript } from './javascript-generator.js';
import { toMarkdownResource } from './markdown-parser.js';
import { readMarkdownText } from './markdown-text.js';
import type { CompileOptions, CompileResult } from './types.js';

const DEFAULT_PATTERN = '**/*.md';

/**
 * Compile markdown resources to JavaScript and TypeScript declarations
 *
 * @param options - Compilation options
 * @returns Array of compilation results for each file
 *
 * @example
 * ```typescript
 * const results = await compileMarkdownResources({
 *   inputDir: './resources',
 *   outputDir: './dist/resources',
 *   pattern: '**\/*.md',
 *   verbose: true,
 * });
 *
 * for (const result of results) {
 *   if (result.success) {
 *     console.log(`✓ Compiled ${result.sourcePath}`);
 *   } else {
 *     console.error(`✗ Failed ${result.sourcePath}: ${result.error}`);
 *   }
 * }
 * ```
 */
export async function compileMarkdownResources(
  options: CompileOptions,
): Promise<CompileResult[]> {
  return compileFiles(await findMarkdownFiles(options, 'refuse'), options);
}

/**
 * The files a compile takes: what the pattern matches in the input directory.
 *
 * @param options - Compilation options
 * @param unreadable - What to do about a directory the pattern needs and the system will not show
 * @returns Paths relative to the input directory, forward-slashed and sorted
 */
export async function findMarkdownFiles(options: CompileOptions, unreadable: UnreadablePathRuling): Promise<string[]> {
  const { inputDir, outputDir, pattern = DEFAULT_PATTERN, verbose = false } = options;

  if (verbose) {
    console.log(`Compiling markdown resources from ${inputDir}`);
    console.log(`Pattern: ${pattern}`);
    console.log(`Output: ${outputDir}`);
  }

  const files = await expandFilePattern(pattern, { directory: inputDir, dotFiles: false, throughLink: true, unreadable });

  if (verbose) {
    console.log(`Found ${files.length} markdown files`);
  }

  return files;
}

/** Whether {@link findMarkdownFiles} could answer with the path, relative to the input directory, or one beneath it. */
export function markdownFilesReach({ inputDir, pattern = DEFAULT_PATTERN }: CompileOptions): (path: string) => boolean {
  return filePatternReach(pattern, { directory: inputDir, dotFiles: false });
}

/**
 * Compile the files named, whatever the pattern says.
 *
 * @param files - Paths relative to the input directory
 * @param options - Compilation options
 * @returns One result per file, in the order given
 */
export function compileFiles(files: readonly string[], options: CompileOptions): CompileResult[] {
  const { inputDir, outputDir, verbose = false } = options;
  return files.map((file) => compileSingleFile(file, inputDir, outputDir, verbose));
}

/**
 * Compile a single markdown file
 *
 * @param relativeFilePath - Path relative to inputDir
 * @param inputDir - Input directory
 * @param outputDir - Output directory
 * @param verbose - Enable verbose logging
 * @returns Compilation result
 */
function compileSingleFile(
  relativeFilePath: string,
  inputDir: string,
  outputDir: string,
  verbose: boolean,
): CompileResult {
  const sourcePath = safePath.join(inputDir, relativeFilePath);

  try {
    // Read markdown file
    const markdownContent = readMarkdownText(sourcePath);

    if (verbose) {
      console.log(`  Processing ${relativeFilePath}...`);
    }

    // Parse markdown
    const resource = toMarkdownResource(markdownContent);

    // Generate JavaScript code
    const jsCode = generateJavaScript(resource);

    // Generate TypeScript declarations
    const dtsCode = generateTypeScriptDeclarations(resource);

    // Calculate output paths (maintain directory structure)
    const fileBaseName = relativeFilePath.replace(/\.md$/i, '');

    const jsRelativePath = `${fileBaseName}.js`;
    const dtsRelativePath = `${fileBaseName}.d.ts`;

    const jsPath = safePath.join(outputDir, jsRelativePath);
    const dtsPath = safePath.join(outputDir, dtsRelativePath);

    // Ensure output directories exist
    const jsDir = dirname(jsPath);
    const dtsDir = dirname(dtsPath);

    mkdirSyncReal(jsDir, { recursive: true });
    if (jsDir !== dtsDir) {
      mkdirSyncReal(dtsDir, { recursive: true });
    }

    // Write output files
    writeFileSync(jsPath, jsCode);
    writeFileSync(dtsPath, dtsCode);

    if (verbose) {
      console.log(`    ✓ ${toForwardSlash(jsRelativePath)}`);
      console.log(`    ✓ ${toForwardSlash(dtsRelativePath)}`);
    }

    return {
      sourcePath,
      jsPath,
      dtsPath,
      success: true,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (verbose) {
      console.error(`    ✗ Failed to compile ${relativeFilePath}: ${errorMessage}`);
    }

    return {
      sourcePath,
      jsPath: '',
      dtsPath: '',
      success: false,
      error: errorMessage,
    };
  }
}
