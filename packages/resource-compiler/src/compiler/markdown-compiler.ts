/**
 * Markdown compiler orchestrator - coordinates the compilation pipeline
 */

import { dirname, isAbsolute } from 'node:path';

import { relativeEscapesRoot, toForwardSlash, safePath } from '@vibe-agent-toolkit/utils';
import { expandFilePattern } from '@vibe-agent-toolkit/utils/expand';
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
  const { inputDir, outputDir, pattern = DEFAULT_PATTERN, verbose = false } = options;

  if (verbose) {
    console.log(`Compiling markdown resources from ${inputDir}`);
    console.log(`Pattern: ${pattern}`);
    console.log(`Output: ${outputDir}`);
  }

  const files = await expandFilePattern(pattern, { directory: inputDir, dotFiles: false, throughLink: true, unreadable: 'refuse' });

  if (verbose) {
    console.log(`Found ${files.length} markdown files`);
  }

  return files.map((file) => compileSingleFile(file, inputDir, outputDir, verbose));
}

/** The path of a file a pattern found, as the input directory was typed: an absolute pattern may find an absolute one. */
export function inputFile(inputDir: string, file: string): string {
  return isAbsolute(file) ? file : safePath.join(inputDir, file);
}

/**
 * Compile a single markdown file
 *
 * @param relativeFilePath - Path relative to inputDir, or absolute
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
  const sourcePath = inputFile(inputDir, relativeFilePath);

  try {
    // Such a file has no place in the output: joined, it would land beside it, over whatever is there.
    if (relativeEscapesRoot(toForwardSlash(relativeFilePath))) {
      throw new Error(`it is outside the input directory ${inputDir}, so it is not compiled`);
    }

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
