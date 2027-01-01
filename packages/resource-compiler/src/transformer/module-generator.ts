/**
 * Module generator for converting markdown imports to const declarations
 * Replaces import statements with inline resource objects
 */

import { dirname } from 'node:path';

import { NON_BARE_SPECIFIER_RE } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';

import { documentsThatShip } from '../compiler/markdown-text.js';

import { resourceToAst, createConstDeclaration } from './ast-helpers.js';
import type { MarkdownImportInfo } from './import-detector.js';

/**
 * Generate a const declaration from a markdown import
 *
 * @param importInfo - Information about the markdown import
 * @param resolvedPath - Absolute path to the markdown file
 * @param containingFile - Absolute path of the file doing the import
 * @returns Variable statement node replacing the import
 * @throws When a link leads to a file that may not ship, or the file cannot be read
 *
 * @example
 * ```typescript
 * // Input: import * as Core from './core.md'
 * // Output: const Core = { meta: {...}, text: "...", fragments: {...} };
 * ```
 */
export function generateModuleReplacement(
  importInfo: MarkdownImportInfo,
  resolvedPath: string,
  containingFile: string,
): ts.VariableStatement {
  // Read and parse the markdown file
  const namedBy = NON_BARE_SPECIFIER_RE.test(importInfo.modulePath) ? 'config' : 'package';
  const [document] = documentsThatShip([resolvedPath], dirname(containingFile), namedBy, `Cannot compile the import of '${importInfo.modulePath}' in ${containingFile}: it`);
  if (document === undefined) throw new TypeError(`No document for ${resolvedPath}`);

  // Convert resource to AST
  const resourceAst = resourceToAst(document.read());

  // Create const declaration
  return createConstDeclaration(importInfo.identifier, resourceAst);
}

/**
 * Replace an import declaration with a const declaration
 *
 * @param node - The import declaration node to replace
 * @param replacement - The replacement variable statement
 * @returns The replacement node
 */
export function replaceImportWithConst(
  node: ts.ImportDeclaration,
  replacement: ts.VariableStatement,
): ts.VariableStatement {
  // Preserve any comments from the original import
  const leadingComments = ts.getLeadingCommentRanges(
    node.getSourceFile().getFullText(),
    node.getFullStart(),
  );

  if (leadingComments && leadingComments.length > 0) {
    // Comments are preserved through the source transformation
    return replacement;
  }

  return replacement;
}
