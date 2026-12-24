/**
 * Tests for Language Service utility functions
 */


import ts from 'typescript';
import { describe, it, expect } from 'vitest';

import {
  findNodeAtPosition,
  getMarkdownPathFromImport,
  getMarkdownPathFromExpression,
  findHeadingPosition,
} from '../../src/language-service/utils.js';

import { programOf } from './program-of.js';

/**
 * Helper to find markdown path in AST by visiting all nodes
 */
function findMarkdownPathInAST(
  sourceFile: ts.SourceFile,
  finder: (node: ts.Node) => string | null,
): string | null {
  let result: string | null = null;
  function visit(node: ts.Node): void {
    const path = finder(node);
    if (path) {
      result = path;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return result;
}

/**
 * Helper to create source file and find markdown path using a finder function
 */
function testMarkdownPathFinder(
  sourceCode: string,
  finder: (node: ts.Node) => string | null,
): string | null {
  const sourceFile = ts.createSourceFile('test.ts', sourceCode, ts.ScriptTarget.ES2024, true);
  return findMarkdownPathInAST(sourceFile, finder);
}

/** What `getMarkdownPathFromExpression` answers in a program of this one file. */
function expressionIn(sourceCode: string): { markdownPath: string; fragmentName: string } | null {
  const program = programOf('test.ts', sourceCode);
  const checker = program.getTypeChecker();
  let result: { markdownPath: string; fragmentName: string } | null = null;
  const visit = (node: ts.Node): void => {
    result = getMarkdownPathFromExpression(ts, node, checker) ?? result;
    ts.forEachChild(node, visit);
  };
  const sourceFile = program.getSourceFile('test.ts');
  if (sourceFile !== undefined) visit(sourceFile);
  return result;
}

describe('language-service utils', () => {
  describe('findNodeAtPosition', () => {
    it('should find node at cursor position', () => {
      const sourceCode = 'const x = 5;';
      const sourceFile = ts.createSourceFile('test.ts', sourceCode, ts.ScriptTarget.ES2024, true);

      // Position at 'x'
      const node = findNodeAtPosition(ts, sourceFile, 6);

      expect(node).toBeDefined();
      expect(node?.kind).toBe(ts.SyntaxKind.Identifier);
      expect((node as ts.Identifier).text).toBe('x');
    });

    it('should return undefined for invalid position', () => {
      const sourceCode = 'const x = 5;';
      const sourceFile = ts.createSourceFile('test.ts', sourceCode, ts.ScriptTarget.ES2024, true);

      const node = findNodeAtPosition(ts, sourceFile, 9999);

      expect(node).toBeUndefined();
    });

    it('should find deepest node at position', () => {
      const sourceCode = 'const obj = { prop: 123 };';
      const sourceFile = ts.createSourceFile('test.ts', sourceCode, ts.ScriptTarget.ES2024, true);

      // Position at '123'
      const node = findNodeAtPosition(ts, sourceFile, 20);

      expect(node).toBeDefined();
      expect(node?.kind).toBe(ts.SyntaxKind.NumericLiteral);
    });
  });

  describe('getMarkdownPathFromImport', () => {
    it('should extract path from import declaration', () => {
      const markdownPath = testMarkdownPathFinder(
        `import Core from './core.md';`,
        (node) => getMarkdownPathFromImport(ts, node),
      );

      expect(markdownPath).toBe('./core.md');
    });

    it('should return null for non-markdown imports', () => {
      const markdownPath = testMarkdownPathFinder(
        `import { something } from './module.ts';`,
        (node) => getMarkdownPathFromImport(ts, node),
      );

      expect(markdownPath).toBeNull();
    });

    it('should extract path from dynamic import', () => {
      const markdownPath = testMarkdownPathFinder(
        `const core = await import('./core.md');`,
        (node) => getMarkdownPathFromImport(ts, node),
      );

      expect(markdownPath).toBe('./core.md');
    });

    it('should return null for non-import nodes', () => {
      const markdownPath = testMarkdownPathFinder(
        `const x = 5;`,
        (node) => getMarkdownPathFromImport(ts, node),
      );

      expect(markdownPath).toBeNull();
    });
  });

  describe('getMarkdownPathFromExpression', () => {
    const answer = { markdownPath: './core.md', fragmentName: 'purposeDriven' };

    it.each([
      ['a default import', "import Core from './core.md'; Core.fragments.purposeDriven;", answer],
      ['a namespace import', "import * as Core from './core.md'; Core.fragments.purposeDriven;", answer],
      ['a named import', "import { core as Core } from './core.md'; Core.fragments.purposeDriven;", answer],
      ['a property that is no fragment', 'const obj = { prop: 123 }; obj.prop;', null],
      ['an import that is not markdown', "import Module from './module.ts'; Module.fragments.something;", null],
      ['a name that is no import', 'const Core = { fragments: { a: 1 } }; Core.fragments.a;', null],
      ['a parameter that hides an import', "import Core from './core.md'; (Core: any) => Core.fragments.other;", null],
      ['a name that stands for nothing', 'Core.fragments.other;', null],
    ])('answers %s', (_what, sourceCode, expected) => {
      expect(expressionIn(sourceCode)).toEqual(expected);
    });
  });

  describe('findHeadingPosition', () => {
    it('should find position of H2 heading', () => {
      const content = `# Main Title

## First Section
Content here

## Second Section
More content`;

      const position = findHeadingPosition(content, 'First Section');

      expect(position).not.toBeNull();
      expect(position?.line).toBe(2);
      expect(position?.character).toBe(0);
    });

    it('should return null for non-existent heading', () => {
      const content = `## First Section
Content here`;

      const position = findHeadingPosition(content, 'Non Existent');

      expect(position).toBeNull();
    });

    it('should handle headings with special characters', () => {
      const content = `## API v2.0
Content here`;

      const position = findHeadingPosition(content, 'API v2.0');

      expect(position).not.toBeNull();
      expect(position?.line).toBe(0);
    });

    it('should only match exact heading text', () => {
      const content = `## Similar Heading
## Similar Heading Extra
Content`;

      const position = findHeadingPosition(content, 'Similar Heading');

      expect(position).not.toBeNull();
      expect(position?.line).toBe(0);
    });
  });
});
