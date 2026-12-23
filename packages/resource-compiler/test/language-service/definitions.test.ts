/**
 * Go to a fragment's definition: where its heading is, in the text the fragments were read from.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { countersMoved, plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

import { enhanceDefinitions } from '../../src/language-service/definitions.js';
import { clearCache } from '../../src/language-service/markdown-cache.js';

const CODE = "import Core from './core.md';\nCore.fragments.second;\n";
const MARKDOWN = '---\ntitle: Core\n---\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n';

const suite = tempDirTracker('definitions-');
afterEach(() => {
  clearCache();
  suite.cleanupAll();
});

describe('enhanceDefinitions', () => {
  it("answers a fragment's heading in the file, frontmatter counted, reading the file once", async () => {
    const root = suite.create();
    plantFiles(root, { 'core.md': MARKDOWN });
    const fileName = safePath.join(root, 'index.ts');
    const program = { getSourceFile: () => ts.createSourceFile(fileName, CODE, ts.ScriptTarget.ES2024, true) };
    const info = { languageService: { getProgram: () => program, getDefinitionAtPosition: () => [] } };

    let answer: unknown;
    const moved = await countersMoved(['io.fs.reads'], () => {
      answer = enhanceDefinitions(ts, info, fileName, CODE.indexOf('.second'));
    });

    expect(answer).toMatchObject([
      { fileName: safePath.join(root, 'core.md'), name: 'Second', textSpan: { start: MARKDOWN.indexOf('## Second'), length: '## Second'.length } },
    ]);
    expect(moved).toEqual({ 'io.fs.reads': 1 });
  });

  it.each([
    ["an import's path", '/core.md'],
    ['a fragment', '.second'],
  ])("gives TypeScript's own answer for %s when the document is not found", (_what, at) => {
    const fileName = safePath.join(suite.create(), 'index.ts');
    const code = CODE.replace('./core.md', '@alias/core.md');
    const own = [{ fileName: 'core.md.d.ts' }];
    const program = { getSourceFile: () => ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2024, true) };
    const info = { languageService: { getProgram: () => program, getDefinitionAtPosition: () => own } };
    expect(enhanceDefinitions(ts, info, fileName, code.indexOf(at))).toBe(own);
  });
});
