/**
 * No command and no transform puts the text of a file git ignores, or of one outside the project, into what it writes or
 * says because a link led to it. What a link may lead to is the judge's to say (`whetherShips`); these ask that each asks it.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { generateTypes } from '../../src/cli/generate-types-command.js';
import { compileMarkdownResources } from '../../src/compiler/markdown-compiler.js';
import { createTransformer } from '../../src/transformer/transformer.js';

const capability = symlinkCapability();
const SECRET = 'made-up-secret';
/** Its frontmatter's value is in a declaration, its text in a module. */
const PRIVATE = `---\n${SECRET}: 1\n---\n# ${SECRET}\n`;
const scratch = tempDirTracker('private-documents-');
let root: string;
const at = (...names: string[]): string => safePath.join(root, 'project', ...names);

/** Where each link is, and what it says. */
const LINKS: Readonly<Record<string, string>> = {
  'in/ignored.md': '../hidden/h.md',
  'in/outside.md': '../../elsewhere/o.md',
  'in/folder': '../hidden',
  'in/open.md': '../docs/open.md',
  'linked-in': 'hidden',
  'node_modules/stored': '.store/stored',
};

beforeAll(() => {
  root = scratch.create();
  plantFiles(at(), {
    '.gitignore': 'hidden/\nnode_modules/\n', 'hidden/h.md': PRIVATE, 'docs/open.md': '# open-text', 'in/plain.md': '# plain-text',
    'node_modules/prompts/core.md': '# installed-text', 'node_modules/.store/stored/core.md': PRIVATE,
  });
  plantFiles(root, { 'elsewhere/o.md': PRIVATE });
  if (capability !== null) for (const [link, target] of Object.entries(LINKS)) createSymlink(capability, target, at(link), target.endsWith('.md') ? 'file' : 'dir');
  runGitOrThrow(['init', '--quiet'], { cwd: at() });
  runGitOrThrow(['add', '.'], { cwd: at() });
});
afterAll(scratch.cleanupAll);

/** All the text under `folder`. */
const textUnder = (folder: string): string => (existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }) : [])
  .filter((entry) => entry.isFile()).map(({ parentPath, name }) => readFileSync(safePath.join(parentPath, name), 'utf8')).join('\n');

interface Taken { readonly sourcePath: string; readonly success: boolean; readonly error?: string }
/** Each command, and the text it wrote. */
const COMMANDS: Readonly<Record<string, (input: string, pattern: string) => Promise<{ results: readonly Taken[]; wrote: string }>>> = {
  compile: async (input, pattern) => {
    const results = await compileMarkdownResources({ inputDir: at(input), outputDir: at('out'), pattern });
    return { results, wrote: textUnder(at('out')) };
  },
  'generate-types': async (input, pattern) => {
    const results = await generateTypes(at(input), pattern, false);
    const declarations = results.map(({ declarationPath }) => declarationPath).filter((path) => existsSync(path));
    const wrote = declarations.map((path) => readFileSync(path, 'utf8')).join('\n');
    for (const path of declarations) rmSync(path);
    return { results, wrote };
  },
};

describe.skipIf(capability === null).each(Object.keys(COMMANDS))('%s', (command) => {
  beforeEach(() => { rmSync(at('out'), { recursive: true, force: true }); });
  const run = async (input: string, pattern: string): Promise<{ results: readonly Taken[]; wrote: string }> => {
    const ran = await COMMANDS[command]?.(input, pattern);
    if (ran === undefined) throw new Error(`No command ${command}`);
    return ran;
  };

  it('fails each document whose link leads to a private file, saying what to do, and takes the others', async () => {
    const { results, wrote } = await run('in', '{*.md,folder/*.md}');
    const errors = Object.fromEntries(results.map(({ sourcePath, error }) => [safePath.relative(at('in'), sourcePath), error]));
    expect(errors).toEqual({
      'plain.md': undefined,
      'open.md': undefined,
      'ignored.md': expect.stringMatching(/^it is reached by a symbolic link that leads to hidden\/h\.md, a file git ignores, so it does not ship\. Have your build put the file itself where the link is/) as unknown,
      'folder/h.md': expect.stringContaining('leads to hidden/h.md, a file git ignores') as unknown,
      'outside.md': expect.stringMatching(/^it is reached by a symbolic link that leads outside the project, so it does not ship\. /) as unknown,
    });
    expect(wrote).not.toContain(SECRET);
    expect(JSON.stringify(results)).not.toContain(SECRET);
  });

  it('fails a document in an input folder that is itself a link to an ignored folder', async () => {
    const { results, wrote } = await run('linked-in', '*.md');
    expect(results).toMatchObject([{ success: false, error: expect.stringContaining('a file git ignores') as unknown }]);
    expect(wrote).not.toContain(SECRET);
  });

  it('takes an ignored document that no link leads to: its folder is the one it was given', async () => {
    expect((await run('hidden', '*.md')).results).toMatchObject([{ success: true }]);
  });
});

describe.skipIf(capability === null)('the transformer', () => {
  const transformed = (specifier: string): string => {
    const source = ts.createSourceFile(at('in', 'index.ts'), `import * as Text from '${specifier}';`, ts.ScriptTarget.ES2024, true);
    const [result] = ts.transform(source, [createTransformer()]).transformed;
    return result === undefined ? '' : ts.createPrinter().printFile(result);
  };

  it.each([
    ['a link to an ignored file', './ignored.md', 'hidden/h.md, a file git ignores'],
    ['a link out of the project', './outside.md', 'outside the project'],
    ['a package that is a link into an ignored folder', 'stored/core.md', 'node_modules/.store/stored/core.md, a file git ignores'],
  ])('ends the build on an import through %s, naming it', (_what, specifier, why) => {
    let said = '';
    try { said = transformed(specifier); } catch (error) { said = (error as Error).message; }
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`Cannot compile the import of '${specifier}' in ${at('in', 'index.ts')}: it is reached by a symbolic link that leads`);
    expect(said).toContain(why);
  });

  it.each([['./open.md', 'open-text'], ['prompts/core.md', 'installed-text']])('takes %s: a link to a tracked file, and an installed package that is no link', (specifier, text) => {
    expect(transformed(specifier)).toContain(text);
  });
});
