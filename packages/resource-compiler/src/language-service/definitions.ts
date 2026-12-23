/**
 * Enhance go-to-definition for markdown imports and fragments
 */

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/explicit-module-boundary-types -- TypeScript Language Service plugin API requires any */

import { isMarkdownPath, resolveMarkdownPath } from '../transformer/path-resolver.js';

import {
  findNodeAtPosition,
  getMarkdownPathFromImport,
  getMarkdownPathFromExpression,
  resolveAndLoadMarkdown,
  findHeadingPosition,
} from './utils.js';

/**
 * Where the document or fragment at `position` is defined
 *
 * @returns The definition, and the text in the file being edited that leads there; undefined where there is no document
 *   to go to, and TypeScript's own answer stands
 */
export function markdownDefinition(
  ts: any,
  info: any,
  fileName: string,
  position: number,
): { definitions: any[]; textSpan: { start: number; length: number } } | undefined {
  try {
    const program = info.languageService.getProgram();
    const sourceFile = program?.getSourceFile(fileName);
    const node = sourceFile && findNodeAtPosition(ts, sourceFile, position);
    if (!node) return undefined;

    const definitions = definitionsOf(ts, info, node, program.getTypeChecker(), fileName);
    const start = node.getStart(sourceFile);
    return definitions && { definitions, textSpan: { start, length: node.getEnd() - start } };
  } catch (error) {
    info.project.projectService.logger.info(
      `markdown-import-plugin: Error enhancing definitions: ${String(error)}`,
    );
    return undefined;
  }
}

/** The definition of what `node` names: the path of a markdown import, or a fragment of one. */
function definitionsOf(ts: any, info: any, node: any, checker: any, fileName: string): any[] | undefined {
  const importPath = getMarkdownPathFromImport(ts, ts.isStringLiteral(node) ? node.parent : node);
  if (importPath) return createMarkdownFileDefinition(importPath, fileName);
  // The cursor is on the fragment's name, a part of the expression.
  const expression = getMarkdownPathFromExpression(ts, ts.isIdentifier(node) ? node.parent : node, checker);
  return expression ? createMarkdownFragmentDefinition(info, expression.markdownPath, expression.fragmentName, fileName) : undefined;
}

function createMarkdownFileDefinition(
  markdownPath: string,
  containingFile: string,
): any[] | undefined {
  const absolutePath = resolveMarkdownPath(markdownPath, containingFile);

  if (!absolutePath || !isMarkdownPath(absolutePath)) {
    return undefined;
  }

  return [
    {
      fileName: absolutePath,
      textSpan: { start: 0, length: 0 },
      kind: 1, // ts.ScriptElementKind.moduleElement
      name: 'Markdown Resource',
      containerKind: 0, // ts.ScriptElementKind.unknown
      containerName: '',
    },
  ];
}

function createMarkdownFragmentDefinition(
  info: any,
  markdownPath: string,
  fragmentName: string,
  containingFile: string,
): any[] | undefined {
  try {
    // Resolve markdown path and load resource
    const result = resolveAndLoadMarkdown(markdownPath, containingFile);
    if (!result) {
      return undefined;
    }

    const { absolutePath, resource } = result;

    // Find the fragment matching this property name
    const fragment = resource.fragments.find((f: any) => f.camelCase === fragmentName);
    if (!fragment) {
      return undefined;
    }

    // The text the fragments were read from, so the position is in the same version of the file
    const content = resource.source;
    const position = findHeadingPosition(content, fragment.heading);

    if (!position) {
      // If we can't find the heading, just jump to start of file
      return [
        {
          fileName: absolutePath,
          textSpan: { start: 0, length: 0 },
          kind: 7, // ts.ScriptElementKind.constElement
          name: fragment.heading,
          containerKind: 0,
          containerName: '',
        },
      ];
    }

    // Calculate character offset from line/character position
    const lines = content.split('\n');
    let offset = 0;
    for (let i = 0; i < position.line; i++) {
      const line = lines[i];
      if (line !== undefined) {
        offset += line.length + 1; // +1 for newline
      }
    }
    offset += position.character;

    return [
      {
        fileName: absolutePath,
        textSpan: { start: offset, length: fragment.heading.length + 3 }, // +3 for "## "
        kind: 7, // ts.ScriptElementKind.constElement
        name: fragment.heading,
        containerKind: 0,
        containerName: '',
      },
    ];
  } catch (error) {
    info.project.projectService.logger.info(
      `markdown-import-plugin: Error creating fragment definition: ${String(error)}`,
    );
    return undefined;
  }
}
