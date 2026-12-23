/**
 * Unit tests for generate-types command logic
 * Tests the core functionality without CLI process.exit calls
 */


import { existsSync, readFileSync, writeFileSync } from 'node:fs';


import { safePath } from '@vibe-agent-toolkit/utils';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

import { generateTypes } from '../../src/cli/generate-types-command.js';
import { createMultipleMarkdownFiles, refusedListing, verifyOperationResults } from '../test-file-helpers.js';

const suite = setupSyncTempDirSuite('gen-types-logic');
let inputDir: string;

describe('generate-types logic', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(() => {
    suite.beforeEach();
    inputDir = suite.getTempDir();
  });
  afterEach(suite.afterEach);

  describe('basic functionality', () => {
    it('should generate .md.d.ts for single markdown file', async () => {
      const mdContent = `---
title: Test Document
---

# Test

## Section One

Content here.`;

      const mdPath = safePath.join(inputDir, 'test.md');
      writeFileSync(mdPath, mdContent, 'utf-8');

      const results = await generateTypes(inputDir, '**/*.md', false);

      expect(results).toHaveLength(1);
      expect(results[0]?.success).toBe(true);

      const dtsPath = safePath.join(inputDir, 'test.md.d.ts');
      expect(existsSync(dtsPath)).toBe(true);

      const dtsContent = readFileSync(dtsPath, 'utf-8');
      expect(dtsContent).toContain('export interface Fragment');
      expect(dtsContent).toContain('export const meta:');
      expect(dtsContent).toContain('readonly title: string;');
      expect(dtsContent).toContain('export const text: string;');
      expect(dtsContent).toContain('export const fragments:');
      expect(dtsContent).toContain('readonly sectionOne: Fragment;');
    });

    it('should generate declarations for multiple markdown files', async () => {
      const files = ['doc1.md', 'doc2.md', 'doc3.md'];

      createMultipleMarkdownFiles(inputDir, files);

      const results = await generateTypes(inputDir, '**/*.md', false);

      expect(results).toHaveLength(3);
      expect(results.every((r) => r.success)).toBe(true);

      for (const file of files) {
        const dtsPath = safePath.join(inputDir, `${file}.d.ts`);
        expect(existsSync(dtsPath)).toBe(true);

        const dtsContent = readFileSync(dtsPath, 'utf-8');
        expect(dtsContent).toContain('export interface Fragment');
      }
    });

    it('answers absolute paths in a stable order', async () => {
      createMultipleMarkdownFiles(inputDir, ['b.md', 'a/z.md', 'a.md']);
      const results = await generateTypes(inputDir, '**/*.md', false);
      expect(results.map((result) => result.sourcePath)).toEqual(['a.md', 'a/z.md', 'b.md'].map((name) => safePath.join(inputDir, name)));
    });

    it('takes no dot name, and an input directory relative to the working one', async () => {
      createMultipleMarkdownFiles(inputDir, ['in/a.md', 'in/.b.md', 'in/.shut/c.md']);
      const results = await generateTypes(safePath.relative(process.cwd(), safePath.join(inputDir, 'in')), '**/*.md', false);
      expect(results.map((result) => result.sourcePath)).toEqual([safePath.join(inputDir, 'in/a.md')]);
      expect(existsSync(safePath.join(inputDir, 'in/a.md.d.ts'))).toBe(true);
    });

    it('should maintain directory structure', async () => {
      const files = [
        'root.md',
        'docs/guide.md',
        'docs/api/reference.md',
        'examples/basic.md',
      ];

      createMultipleMarkdownFiles(inputDir, files, (file) => `# ${file}\n\n## Content\n\nTest content`);

      const results = await generateTypes(inputDir, '**/*.md', false);

      expect(results).toHaveLength(4);
      expect(results.every((r) => r.success)).toBe(true);

      expect(existsSync(safePath.join(inputDir, 'root.md.d.ts'))).toBe(true);
      expect(existsSync(safePath.join(inputDir, 'docs/guide.md.d.ts'))).toBe(true);
      expect(existsSync(safePath.join(inputDir, 'docs/api/reference.md.d.ts'))).toBe(true);
      expect(existsSync(safePath.join(inputDir, 'examples/basic.md.d.ts'))).toBe(true);
    });
  });

  describe('error handling', () => {
    it('fails, naming the directory, when one cannot be read', async () => {
      createMultipleMarkdownFiles(inputDir, ['a.md', 'shut/b.md']);
      const shut = safePath.join(inputDir, 'shut');
      const session = refusedListing(inputDir, shut);
      try {
        await expect(generateTypes(inputDir, '**/*.md', false)).rejects.toThrow('EACCES');
      } finally {
        session.restore();
      }
      expect(existsSync(safePath.join(inputDir, 'a.md.d.ts'))).toBe(false);
    });

    it('should continue on individual file errors', async () => {
      writeFileSync(safePath.join(inputDir, 'valid.md'), '# Valid\n\n## Section\n\nContent', 'utf-8');
      writeFileSync(safePath.join(inputDir, 'broken.md'), '---\nbroken: [unclosed\n---\n\n## Test', 'utf-8');
      writeFileSync(safePath.join(inputDir, 'also-valid.md'), '# Also Valid\n\n## Section\n\nMore', 'utf-8');

      const results = await generateTypes(inputDir, '**/*.md', false);

      verifyOperationResults(results, 3, 2);

      expect(existsSync(safePath.join(inputDir, 'valid.md.d.ts'))).toBe(true);
      expect(existsSync(safePath.join(inputDir, 'also-valid.md.d.ts'))).toBe(true);
      expect(existsSync(safePath.join(inputDir, 'broken.md.d.ts'))).toBe(false);
    });
  });

  describe('declaration content', () => {
    it('should generate correct types for complex frontmatter', async () => {
      const mdContent = `---
title: "Test with quotes"
version: 1.0
enabled: true
tags: [one, two, three]
---

## Fragment One

Content`;

      writeFileSync(safePath.join(inputDir, 'complex.md'), mdContent, 'utf-8');

      await generateTypes(inputDir, '**/*.md', false);

      const dtsContent = readFileSync(safePath.join(inputDir, 'complex.md.d.ts'), 'utf-8');

      expect(dtsContent).toContain('readonly title: string;');
      expect(dtsContent).toContain('readonly version: number;');
      expect(dtsContent).toContain('readonly enabled: boolean;');
      expect(dtsContent).toContain('readonly tags: readonly string[];');
    });

    it('should handle markdown with no frontmatter', async () => {
      const mdContent = `# Simple Document

## Section

Content without frontmatter.`;

      writeFileSync(safePath.join(inputDir, 'simple.md'), mdContent, 'utf-8');

      await generateTypes(inputDir, '**/*.md', false);

      const dtsContent = readFileSync(safePath.join(inputDir, 'simple.md.d.ts'), 'utf-8');

      expect(dtsContent).toContain('export const meta: {}');
      expect(dtsContent).toContain('readonly section: Fragment;');
    });

    it('should handle markdown with no fragments', async () => {
      const mdContent = `---
title: No Fragments
---

# Just Content

No H2 headings here.`;

      writeFileSync(safePath.join(inputDir, 'no-fragments.md'), mdContent, 'utf-8');

      await generateTypes(inputDir, '**/*.md', false);

      const dtsContent = readFileSync(safePath.join(inputDir, 'no-fragments.md.d.ts'), 'utf-8');

      expect(dtsContent).toContain('export const fragments: {}');
      expect(dtsContent).toContain('export type FragmentName = never;');
    });
  });
});
