/**
 * Every command that parses keeps the text of a file on the credentials list out of the parse cache
 * and the projection store. Each command runs over a made-up project with a cache of its own,
 * and the cache and all it printed are then searched byte by byte. An ordinary document beside each listed one is the
 * control: its text is in the cache of the same run, so an empty search means something. A command
 * added later joins the sweep, or the list of those left out with the reason.
 */

import { cpSync, writeFileSync } from 'node:fs';

import { compareCodeUnits, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { commandNodes, registeredRoot } from '../helpers/registered-commands.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';
import { piecesOf, tellingText } from '../helpers/telling-text.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { cleanupTestTempDir, createTestTempDir, getBinPath } from './test-common.js';
import { executeCli, reportFindings } from './test-helpers/index.js';

const LISTED = 'vatLaneListedText';
const PLAIN = 'vatLanePlainText';

/** A contract document (a skill, an agent, a command): valid frontmatter with a marker in it, then every telling shape. */
function contractText(name: string, marker: string, links = ''): string {
  return `---\nname: ${name}\ndescription: A made-up document for a test of what a run stores, ${marker}Told.\n---\n${tellingText(marker).split('---\n').at(-1) ?? ''}${links}`;
}

/** Markdown with a fence of each family that a map may have parsed, one that does not parse, and the telling shapes. */
function fencedText(marker: string): string {
  return `${tellingText(marker)}\n\`\`\`json\n{ "pw": "${marker}Json" }\n\`\`\`\n\n\`\`\`ts\nconst pw = '${marker}Script';\n\`\`\`\n\n\`\`\`json\n{ "${marker}Broken": \n\`\`\`\n`;
}

const LINKS = symlinkCapability();
/** Links with ordinary names, each with what it leads to: a listed file, and a folder whose name lists what it holds. Git ignores `skipped.md`, which no skill that links it can be built with. */
const LINKED = { 'skills/demo/linked.md': ['.ssh/notes.md', 'file'], 'skills/demo/docs': ['../../keys/.ssh', 'dir'], 'kb/linked.md': ['.env.md', 'file'], 'apart/skips/skipped.md': ['.ssh/notes.md', 'file'], 'tools/linked.json': ['credentials.json', 'file'] } as const;

const LISTED_PAGE = `<html><body><a id="${LISTED}Id" href="https://h.example/${LISTED}Page">${LISTED}Words</a></body></html>\n`;

/** A map of an adopter's, whose `map` is `body`, given a `file` and its `text`. */
const mapOf = (columns: string, body: string, kinds = "'raw'"): string => `import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: [${kinds}] }, tables: { all: ${columns} }, map: (file) => { const { text } = file; ${body} } });\n`;
/** What a map of Markdown takes out of the fences: what each parses to, as JSON or as a script. */
const FENCED = "const found = (file.fences ?? []).map((fence) => JSON.stringify(fence.parse('json')?.tree.documents[0]?.value) ?? fence.parse('ts')?.tree.text ?? 'broken');";
/** A module that says, as it loads, what is in the JSON file it imports. */
const taking = (json: string): string => `import held from '${json}';\nthrow new Error(JSON.stringify(held));\n`;
/** The files the maps are given: a listed one and an ordinary one, and the ordinary one alone. */
const [BOTH, ALONE] = [{ include: ['skills/demo/conf/.env.md', 'skills/demo/plain.md'] }, { include: ['skills/demo/plain.md'] }];
/** The same of Markdown with fences. */
const FENCES = { include: ['docs/**'] };
const checksOver = (sql: Readonly<Record<string, string>>): object => Object.fromEntries(Object.entries(sql).map(([name, text]) => [name, { description: name, sql: text }]));
const spelt = (map: string): object => ({ module: './tools/spell.ts', rows: { of: `SELECT at, unit FROM ${map}__all` } });
/** Maps, and reduces over them: a map of numbers is given a listed file, and a reduce that spells them back says and prints what it read. */
const MODULES = {
  extractors: { data: { include: ['.yarnrc.yml'] } },
  maps: {
    unit_codes: { module: './tools/codes.ts', ...BOTH }, plain_codes: { module: './tools/codes.ts', ...ALONE }, whole_text: { module: './tools/text.ts', ...BOTH }, quoted_text: { module: './tools/quote.ts', ...BOTH },
    fence_text: { module: './tools/fence-text.ts', ...FENCES }, fence_quoted: { module: './tools/fence-quote.ts', ...FENCES },
    takes_listed: { module: './tools/takes-listed.ts', ...ALONE }, takes_link: { module: './tools/takes-link.ts', ...ALONE },
  },
  reduces: { spell_both: spelt('unit_codes'), spell_plain: spelt('plain_codes') },
  checks: checksOver({
    ...Object.fromEntries(['spell_both', 'spell_plain', 'whole_text', 'quoted_text', 'fence_text', 'fence_quoted', 'takes_listed', 'takes_link'].map((name) => [name.replace('_', '-'), `SELECT 1 AS one FROM ${name}__all`])),
    // The lockfile settings of a project, and what its scripts import.
    'data-values': "SELECT value, tag, '' AS said FROM data__nodes WHERE pointer = '' UNION ALL SELECT NULL, NULL, code || ' ' || message FROM data__conditions",
    'script-imports': "SELECT specifier FROM ts__imports WHERE specifier = 'never'",
  }),
};

/** Collections checked against a schema that is a listed file: it is refused, and nothing it says is repeated. */
const SCHEMAS = {
  collections: {
    manifests: { include: ['package.json'], validation: { dataSchema: 'tools/credentials.json' } },
    pages: { include: ['docs/*.md'], validation: { frontmatterSchema: 'tools/credentials.json' } },
  },
};

/** The project's config, with `resources` as the command at hand needs it: a map or a reduce takes a second to compile. */
const configWith = (resources: object): string => stringify({
  resources,
  skills: { include: ['skills/*/SKILL.md'] },
  okf: { bundles: { kb: { root: './kb' } } },
  claude: { marketplaces: { lanes: { owner: { name: 'Lanes' }, plugins: [{ name: 'lanes', description: 'A made-up plugin.', skills: '*' }] } } },
});

const CONFIG = 'vibe-agent-toolkit.config.yaml';

const FILES: Readonly<Record<string, string>> = {
  'tools/codes.ts': mapOf("{ at: { type: 'integer' }, unit: { type: 'integer' } }", "console.log(text); return { all: Array.from({ length: text.length }, (_, at) => ({ at, unit: text.charCodeAt(at) })) };"),
  'tools/text.ts': mapOf("{ line: { type: 'text', max: 200 } }", String.raw`return { all: text.split('\n').map((line) => ({ line })) };`),
  'tools/quote.ts': mapOf("{ at: { type: 'integer' } }", 'throw new Error(text);'),
  'tools/fence-text.ts': mapOf("{ value: { type: 'text', max: 200 } }", `${FENCED} return { all: found.map((value) => ({ value })) };`, "'markdown'"),
  'tools/fence-quote.ts': mapOf("{ at: { type: 'integer' } }", FENCED + String.raw`console.log(text, ...found); throw new Error([file.kind, ...found, text].join(' ').replaceAll('\n', ' '));`, "'markdown', 'raw'"),
  'tools/takes-listed.ts': taking('./credentials.json'),
  'tools/takes-link.ts': taking('./linked.json'),
  'tools/credentials.json': `{ "key": "${LISTED}Module", "const": "${LISTED}Const" }\n`,
  'tools/spell.ts': `import { defineReduce } from 'vibe-agent-toolkit/authoring';
export default defineReduce({ input: { rows: { of: { at: { type: 'integer' }, unit: { type: 'integer' } } } }, tables: { all: { n: { type: 'integer' } } }, reduce: ({ rows }) => {
  const text = rows.of.map(({ unit }) => String.fromCharCode(unit)).join('');
  console.log(text);
  throw new Error(text.replaceAll('\\n', ' '));
} });\n`,
  [CONFIG]: configWith({}),
  // No map, so no setting VAT knows: the whole document is one text, under a tag.
  '.yarnrc.yml': `!${LISTED}Tag ${LISTED}Yarn\n`,
  'src/.env.js': `import '${LISTED}Specifier';\n`,
  // As a project has it. A built copy git does not ignore is judged by its own name, a limit the docs state.
  '.gitignore': 'dist/\nout/\nskipped.md\n',
  'package.json': '{"name": "lanes", "version": "1.0.0", "private": true}\n',
  'skills/demo/SKILL.md': '---\nname: demo\ndescription: A made-up skill that links documents on the credentials list and one that is not.\n---\n# Demo\n\n[a](./conf/.env.md) [b](./.ssh/notes.md) [c](./conf/.env.html) [d](./plain.md) [e](./.ssh/page.html)\n'
    + (LINKS === null ? '' : '[f](./linked.md) [g](./docs/host.md)\n'),
  'apart/skips/SKILL.md': `---\nname: skips\ndescription: A made-up skill that links a file git ignores.\n---\n# Skips\n\n[d](./plain.md)${LINKS === null ? '' : ' [h](./skipped.md)'}\n`,
  'apart/skips/plain.md': `# ${PLAIN}\n`,
  'apart/skips/.ssh/notes.md': tellingText(`${LISTED}Skips`),
  'skills/demo/conf/.env.md': tellingText(`${LISTED}Env`),
  'skills/demo/conf/.env.html': LISTED_PAGE,
  'skills/demo/.ssh/notes.md': tellingText(`${LISTED}Ssh`),
  'skills/demo/.ssh/page.html': LISTED_PAGE,
  'docs/.ssh/fences.md': fencedText(`${LISTED}Fences`),
  'docs/fences.md': fencedText(PLAIN),
  'keys/.ssh/host.md': tellingText(`${LISTED}Host`),
  'skills/demo/plain.md': `# ${PLAIN}\n`,
  // A skill no config declares: its linked documents are read by the audit itself, and by no population before it.
  'loose/tool/SKILL.md': `---\nname: tool\ndescription: A made-up skill that no config of the project declares, ${PLAIN}.\n---\n# Tool\n\n[a](./.env.md) [d](./plain.md)\n`,
  'loose/tool/.env.md': tellingText(`${LISTED}Undeclared`) + `[gone](./${LISTED}Gone.md)\n`,
  'loose/tool/plain.md': `# ${PLAIN}\n`,
  'CLAUDE.md': `# ${PLAIN}\n\n@skills/demo/conf/.env.md\n`,
  'kb/a.md': `---\ntype: concept\n---\n# ${PLAIN}\n`,
  'kb/.env.md': tellingText(`${LISTED}Okf`),
  'plugin/.claude-plugin/plugin.json': '{"name": "lanes", "version": "1.0.0", "description": "A made-up plugin."}\n',
  'plugin/agents/.env.md': contractText('listed-agent', `${LISTED}Agent`),
  'plugin/commands/.env.md': contractText('listed-command', `${LISTED}Command`),
  'plugin/.ssh/notes.md': tellingText(`${LISTED}Loose`),
  'plugin/agents/plain.md': contractText('plain-agent', PLAIN),
  // A skill in a listed folder: contract text, and its packaged copy has a name that says nothing of it.
  'keep/.ssh/kept/SKILL.md': contractText('kept', `${LISTED}Skill`, '\n[p](../../plain.md)\n'),
  'keep/plain.md': `# ${PLAIN}\n`,
  'keep/open/SKILL.md': contractText('open', PLAIN),
  // The same bytes under a listed name and under an ordinary one: only the ordinary one's are stored, whichever a run meets first.
  'same/a/.env.md': `# ${PLAIN}Same\n`,
  'same/b/env.md': `# ${PLAIN}Same\n`,
  'same/c/.env.md': `# ${PLAIN}Same\n`,
};

interface Swept {
  readonly args: readonly string[];
  /** Its exact exit status: a run that stopped early would otherwise pass for one that kept everything out. */
  readonly exits: number;
  /** What the config has under `resources`, when it is not empty. */
  readonly resources?: object;
  /** A command over the project and the cache as this one left them, once they were searched: this one's ordinary text is its control. */
  readonly then?: readonly [command: string, run: Omit<Swept, 'resources' | 'then'>];
  /** Every listed document its report names as left unread, each as often as it names it, or why it names none. */
  readonly names: readonly string[] | { readonly none: string };
  /** What it prints of the text by design. */
  readonly prints?: readonly string[];
  /** The files whose text it stores, each by its marker: copies that a build gave an ordinary name, a limit docs/validation-codes.md states. */
  readonly stores?: readonly string[];
  /** What it must say, so that what is withheld is shown to have been there to say. */
  readonly says?: readonly string[] | undefined;
}

const DEMO = 'skills/demo';
/** Every listed document of the project: what a command that reads them all names. */
const PROJECT = Object.keys(FILES).filter((path) => /(?:^|\/)(?:\.env\.|\.ssh\/).*(?:md|html)$/.test(path));
const HELD_BY_DEMO = PROJECT.filter((path) => toForwardSlash(path).startsWith(`${DEMO}/`));
const LINKED_BY_DEMO = [...HELD_BY_DEMO, ...(LINKS === null ? [] : [`${DEMO}/linked.md`])];
/** What a validation says of the document behind a linked folder. */
const IGNORED = LINKS === null ? undefined : ['LINK_TO_GITIGNORED_FILE'];
/** A validation reports one behind a linked folder as `LINK_TO_GITIGNORED_FILE`, whatever its name; only a packager reaches it. */
const PACKAGED_BY_DEMO = [...LINKED_BY_DEMO, ...(LINKS === null ? [] : [`${DEMO}/docs/host.md`])];
const SKIPPED = LINKS === null ? [] : ['apart/skips/skipped.md'];
const KEPT = 'keep/.ssh/kept/SKILL.md';

/**
 * Of the maps and reduces: each reads the listed file or is refused it, and one over an ordinary file says what it read.
 * A module that imports a listed file is refused, and one that imports a link to it is not told what the link leads to.
 */
const MODULES_SAY = [
  '(withheld: a map below it read a file on the list', '(withheld: the file is on the list', 'MAP_CREDENTIAL_FILE',
  `tools/spell.ts:5: It threw an error: Error: # ${PLAIN}`, `Error: markdown {"pw":"${PLAIN}Json"} const pw = '${PLAIN}Script';`,
  'No statement that reaches this module is answered. The map `takes_listed` cannot be used. tools/credentials.json: It is a credential file',
  ...(LINKS === null ? [] : ['The map `takes_link` cannot be used. tools/linked.json: It is reached through a symbolic link']),
];

/** Every command that parses a document, each in a project and with a cache of its own: a build leaves copies the next would meet. */
const SWEPT: readonly (readonly [command: string, run: Swept])[] = [
  // Every skill and the plugin of the project: a skill no config declares, one in a listed folder, and what each links.
  ['audit', { args: ['.', '--compat'], exits: IGNORED === undefined ? 0 : 1, names: [...HELD_BY_DEMO, 'loose/tool/.env.md', 'plugin/.ssh/notes.md', ...SKIPPED], says: IGNORED }],
  ['inventory', { args: [KEPT], exits: 0, names: { none: 'reads the SKILL.md it is given, and lists what that links' }, prints: [`${LISTED}SkillTold`],
    then: ['inventory', { args: [`${DEMO}/SKILL.md`], exits: 0, names: { none: 'the same' } }] }],
  ['resources scan', { args: [], exits: 0, names: PROJECT }],
  ['resources check', { args: [], exits: 1, resources: MODULES, names: PROJECT, says: [...MODULES_SAY, 'DATA_PARSE_ERROR', 'TS_CREDENTIAL_FILE_NOT_ROUTED'] }],
  // `build` packages the skill with the most links.
  ['skills package', { args: ['apart/skips', '--output', 'out/skips'], exits: IGNORED === undefined ? 0 : 1, names: SKIPPED, says: IGNORED }],
  ['skills package', { args: ['keep/.ssh/kept', '--output', 'out/kept'], exits: 1, names: [KEPT], says: ['the link on line 18 of SKILL.md'] }],
  ['skills list', { args: [], exits: 0, names: { none: 'reads each SKILL.md, and nothing it links' } }],
  // Its own SKILL.md is the listed document: read, with what it links left unread.
  ['skill review', { args: [KEPT], exits: 0, names: [KEPT] }],
  ['build', { args: [], exits: 0, names: PACKAGED_BY_DEMO, says: ['marketplacesBuilt: 1'],
    // What it says is wrong with the marketplace shows that it found the one the build made.
    then: ['verify', { args: [], exits: 1, names: [...PROJECT, ...LINKED_BY_DEMO, 'plugins/lanes/skills/demo/resources/.env.md'], says: ['MARKETPLACE_MISSING_LICENSE'], stores: [`${LISTED}Ssh`, ...(LINKS === null ? [] : [`${LISTED}Host`])] }] }],
  // Its phases name what they left unread apart: the documents, the checks over them, and the skills.
  ['validate', { args: [], exits: 1, resources: SCHEMAS, names: [...PROJECT, ...PROJECT, ...LINKED_BY_DEMO], says: ['VAT reads no schema from it', ...(IGNORED ?? [])] }],
  ['skills install', { args: ['loose/tool', '--target', 'claude', '--scope', 'user'], exits: 0, names: ['loose/tool/.env.md'],
    then: ['claude plugin install', { args: ['keep/.ssh/kept'], exits: 0, names: { none: 'reads the SKILL.md it installs, and nothing it links' } }] }],
  ['okf validate', { args: [], exits: 1, names: { none: 'reads every document of a bundle, as the format demands' }, says: ['OKF_TYPE_MISSING'] }],
];

const ORG_COMMANDS = [
  'api-keys list', 'api-keys update', 'code-analytics', 'cost', 'info', 'invites create',
  'invites delete', 'invites list', 'skills delete', 'skills install', 'skills list', 'skills versions add',
  'skills versions delete', 'skills versions list', 'usage', 'users get', 'users list', 'users remove',
  'users update', 'workspaces archive', 'workspaces create', 'workspaces get', 'workspaces list', 'workspaces members add',
  'workspaces members list', 'workspaces members remove', 'workspaces members update',
];

/** The commands the sweep leaves out, and why. */
const LEFT_OUT: Readonly<Record<string, string>> = {
  ...Object.fromEntries(ORG_COMMANDS.map((name) => [`claude org ${name}`, 'calls the Admin API, with a real key'])),
  'ard emit': 'reads the files its config names, and no document',
  'audit settings': 'reads Claude settings files, and no document',
  'cache clear': 'deletes the cache',
  'cache prune': 'deletes from the cache',
  'claude marketplace publish': 'pushes to a remote',
  'claude marketplace validate': 'reads a built bundle, where a copy may have a name that is not listed: a limit docs/validation-codes.md states',
  'claude context': 'searched, and what it names pinned, by `data-credential-files.system.test.ts`',
  'claude plugin build': 'the second phase of `vat build`, whose row asserts that it built the marketplace',
  'claude plugin list': 'reads the registry of installed plugins',
  'claude plugin uninstall': 'deletes an installed plugin',
  'corpus scan': 'runs `vat audit`, which is swept, over what it clones',
  'doctor': 'reads the installation and the config',
  'rag clear': 'deletes the index',
  'rag index': 'downloads an embedding model; `rag-lancedb` searches its index with a stand-in for the model',
  'rag query': 'downloads an embedding model, and reads only the index',
  'rag stats': 'reads only the index',
  'resources query': 'the last test here searches and pins it',
  'resources validate': 'a phase of `vat validate`, whose row asserts what it says of each document and schema',
  'skill test configure': 'stores nothing of a document: a run over this project left no cache entry',
  'skill test run': 'starts paid sessions',
  'skills build': 'the first phase of `vat build`, whose row asserts what it says of each skill',
  'skills validate': 'a phase of `vat validate`, whose row asserts what it says of each skill',
};

useScratchTmpdir('vat-scratch-withheld-lanes-');

const binPath = getBinPath(import.meta.url);
const made: string[] = [];

function scratch(prefix: string): string {
  const dir = createTestTempDir(prefix);
  made.push(dir);
  return dir;
}

/** The project, committed once: each run is given a copy, which starts no git. */
let committed: string;

interface Ran {
  readonly cache: string;
  readonly output: string;
  readonly status: number | null;
  /** Another command over the project and the cache as this one left them. */
  readonly next: (words: readonly string[]) => Ran;
}

function runApart(args: readonly string[], resources?: object): Ran {
  const tree = scratch('vat-withheld-lanes-');
  cpSync(committed, tree, { recursive: true, verbatimSymlinks: true });
  const cache = scratch('vat-withheld-lanes-cache-');
  const home = scratch('vat-withheld-lanes-home-');
  if (resources !== undefined) writeFileSync(safePath.join(tree, CONFIG), configWith(resources));
  const run = (words: readonly string[]): Ran => {
    const { status, stdout, stderr } = executeCli(binPath, [...words], { cwd: tree, env: { ...process.env, HOME: home, USERPROFILE: home, [VAT_CACHE_DIR_ENV]: cache } });
    return { cache, output: `${stdout}${stderr}`, status, next: run };
  };
  return run(args);
}

/** Search what a run left and printed, against what its row says of it. */
function expectSearched({ cache, output, status }: Ran, { exits, names, prints = [], says = [], stores = [] }: Omit<Swept, 'args'>): void {
  expect(status, output).toBe(exits);
  const ownerOf = (piece: string): string | undefined => stores.find((marker) => piece.toLowerCase().startsWith(marker.toLowerCase()));
  const stored = piecesOf(LISTED, [cache], []);
  expect(stored.filter(({ piece }) => ownerOf(piece) === undefined).map(({ piece, where }) => `${piece} in ${where.replace(cache, '')}`)).toEqual([]);
  expect(new Set(stored.map(({ piece }) => ownerOf(piece)))).toEqual(new Set(stores));
  expect(piecesOf(LISTED, [], [output]).map(({ piece }) => piece)).toEqual(prints);
  expect(piecesOf(PLAIN, [cache], []).length, `the control\n${output}`).toBeGreaterThan(0);
  for (const words of says) expect(output.replaceAll(/\s+/g, ' ')).toContain(words);
  expect(leftUnread(output)).toEqual('none' in names ? [] : names.toSorted(compareCodeUnits));
}

/** Each document an output says was left unread, in order: by its report, or by its lines when it prints no finding there. */
function leftUnread(output: string): readonly string[] {
  const reported = reportFindings(output).filter(({ code, message }) => code === 'DOCUMENT_WITHHELD' || (code === 'COMPAT_NOT_CHECKED' && message.includes('hold credentials'))).map(({ location = '' }) => location);
  const printed = [...output.matchAll(/^ *(\S+): warning: .*\[DOCUMENT_WITHHELD\]$/gm)].map(([, path = '']) => path);
  return (reported.length > 0 ? reported : printed).toSorted(compareCodeUnits);
}

describe('the text of a listed file, in every command that parses', () => {
  beforeAll(() => {
    committed = scratch('vat-withheld-lanes-tree-');
    writeCorpus(committed, FILES);
    if (LINKS !== null) for (const [name, [target, kind]] of Object.entries(LINKED)) createSymlink(LINKS, target, safePath.join(committed, name), kind);
    commitTestFixture(committed);
  });

  afterAll(() => {
    for (const dir of made) cleanupTestTempDir(dir);
  });

  it.each(SWEPT)('vat %s keeps it out of the cache and of what it prints: %o', (command, row) => {
    const run = runApart([...command.split(' '), ...row.args], row.resources);
    expectSearched(run, row);
    if (row.then !== undefined) expectSearched(run.next([...row.then[0].split(' '), ...row.then[1].args]), row.then[1]);
  });

  it('sweeps every registered command, or says why it does not', async () => {
    const runnable = commandNodes(await registeredRoot()).filter(({ command }) => command.commands.length === 0 || command.registeredArguments.length > 0);
    const accounted = [...new Set(SWEPT.flatMap(([command, { then }]) => [command, ...(then === undefined ? [] : [then[0]])])), ...Object.keys(LEFT_OUT)];

    expect(accounted.toSorted(compareCodeUnits)).toEqual(runnable.map(({ path }) => path.join(' ')).toSorted(compareCodeUnits));
  });

  it('files the bytes of a listed file only for the name that is not listed, and names each such file to a query of what documents say', () => {
    const ran = runApart(['resources', 'query', '--format', 'json', "SELECT path, substr(contentKey, 1, instr(contentKey, '.') - 1) AS kind FROM resource_realizations JOIN blobs USING (contentKey) WHERE path LIKE 'same/%.md' ORDER BY path"]);
    expectSearched(ran, { exits: 0, names: PROJECT });
    const { cache, output } = ran;
    for (const [path, kind] of Object.entries({ 'same/a/.env.md': 'withheld', 'same/b/env.md': 'markdown', 'same/c/.env.md': 'withheld' })) {
      expect(output.replaceAll(/\s+/g, '')).toContain(`{"path":"${path}","kind":"${kind}"}`);
    }

    const entries = piecesOf(`${PLAIN}Same`, [cache], []).map(({ where }) => where.slice(where.lastIndexOf('/') + 1)).filter((name) => name.endsWith('.json'));
    expect([...new Set(entries.map((name) => name.slice(0, name.indexOf('.'))))].toSorted(compareCodeUnits)).toEqual(['markdown']);
  });
});
