/**
 * Tests for TypeScript transformer
 */


import { safePath } from '@vibe-agent-toolkit/utils';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import ts from 'typescript';
import { describe, it, expect, vi } from 'vitest';

import { createTransformer } from '../../src/transformer/transformer.js';

const FIXTURES_DIR = safePath.join(import.meta.dirname, '../transformer-fixtures');
const IMPORT_SAMPLE_CODE = `import * as Sample from './sample.md';`;
const TEST_TS_FILE = 'test.ts';
const CONST_SAMPLE = 'const Sample';

/**
 * Helper to transform TypeScript code
 */
function transformCode(sourceCode: string, fileName: string): string {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceCode,
    ts.ScriptTarget.ES2024,
    true,
    ts.ScriptKind.TS,
  );

  const transformer = createTransformer(undefined, {
    verbose: false,
  });

  const result = ts.transform(sourceFile, [transformer]);
  const transformedSourceFile = result.transformed[0];

  if (!transformedSourceFile) {
    throw new Error('Transformation failed');
  }

  const printer = ts.createPrinter();
  return printer.printFile(transformedSourceFile);
}

describe('createTransformer', () => {
  it('leaves a type-only import as written and says nothing of one that is not there', () => {
    const told = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = "import type Gone from './gone.md';";
    expect(transformCode(code, safePath.join(FIXTURES_DIR, TEST_TS_FILE)).trim()).toBe(code);
    expect(told).not.toHaveBeenCalled();
    told.mockRestore();
  });

  it('leaves an import as written, and says nothing, when its package maps the path to a module', () => {
    const scratch = tempDirTracker('transformer-');
    const told = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const root = scratch.create();
      const code = 'import * as Core from "prompts/core.md";';
      plantFiles(root, { 'node_modules/prompts/package.json': '{"exports":{"./core.md":"./dist/core.md.js"}}', 'node_modules/prompts/dist/core.md.js': 'export const text = "# Core";' });
      expect(transformCode(code, safePath.join(root, 'index.ts')).trim()).toBe(code);
      expect(told).not.toHaveBeenCalled();
    } finally {
      told.mockRestore();
      scratch.cleanupAll();
    }
  });

  it('throws, naming it, on an import from a package whose package.json is broken', () => {
    const scratch = tempDirTracker('transformer-');
    try {
      const root = scratch.create();
      plantFiles(root, { 'node_modules/prompts/package.json': '{', 'node_modules/prompts/core.md': '# Core' });
      expect(() => transformCode("import * as Core from 'prompts/core.md';", safePath.join(root, 'index.ts'))).toThrow(`${root}/node_modules/prompts/package.json cannot be read`);
    } finally {
      scratch.cleanupAll();
    }
  });

  describe('namespace imports', () => {
    it('should transform namespace import to const declaration', () => {
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(IMPORT_SAMPLE_CODE, fileName);

      expect(result).toContain(CONST_SAMPLE);
      expect(result).not.toContain('import * as Sample');
      expect(result).toContain('meta');
      expect(result).toContain('text');
      expect(result).toContain('fragments');
    });

    it('should preserve identifier name', () => {
      const code = `import * as MyResource from './sample.md';`;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      expect(result).toContain('const MyResource');
      expect(result).not.toContain('const Sample');
    });
  });

  describe('default imports', () => {
    it('should transform default import to const declaration', () => {
      const code = `import Sample from './sample.md';`;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      expect(result).toContain(CONST_SAMPLE);
      expect(result).not.toContain('import Sample');
    });
  });

  describe('multiple imports', () => {
    it('should transform only .md imports', () => {
      const code = `
        import * as Sample from './sample.md';
        import { readFileSync } from 'node:fs';
        import * as Empty from './empty.md';
      `;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      // .md imports should be transformed
      expect(result).toContain(CONST_SAMPLE);
      expect(result).toContain('const Empty');

      // Regular imports should be preserved (printer uses single quotes)
      expect(result).toContain('readFileSync');
    });

    it('should handle files with no .md imports', () => {
      const code = `
        import { readFileSync } from 'node:fs';
        const x = 5;
      `;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      // Should be unchanged (printer uses single quotes)
      expect(result).toContain('readFileSync');
      expect(result).toContain('const x = 5');
    });
  });

  describe('content preservation', () => {
    it('should preserve code after imports', () => {
      const code = `
        import * as Sample from './sample.md';

        export function getTitle() {
          return Sample.meta.title;
        }
      `;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      expect(result).toContain('export function getTitle()');
      expect(result).toContain('return Sample.meta.title');
    });

    it('should preserve block comments', () => {
      const code = `
        // This is a comment
        import * as Sample from './sample.md';
        /* Block comment */
      `;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(code, fileName);

      // Block comments after code are preserved
      expect(result).toContain('Block comment');
    });
  });

  describe('error handling', () => {
    it('should handle non-existent .md file gracefully', () => {
      const code = `import * as Missing from './nonexistent.md';`;
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      // Should not throw, but should preserve original import
      const result = transformCode(code, fileName);

      // When file is not found, original import is preserved
      expect(result).toContain('import');
    });
  });

  describe('resource content', () => {
    it('should include frontmatter in transformed output', () => {
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(IMPORT_SAMPLE_CODE, fileName);

      expect(result).toContain('title');
      expect(result).toContain('Sample Resource');
      expect(result).toContain('version');
    });

    it('should include markdown content', () => {
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(IMPORT_SAMPLE_CODE, fileName);

      expect(result).toContain('This is a test markdown file');
    });

    it('should include fragments', () => {
      const fileName = safePath.join(FIXTURES_DIR, TEST_TS_FILE);

      const result = transformCode(IMPORT_SAMPLE_CODE, fileName);

      expect(result).toContain('introduction');
      expect(result).toContain('gettingStarted');
      expect(result).toContain('conclusion');
    });
  });
});

describe('transformer options', () => {
  it('names an import it cannot find, and the file it is in, without being asked for more', () => {
    const told = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const code = transformCode("import * as Core from 'prompts/core.md';", TEST_TS_FILE);
      expect(code).toContain('prompts/core.md');
      expect(told.mock.calls).toEqual([[`[markdown-transformer] Error: Cannot find markdown file: prompts/core.md (imported by ${TEST_TS_FILE})`]]);
    } finally {
      told.mockRestore();
    }
  });

  it('should support verbose mode', () => {
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `const x = 5;`,
      ts.ScriptTarget.ES2024,
      true,
      ts.ScriptKind.TS,
    );

    const transformer = createTransformer(undefined, {
      verbose: true,
    });

    // Should not throw even with verbose enabled
    const result = ts.transform(sourceFile, [transformer]);

    expect(result.transformed[0]).toBeDefined();
  });
});
