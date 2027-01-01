/** Each banned call, planted in a folder that ships and in one that does not, as this repository's own blocks apply the rule. */

import tsparser from '@typescript-eslint/parser';
import * as archive from '@vibe-agent-toolkit/utils/archive';
import * as io from '@vibe-agent-toolkit/utils/io';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { rule, SHIPPING_FILES, SHIPPING_FUNCTIONS, WRITES } from '../../src/shipping/judged-copies-only.cjs';

const MARKETPLACE = 'packages/cli/src/commands/claude/marketplace/a.ts';
const COPIES = 'packages/cli/src/utils/marketplace-io.ts';
const LINTED = ['packages/agent-skills/src/a.ts', 'packages/cli/src/commands/claude/plugin/a.ts', 'packages/cli/src/commands/skills/a.ts', MARKETPLACE, COPIES, 'packages/cli/src/commands/build.ts', 'packages/cli/src/utils/a.ts', 'packages/resource-compiler/src/a.ts'];
const EXCLUDED = ['packages/agent-skills/src/skill-test/a.ts', 'packages/agent-skills/src/skill-source/a.ts', 'packages/cli/src/commands/claude/org/a.ts', 'packages/cli/src/commands/claude/plugin/install.ts', 'packages/cli/src/commands/skill/a.ts'];

/** The rule's findings on `code` in `filename`, by message. */
function found(code: string, filename: string): (string | undefined)[] {
  const plugins = { ship: { rules: { it: rule } } };
  const allowing = (functions: readonly string[]): Linter.RulesRecord => ({ 'ship/it': ['error', { functions }] });
  return new Linter().verify(code, [
    { ...SHIPPING_FILES, languageOptions: { parser: tsparser }, plugins, rules: allowing([]) },
    ...Object.entries(SHIPPING_FUNCTIONS).map(([file, functions]) => ({ files: [file], rules: allowing(functions) })),
  ], { filename }).filter(({ ruleId }) => ruleId === 'ship/it').map(({ messageId }) => messageId);
}

/**
 * The functions of `utils` that put no file, nor a name for one, where it was not. `applyTreePlan` does, and the rule judges
 * the plan it is given. The rest that write make folders, VAT's own state or a file's mode.
 */
const NOT_WRITERS = `
  ArchiveEntryReadError ArchiveRefusedError CopyLinkEscapesSourceError DirectorySpellingIndex DirectoryWalkRevisitedError FollowedWalk FsLookupCache TreeRollbackIncompleteError applyTreePlan
  applyTreePlanOrLeftover archiveEntryRefusal assertLocalChain assumeProjectRoot canonicalPath changeDirectory chmod contentAnswer currentDirectory direntKindFollowing direntKindFollowingSync
  disposeTempDir disposeTempDirAfterFailure disposeTempDirSync dynamicImportPath ensureTimingDirectory entryIdentities entryPresentAs entryPresentIn envSnapshot exceedsDecodableLength
  existsSync fileContentHash fillPathSpellings fillRealpaths findConfigFile findNodeWorkspaceRoot findProjectRoot foldsCase followedKind followedKindSync followedRealpath followedRealpathSync
  followedStat followedStatSync fsBoundary homeDirectory isInsideByIdentity isLinkAt isLinkChainRefusedError isParkedTreeEntry isTreeChangeResidue isUnderRoot isWithinUnder libraryCall listArchive
  lstat lstatSync makeDirectoryUnder markVatCacheRoot mkdir mkdirSync mkdirSyncReal mkdirSyncRealAs mkdtemp modelCacheDirectory normalizePath normalizeTimingDirectory normalizedTmpdir
  openArchive openForReading openForReadingSync openOnceSync opendirNamesSync operatorEnvironment operatorUserName pathPresent pathSpellingFrom planTreeChanges proveTreeReadable
  readArchiveFile readDecodableBytes readEnv readFile readFileForText readFileSync readOperatorEnv readRegularFile readTextContent readTextContentSync readTimingProcess readdir readdirSync
  readlink readlinkSync realpath realpathNative realpathNativeSync realpathRowFrom realpathSync recogniseVatCacheRoot refuseEscapingLinks refuseSharedTempState requireConfirmedAbsent
  requireFollowedStat requireFollowedStatSync requireTestScratch resetProjectRootCaches resolveAssetReference resolveFromImportMeta resolvePackage rm rmSync rmdir sameEntry setEnv
  spellingWalkRoot stat statSync statWalkedTo symlinkCapability tempDirectoryName transientRefusalClause treeChain treeContainment unlink unlinkSync untrustedLinkRefusal untrustedTextRefusal
  vatCacheRoot vatLinkCacheDirectory walkedPlaceSync win32FoldedName withPlaceKindSnapshot withTempDir withWalkPlaceKindSnapshot withoutPlaceKindSnapshot writeTimingDump
`.trim().split(/\s+/);

/** One name in each form that puts it to use: a call, and what hands it on or gives it another name. */
const FORMS: Readonly<Record<string, string>> = {
  'a call': "import { copyTree } from 'x'; copyTree('a', 'b');",
  'a call of no import': "copyTree('a', 'b');",
  'a member': "import { outside } from 'x'; outside.copyTree('why', 'a');",
  'a member named by text': "x['copyTree']('a');",
  'a member handed on': 'run(fs.copyTree);',
  'a method of the function': "copyTree.call(null, 'a');",
  'a call behind a type': "(copyTree as any)('a');",
  'a call behind a non-null mark': "copyTree!('a');",
  'one handed on': 'each(copyTree);',
  'one given another name': "const w = copyTree; w('a');",
  'one in an object': 'run({ copy: copyTree });',
  'one in an object, by its own name': 'run({ copyTree });',
  'one of two': 'const copy = x ? copyTree : other;',
  'a default': 'function f(w = copyTree) {}',
  'one imported under another name': "import { copyTree as move } from 'x';",
  'one exported on': "export { copyTree } from 'x';",
  'one taken by its name': "const { copyTree } = await import('x'); copyTree('a');",
  'one taken under another name': "const { copyTree: pack } = await import('x');",
  'one taken with a default': "const { copyTree = other } = x; copyTree('a');",
};

describe('ship/judged-copies-only', () => {
  it('knows of each function utils exports whether it writes', () => {
    const exported = Object.entries({ ...io, ...archive }).flatMap(([name, value]) => (typeof value === 'function' ? [name] : []));
    expect(new Set(exported.filter((name) => !WRITES.includes(name)))).toEqual(new Set(NOT_WRITERS));
  });

  it.each(WRITES)('reports %s, called, of a module and handed on, where VAT ships and nowhere else', (name) => {
    for (const code of [`import { ${name} } from 'x'; ${name}('a', 'b');`, `import { outside } from 'x'; outside.${name}('a');`, `import { ${name} } from 'x'; each(${name});`]) {
      expect(LINTED.map((file) => found(code, file))).toEqual(LINTED.map(() => ['write']));
      expect(EXCLUDED.flatMap((file) => found(code, file))).toEqual([]);
    }
  });

  it.each(Object.entries(FORMS))('reports %s', (_what, code) => {
    expect(found(code, LINTED[0] ?? '')).toEqual(['write']);
  });

  it('reports a tree plan filled by a copy', () => {
    const plan = (from: string): string => `planTreeChanges([{ op: 'replace', fill: { from: '${from}', source } }]);`;
    expect(LINTED.map((file) => found(plan('copy'), file))).toEqual(LINTED.map(() => ['plan']));
    for (const code of ["const from = 'copy' as const; f({ from });", "f({ from: x ? 'copy' : 'write' });", "function f(from = 'copy') {}"]) expect(found(code, LINTED[0] ?? '')).toEqual(['plan']);
    expect([...LINTED.map((file) => found(plan('write'), file)), ...EXCLUDED.map((file) => found(plan('copy'), file))].flat()).toEqual([]);
  });

  it('reports a file read to be published, where a marketplace is published', () => {
    for (const code of ['readInputFile(path, absent);', 'const read = readInputFile;']) expect(LINTED.map((file) => found(code, file))).toEqual(LINTED.map((file) => (file === MARKETPLACE ? ['read'] : [])));
  });

  it('takes the write of each function that may, by its name in its own file', () => {
    const code = (name: string): string => `async function ${name}() { await inside(() => copyRegularFile('a')); f({ from: 'copy' }); }`;
    for (const [file, functions] of Object.entries(SHIPPING_FUNCTIONS)) {
      expect(functions.map((name) => [found(code(name), file), found(code(name), MARKETPLACE)])).toEqual(functions.map(() => [[], ['write', 'plan']]));
      expect(found(code('another'), file)).toEqual(['write', 'plan']);
    }
  });

  it.each([
    'an import, and what is not on the list', "import { copyTree } from 'x'; import { a as b } from 'x'; const { c: d, readFile } = x; readFile('a'); f({ from: 'write' });",
    "a function, parameter or variable of its own by that name", 'function rename() {} rename(); function f(cp) { cp(); } const symlink = 1; g(symlink);',
    "a document's link", 'const { link } = row; f(link, row.link, { link: 1 }); const { link: at } = row;',
    'a key, a type and a word', "f({ copyFile: 1 }); type T = { from: 'copy' }; const how = 'copy';",
  ].flatMap((what, at, all) => (at % 2 === 0 ? [[what, all[at + 1] ?? '']] : [])))('says nothing of %s', (_what, code) => {
    expect(found(code, LINTED[0] ?? '')).toEqual([]);
  });
});
