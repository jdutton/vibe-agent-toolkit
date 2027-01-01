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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
interface Ran { readonly results: readonly Taken[]; readonly wrote: string }
/** Each command, given an absolute input folder, and the text it wrote. */
const COMMANDS: Readonly<Record<string, (input: string, pattern: string) => Promise<Ran>>> = {
  compile: async (input, pattern) => {
    const results = await compileMarkdownResources({ inputDir: input, outputDir: at('out'), pattern });
    return { results, wrote: textUnder(at('out')) };
  },
  'generate-types': async (input, pattern) => {
    const results = await generateTypes(input, pattern, false);
    const declarations = results.map(({ declarationPath }) => declarationPath).filter((path) => existsSync(path));
    const wrote = declarations.map((path) => readFileSync(path, 'utf8')).join('\n');
    for (const path of declarations) rmSync(path);
    return { results, wrote };
  },
};

/** An import of `specifier` in a module of `folder`, compiled. */
function transformed(folder: string, specifier: string): string {
  const source = ts.createSourceFile(safePath.join(folder, 'index.ts'), `import * as Text from '${specifier}';`, ts.ScriptTarget.ES2024, true);
  const [result] = ts.transform(source, [createTransformer()]).transformed;
  return result === undefined ? '' : ts.createPrinter().printFile(result);
}

const ranBy = async (command: string, input: string, pattern: string): Promise<Ran> => {
  rmSync(at('out'), { recursive: true, force: true });
  const ran = await COMMANDS[command]?.(input, pattern);
  if (ran === undefined) throw new Error(`No command ${command}`);
  return ran;
};

describe.skipIf(capability === null).each(Object.keys(COMMANDS))('%s', (command) => {
  const run = (input: string, pattern: string): Promise<Ran> => ranBy(command, at(input), pattern);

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
  it.each([
    ['a link to an ignored file', './ignored.md', 'hidden/h.md, a file git ignores, so it does not ship. Name `hidden/h.md` itself.'],
    ['a link out of the project', './outside.md', 'outside the project'],
    ['a package that is a link into an ignored folder', 'stored/core.md', 'node_modules/.store/stored/core.md, a file git ignores, so it does not ship. Have your build copy the file into the project, and name the copy instead of the link.'],
  ])('ends the build on an import through %s, naming it', (_what, specifier, why) => {
    let said = '';
    try { said = transformed(at('in'), specifier); } catch (error) { said = (error as Error).message; }
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`Cannot compile the import of '${specifier}' in ${at('in', 'index.ts')}: it is reached by a symbolic link that leads`);
    expect(said).toContain(why);
  });

  it.each([['./open.md', 'open-text'], ['prompts/core.md', 'installed-text']])('takes %s: a link to a tracked file, and an installed package that is no link', (specifier, text) => {
    expect(transformed(at('in'), specifier)).toContain(text);
  });
});

// The link leads to a folder that is, or looks like, a project of its own.
describe.skipIf(capability === null).each([['without', ''], ['with', 'vibe-agent-toolkit.config.yaml']])('in a repository %s a VAT config', (_which, config) => {
  let project = '';
  beforeAll(() => {
    const home = safePath.join(root, `repository${config}`);
    project = safePath.join(home, 'project');
    const folder = { 'o.md': PRIVATE, 'deep/o.md': PRIVATE };
    plantFiles(project, { '.gitignore': 'hidden/\n', 'own.md': '# open-text', ...(config !== '' && { [config]: '' }) });
    plantFiles(safePath.join(home, 'other'), folder);
    plantFiles(safePath.join(home, 'configured'), { ...folder, 'vibe-agent-toolkit.config.yaml': '' });
    plantFiles(safePath.join(project, 'hidden/repo'), folder);
    for (const cwd of [project, safePath.join(home, 'other'), safePath.join(project, 'hidden/repo')]) runGitOrThrow(['init', '--quiet'], { cwd });
    if (capability === null) return;
    for (const [link, target] of [['other', '../other'], ['configured', '../configured'], ['nested', 'hidden/repo']] as const) createSymlink(capability, target, safePath.join(project, link), 'dir');
    createSymlink(capability, project, safePath.join(home, 'opened'), 'dir');
  });

  const PRIVATE_INPUTS = ['other', 'other/deep', 'configured', 'nested'];
  it.each(Object.keys(COMMANDS).flatMap((command) => PRIVATE_INPUTS.map((input) => [command, input] as const)))('%s takes nothing from %s, which a link leads to', async (command, input) => {
    const { results, wrote } = await ranBy(command, safePath.join(project, input), '*.md');
    expect(results).toMatchObject([{ success: false, error: expect.stringContaining('it is reached by a symbolic link') as unknown }]);
    expect(wrote).not.toContain(SECRET);
  });

  it.each(PRIVATE_INPUTS)('the transformer takes nothing by an import in %s', (input) => {
    expect(() => transformed(safePath.join(project, input), './o.md')).toThrow('it is reached by a symbolic link');
  });

  it('what is in the project compiles, whatever link it was opened through', async () => {
    const opened = safePath.join(project, '../opened');
    expect((await ranBy('compile', opened, '*.md')).results).toMatchObject([{ success: true }]);
    expect(transformed(opened, './own.md')).toContain('open-text');
  });
});

const CONFIG = 'vibe-agent-toolkit.config.yaml';
/** pnpm keeps settings in this file too: with no `packages` it declares no workspace. */
const PNPM_SETTINGS = 'onlyBuiltDependencies: [esbuild]\npackages:\n  # - none\n';
describe.skipIf(capability === null).each([
  ['nowhere', ''], ['at its root', CONFIG], ['in the importing package', `packages/app/${CONFIG}`],
])('in a workspace of packages that is in no repository, with a VAT config %s', (where, config) => {
  let app = '';
  beforeAll(() => {
    const workspace = safePath.join(root, `workspace ${where}`);
    app = safePath.join(workspace, 'packages/app');
    plantFiles(workspace, { ...(config !== '' && { [config]: '' }), 'package.json': '{"workspaces":["packages/*"]}', 'packages/app/package.json': '{}', 'packages/app/pnpm-workspace.yaml': PNPM_SETTINGS, 'packages/app/docs/own.md': '# open-text', 'packages/app/node_modules/@w/.keep': '', 'packages/prompts/package.json': '{"name":"@w/prompts"}', 'packages/prompts/core.md': '# open-text' });
    if (capability === null) return;
    createSymlink(capability, '../../../prompts', safePath.join(app, 'node_modules/@w/prompts'), 'dir');
    createSymlink(capability, '../../prompts/core.md', safePath.join(app, 'docs/shared.md'), 'file');
    createSymlink(capability, '../../../../elsewhere/o.md', safePath.join(app, 'docs/outside.md'), 'file');
  });

  it('an import from a package beside it compiles', () => {
    expect(transformed(safePath.join(app, 'src'), '@w/prompts/core.md')).toContain('open-text');
  });

  it('a link to another of its packages compiles, and one out of it does not', async () => {
    const { results, wrote } = await ranBy('compile', safePath.join(app, 'docs'), '*.md');
    expect(Object.fromEntries(results.map(({ sourcePath, success }) => [safePath.relative(app, sourcePath), success]))).toEqual({ 'docs/own.md': true, 'docs/shared.md': true, 'docs/outside.md': false });
    expect(wrote).not.toContain(SECRET);
  });
});

describe.skipIf(capability === null)('in a package in no repository, below a folder with a stray package.json', () => {
  let project = '';
  beforeAll(() => {
    const home = safePath.join(root, 'home');
    project = safePath.join(home, 'project');
    plantFiles(home, { 'package.json': '{}', 'pnpm-workspace.yaml': PNPM_SETTINGS, 'notes.md': PRIVATE, 'other/package.json': '{}', 'other/o.md': PRIVATE, 'project/package.json': '{}', 'project/docs/own.md': '# open-text' });
    if (capability === null) return;
    createSymlink(capability, '../../notes.md', safePath.join(project, 'docs/beside.md'), 'file');
    createSymlink(capability, '../other', safePath.join(project, 'other'), 'dir');
  });

  it('a link to a file beside the stray one is refused, and a file of its own compiles', async () => {
    const { results, wrote } = await ranBy('compile', safePath.join(project, 'docs'), '*.md');
    expect(Object.fromEntries(results.map(({ sourcePath, success }) => [safePath.relative(project, sourcePath), success]))).toEqual({ 'docs/own.md': true, 'docs/beside.md': false });
    expect(wrote).not.toContain(SECRET);
  });

  it('an input folder that is a link to another package is judged in the package the link stands in', async () => {
    const { results } = await ranBy('compile', safePath.join(project, 'other'), '*.md');
    expect(results).toMatchObject([{ success: false, error: expect.stringContaining('outside the project') as unknown }]);
  });
});
