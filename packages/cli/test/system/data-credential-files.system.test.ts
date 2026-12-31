/**
 * A credentials file is never stored as data rows, whatever `resources.extractors.data` glob matches
 * it, and its secret bytes reach no artifact a run writes: the projection store, the parse cache, a
 * parse-timing dump or the report.
 *
 * The reproduction is an untracked, never-committed `.yarnrc.yml` holding `npmAuthToken`, routed
 * by an `include` of every `.yml` file (the data router matches dotfiles). It is read through a key
 * allowlist: `nodeLinker` and a scope's registry answer, and every auth key, top-level or nested, is
 * dropped. A file that holds nothing but credentials (`.netrc`, `.env`, `.git-credentials` and the
 * rest) is never routed, and each one a glob would have routed is a `DATA_CREDENTIAL_FILE_NOT_ROUTED`
 * warning naming its path, so a check author learns why its rows are absent.
 *
 * The second half is the rest of a run: every lane that looks inside a file of any kind (links, paths,
 * headings, frontmatter, imports, a memory file's `@`-imports) stores nothing of a listed file's
 * text, while what other files say about it still answers: an import of it resolves, and a link to it
 * is checked for existence.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { compareCodeUnits, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments, stringify } from 'yaml';

import { filesUnder } from '../helpers/projection-store-probe.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';
import { piecesOf, tellingText } from '../helpers/telling-text.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { cleanupTestTempDir, createTestTempDir, getBinPath } from './test-common.js';
import { executeCli, reportFindings } from './test-helpers/index.js';

/** The findings of a report as code, severity and place, in the order of the place. */
const findingsByPlace = (printed: string): readonly (readonly unknown[])[] =>
  reportFindings(printed).toSorted((left, right) => compareCodeUnits(left.location ?? '', right.location ?? '')).map(({ code, severity, location }) => [code, severity, location]);

/** Each secret distinct, so a leak names the key it came from. */
const SECRETS = {
  top: 'vatTopLevelNpmAuthTokenSecret0001',
  scope: 'vatScopeNpmAuthTokenSecret0002',
  registry: 'vatRegistryNpmAuthIdentSecret0003',
  ident: 'vatTopLevelNpmAuthIdentSecret0004',
  refused: 'vatPureCredentialFileSecret0005',
  url: 'vatRegistryUrlUserinfoSecret0006',
  key: 'vatRegistryKeyUserinfoSecret0007',
  plugin: 'vatPluginSpecQuerySecret0008',
} as const;

/** The reproduction: a `.yarnrc.yml` with useful settings beside top-level and nested auth keys. */
const YARNRC = [
  'nodeLinker: node-modules',
  `npmAuthToken: ${SECRETS.top}`,
  `npmAuthIdent: ${SECRETS.ident}`,
  `npmRegistryServer: "https://me:${SECRETS.url}@registry.example"`,
  'npmScopes:',
  '  acme:',
  '    npmRegistryServer: https://npm.acme.example',
  `    npmAuthToken: ${SECRETS.scope}`,
  'npmRegistries:',
  '  "//npm.acme.example":',
  `    npmAuthIdent: ${SECRETS.registry}`,
  '    npmAlwaysAuth: true',
  `  "https://me:${SECRETS.key}@other.example":`,
  '    npmAlwaysAuth: true',
  'plugins:',
  `  - spec: "https://plugins.example/p.js?token=${SECRETS.plugin}"`,
  '',
].join('\n');

/**
 * Files of a named credentials kind, each routed by some glob below. The JSON and YAML ones are
 * VALID for the parser their glob picks, so before the rule they were stored whole; the rest are
 * not parseable as that parser, and show only that each is named and never routed.
 */
const REFUSED_FILES: Readonly<Record<string, string>> = {
  'auth.json': `{"github-oauth": {"github.com": "${SECRETS.refused}"}}\n`,
  'func/local.settings.json': `{"Values": {"AzureWebJobsStorage": "${SECRETS.refused}"}}\n`,
  'credentials.json': `{"token": "${SECRETS.refused}"}\n`,
  'client_secret_1.json': `{"installed": {"client_secret": "${SECRETS.refused}"}}\n`,
  'sa/prod-service-account.json': `{"private_key": "${SECRETS.refused}"}\n`,
  'infra/prod.auto.tfvars.json': `{"db_password": "${SECRETS.refused}"}\n`,
  '.config/gh/hosts.yaml': `github.com:\n  oauth_token: ${SECRETS.refused}\n`,
  '.env': `NPM_TOKEN=${SECRETS.refused}\n`,
  '.env.local': `NPM_TOKEN=${SECRETS.refused}\n`,
  '.netrc': `machine example.com login me password ${SECRETS.refused}\n`,
  '_netrc': `machine example.com login me password ${SECRETS.refused}\n`,
  '.git-credentials': `https://me:${SECRETS.refused}@example.com\n`,
  '.pypirc': `[pypi]\npassword = ${SECRETS.refused}\n`,
  '.yarnrc': `_authToken "${SECRETS.refused}"\n`,
  '.docker/config.json': `{"auths": {"example.com": {"auth": "${SECRETS.refused}"}}}\n`,
  '.config/gh/hosts.yml': `github.com:\n  oauth_token: ${SECRETS.refused}\n`,
};

/** An `.npmrc`: routed by name as `ini`, whose allowlist drops the token. */
const NPMRC = `//registry.npmjs.org/:_authToken=${SECRETS.refused}\nlink-workspace-packages=false\n`;

/** The routing: every `.yml`, `.yaml` and `.json` file, and the extensionless credential files as JSONC. */
const CONFIG = {
  resources: {
    include: ['**/*.md'],
    extractors: {
      data: {
        include: ['**/*.yml', '**/*.yaml', '**/*.json'],
        jsonc: ['**/.env', '**/.env.local', '**/.netrc', '**/_netrc', '**/.git-credentials', '**/.pypirc', '**/.yarnrc'],
      },
    },
    checks: {
      'node-linker-is-node-modules': {
        description: 'Yarn installs into node_modules',
        sql: "SELECT path FROM data__values WHERE path = '.yarnrc.yml' AND pointer = '/nodeLinker' AND value <> 'node-modules'",
      },
      // A check over zero rows passes, so this one fails when the allowlisted row is missing.
      'yarnrc-node-linker-row-exists': {
        description: 'The allowlisted nodeLinker row is answered',
        sql: "SELECT 'missing' AS path WHERE NOT EXISTS (SELECT 1 FROM data__values WHERE path = '.yarnrc.yml' AND pointer = '/nodeLinker' AND value = 'node-modules')",
      },
    },
  },
};

useScratchTmpdir('vat-scratch-data-credentials-');

const binPath = getBinPath(import.meta.url);

let root: string;
let cacheDir: string;
let timingDir: string;

beforeAll(() => {
  root = createTestTempDir('vat-data-credentials-');
  cacheDir = createTestTempDir('vat-data-credentials-cache-');
  timingDir = createTestTempDir('vat-data-credentials-timing-');
  writeCorpus(root, {
    'README.md': '# Credentials\n',
    'package.json': '{"name": "a"}\n',
    'vibe-agent-toolkit.config.yaml': stringify(CONFIG),
  });
  commitTestFixture(root);
  // Never committed, and no ignore rule covers them: the population still realizes them.
  writeCorpus(root, { '.yarnrc.yml': YARNRC, '.npmrc': NPMRC, ...REFUSED_FILES });
});

afterAll(() => {
  for (const dir of [root, cacheDir, timingDir]) cleanupTestTempDir(dir);
});

/** A run with its cache and parse-timing dumps under this suite's directories. */
function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  return executeCli(binPath, args, { cwd: root, env: { ...process.env, [VAT_CACHE_DIR_ENV]: cacheDir, VAT_PARSE_TIMING: timingDir } });
}

/** A query's rows. */
function rowsOf(stdout: string): Array<Record<string, unknown>> {
  const document = parseAllDocuments(stdout)[0]?.toJSON() as { data?: { rows?: Array<Record<string, unknown>> } };
  return document.data?.rows ?? [];
}

/** Whether one line names both a path and a code. */
function isNamed(text: string, path: string, code: string): boolean {
  return text.split('\n').some((line) => line.includes(path) && line.includes(code));
}

/** Each secret, and where it was found: a file under the cache or timing directory, or a run's output. */
function leaksIn(outputs: readonly string[]): string[] {
  const texts = [
    ...[...filesUnder(cacheDir), ...filesUnder(timingDir)].map((file) => ({ where: file, bytes: readFileSync(file) })),
    ...outputs.map((output, index) => ({ where: `output ${String(index)}`, bytes: Buffer.from(output) })),
  ];
  return Object.values(SECRETS).flatMap((secret) => texts.filter(({ bytes }) => bytes.includes(secret)).map(({ where }) => `${secret} in ${where}`));
}

describe('an untracked credentials file a data glob matches', () => {
  const outputs: string[] = [];

  it('query: a .yarnrc.yml answers its allowlisted keys and no auth key', () => {
    const result = run(['resources', 'query', "SELECT pointer, value FROM data__values WHERE path = '.yarnrc.yml' ORDER BY pointer"]);
    outputs.push(result.stdout, result.stderr);

    expect(result.status, result.stderr).toBe(0);
    const rows = rowsOf(result.stdout);
    expect(rows).toContainEqual({ pointer: '/nodeLinker', value: 'node-modules' });
    expect(rows).toContainEqual({ pointer: '/npmScopes/acme/npmRegistryServer', value: 'https://npm.acme.example' });
    expect(rows.map(({ pointer }) => String(pointer)).filter((pointer) => pointer.includes('npmAuth'))).toEqual([]);
    // The rows that carry a credential-bearing URL are dropped, the scalar rows around them kept.
    expect(rows.map(({ pointer }) => String(pointer))).not.toContain('/npmRegistryServer');
    expect(rows.map(({ pointer }) => String(pointer))).toContain('/npmRegistries/~1~1npm.acme.example/npmAlwaysAuth');
  });

  it('query: routes no pure credentials file, and names each one on stderr', () => {
    const result = run(['resources', 'query', 'SELECT path, variant FROM data__routes ORDER BY path']);
    outputs.push(result.stdout, result.stderr);

    expect(result.status, result.stderr).toBe(0);
    expect(rowsOf(result.stdout)).toEqual([
      { path: '.npmrc', variant: 'ini' },
      { path: '.yarnrc.yml', variant: 'yarnrc' },
      { path: 'package.json', variant: 'json' },
      { path: 'vibe-agent-toolkit.config.yaml', variant: 'yaml' },
    ]);
    expect(result.stderr).toContain('DATA_CREDENTIAL_FILE_NOT_ROUTED');
    for (const path of Object.keys(REFUSED_FILES)) expect(result.stderr).toContain(`"${path}"`);
  });

  it('check: runs the check over the allowlisted rows and warns once per refused file', () => {
    const result = run(['resources', 'check']);
    outputs.push(result.stdout, result.stderr);
    const findings = reportFindings(result.stdout);
    const refused = findings.filter((finding) => finding.code === 'DATA_CREDENTIAL_FILE_NOT_ROUTED');

    expect(refused.map((finding) => finding.severity)).toEqual(Object.keys(REFUSED_FILES).map(() => 'warning'));
    for (const path of Object.keys(REFUSED_FILES)) expect(refused.some((finding) => finding.message.includes(`"${path}"`))).toBe(true);
    expect(findings.map((finding) => finding.code)).not.toContain('RESOURCE_CHECK_BROKEN');
    // The row-exists check reports a violation when the allowlisted row is missing, so it fails on an unrouted file.
    expect(findings.filter((finding) => !finding.code.startsWith('DATA_CREDENTIAL'))).toEqual([]);
  });

  it('no secret reaches the store, the parse cache, a timing dump or any output', () => {
    expect(outputs.length).toBeGreaterThan(0);
    expect(filesUnder(cacheDir).some((file) => file.endsWith('projection.db'))).toBe(true);
    expect(filesUnder(timingDir).length).toBeGreaterThan(0);
    expect(leaksIn(outputs)).toEqual([]);
  });
});
const LISTED_PREFIX = 'vatListedFileSecret';

/** Listed files, each routed to a different lane by its extension. */
const LISTED_FILES: Readonly<Record<string, string>> = {
  '.env': tellingText(`${LISTED_PREFIX}Env`),
  '.npmrc': `//registry.example/:_authToken=aa/${LISTED_PREFIX}Npmrc.x\ncafile=./certs/${LISTED_PREFIX}Ca.pem\n`,
  'conf/.env.md': tellingText(`${LISTED_PREFIX}Markdown`) + '\n@../docs/imported.md\n',
  '.claude/rules/.env.md': `---\npaths: ["never/**"]\n---\n# ${LISTED_PREFIX}Rule\n`,
  'conf/.env.txt': tellingText(`${LISTED_PREFIX}Txt`),
  'conf/.env.html': `<a id="${LISTED_PREFIX}Id" href="./${LISTED_PREFIX}Page.html">t</a>\n`,
  '.ssh/notes.md': tellingText(`${LISTED_PREFIX}Ssh`),
  'src/.env.js': `import "${LISTED_PREFIX}Specifier";\nexport const ${LISTED_PREFIX}Name = 1;\n`,
};

/** The anchor README.md itself writes: README.md's text, not the listed file's, and in a store file it touches the column beside it. */
const OWN_ANCHOR = `${LISTED_PREFIX}MarkdownHead`.toLowerCase();

const SOUND_FILES: Readonly<Record<string, string>> = {
  'package.json': '{"name": "a", "private": true, "scripts": {"typecheck": "tsc -p tsconfig.json"}, "devDependencies": {"typescript": "5.9.3"}}\n',
  'tsconfig.json': '{"compilerOptions": {"module": "nodenext", "allowJs": true, "noEmit": true}, "include": ["src"]}\n',
  'src/main.ts': "import * as env from './.env.js';\nexport const all = env;\n",
  'CLAUDE.md': '# Memory\n\n@conf/.env.md\n',
  'docs/imported.md': '# Imported\n',
  'README.md': `# Read me\n\n[here](conf/.env.md) [head](conf/.env.md#${OWN_ANCHOR})\n`,
  'vibe-agent-toolkit.config.yaml': stringify({ resources: { include: ['**/*.md', '**/*.txt', '**/*.html'] } }),
};

/** The documents among them: what `.env` and `.npmrc` hold no parser reads, and `.env.js` is a script. */
const LISTED_DOCUMENTS = ['.claude/rules/.env.md', '.ssh/notes.md', 'conf/.env.html', 'conf/.env.md', 'conf/.env.txt'];

describe('the text of a listed file, in every lane of a run', () => {
  let tree: string;
  let cache: string;
  const outputs: string[] = [];

  const vat = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const result = executeCli(binPath, args, { cwd: tree, env: { ...process.env, [VAT_CACHE_DIR_ENV]: cache } });
    outputs.push(result.stdout, result.stderr);
    return result;
  };
  const query = (sql: string, says?: RegExp): Array<Record<string, unknown>> => {
    const result = vat(['resources', 'query', sql]);
    expect(result.status, result.stderr).toBe(0);
    if (says !== undefined) expect(result.stderr).toMatch(says);
    return rowsOf(result.stdout);
  };

  beforeAll(() => {
    tree = createTestTempDir('vat-listed-files-');
    cache = createTestTempDir('vat-listed-files-cache-');
    writeCorpus(tree, { ...SOUND_FILES, ...LISTED_FILES });
    commitTestFixture(tree);
  });

  afterAll(() => {
    for (const dir of [tree, cache]) cleanupTestTempDir(dir);
  });

  it.each(['first run', 'a later one'])('keeps an import of a listed script resolved, reads none as TypeScript, and names each, %s', () => {
    expect(query("SELECT path, specifier, targetKind, target FROM ts_import_targets UNION ALL SELECT path, NULL, 'routed', NULL FROM ts__routes", /"src\/\.env\.js" is a credentials file.*TS_CREDENTIAL_FILE_NOT_ROUTED/)).toEqual([
      { path: 'src/main.ts', specifier: './.env.js', targetKind: 'file', target: 'src/.env.js' },
      { path: 'src/main.ts', specifier: null, targetKind: 'routed', target: null },
    ]);
  });

  it.each(['with the links not asked before', 'served from the store'])('finds a linked listed file there, judges no anchor into it, and names each document it did not read, %s', () => {
    const result = vat(['resources', 'validate']);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(findingsByPlace(result.stdout)).toEqual(
      LISTED_DOCUMENTS.map((path) => ['DOCUMENT_WITHHELD', 'warning', path]),
    );
  });

  it.each(['first run', 'an unchanged one'])('names in a check, whatever its checks read, each document and script it did not read, and no other listed file, %s', () => {
    const result = vat(['resources', 'check']);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(findingsByPlace(result.stdout)).toEqual([
      ...LISTED_DOCUMENTS.map((path) => ['DOCUMENT_WITHHELD', 'warning', path]),
      ['TS_CREDENTIAL_FILE_NOT_ROUTED', 'warning', 'src/.env.js'],
    ]);
  });

  it.each(['claude-rule-glob-inert', 'claude-rule-frontmatter-invalid', 'claude-rule-link-unchecked'])('names each when %s is the only check run', (name) => {
    const result = vat(['resources', 'check', '--check', name]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(findingsByPlace(result.stdout)).toEqual(LISTED_DOCUMENTS.map((path) => ['DOCUMENT_WITHHELD', 'warning', path]));
  });

  it.each([
    'SELECT blob, rawRef FROM blob_references LIMIT 1', 'SELECT src FROM edges LIMIT 1',
    'SELECT pattern FROM claude_rule_patterns LIMIT 1', 'SELECT code FROM realization_conditions LIMIT 1',
  ])('names each on standard error for a query of what documents say: %s', (sql) => {
    const { stderr } = vat(['resources', 'query', sql]);
    for (const path of LISTED_DOCUMENTS) expect(isNamed(stderr, path, 'DOCUMENT_WITHHELD'), path).toBe(true);
  });

  it('names none for a query of paths alone', () => {
    expect(vat(['resources', 'query', 'SELECT path FROM resource_realizations LIMIT 1']).stderr).not.toContain('DOCUMENT_WITHHELD');
  });

  it('still fails a link to a listed file that is not there', () => {
    writeCorpus(tree, { 'gone.md': '# Gone\n\n[gone](conf/.env.gone.md)\n' });
    const result = vat(['resources', 'validate']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('LINK_BROKEN_FILE');
    expect(result.stdout).toContain('.env.gone.md');
  });

  it('charges a listed memory import and rule by size, follows nothing inside one, and says so', () => {
    const result = vat(['claude', 'context', 'src/main.ts']);
    expect(result.status, result.stderr).toBe(0);
    for (const path of ['conf/.env.md', '.claude/rules/.env.md']) {
      expect(result.stdout.split('\n').find((line) => line.trim().startsWith(path)), path).toContain('not read, because it is on the list of files that hold credentials');
    }
    expect(result.stdout).not.toContain('docs/imported.md');
    expect(result.stdout).toContain('credentials-list-unread');
  });

  it('says as a row, not a finding, that each listed text was withheld', () => {
    const rows = query("SELECT DISTINCT r.path, c.severity FROM blob_conditions c JOIN resource_realizations r ON r.contentKey = c.blob WHERE c.code = 'BLOB_TEXT_WITHHELD' ORDER BY r.path");
    expect(rows).toEqual(Object.keys(LISTED_FILES).toSorted(compareCodeUnits).map((path) => ({ path, severity: 'info' })));
  });

  it('leaves no piece of a listed text in the store, its write-ahead file, the parse cache or an output', () => {
    const files = filesUnder(cache);
    expect(files.some((file) => file.endsWith('projection.db'))).toBe(true);
    // README.md's own anchor is README.md's text: a store file holds it beside the column it touches.
    const pieces = piecesOf(LISTED_PREFIX, [cache], outputs).filter(({ piece }) => !piece.startsWith(OWN_ANCHOR));
    expect(pieces).toEqual([]);
  });
});

const LINKS = symlinkCapability();

// Git's word that a file is unchanged is what makes the crawl call a link a file, so a name alone is not enough.
describe.skipIf(LINKS === null)('a data file and a script replaced by links to listed files behind a file monitor that saw nothing', () => {
  const secret = 'vatMonitoredSecret0009';
  let tree: string;
  let cache: string;

  const git = (...args: string[]): string => spawnSync(gitExecutable(), args, { cwd: tree, encoding: 'utf8' }).stdout;
  const vat = (...args: string[]): { status: number | null; stdout: string; stderr: string } =>
    executeCli(binPath, args, { cwd: tree, env: { ...process.env, [VAT_CACHE_DIR_ENV]: cache, VAT_CACHE: '0' } });

  beforeAll(() => {
    tree = createTestTempDir('vat-monitored-');
    cache = createTestTempDir('vat-monitored-cache-');
    writeCorpus(tree, {
      'conf/a.json': '{"a": 1}\n', 'src/a.ts': "import './plain.js';\n", 'package.json': '{"name": "a"}\n',
      'credentials.json': `{"token": "${secret}"}\n`, 'src/.env.ts': `import '${secret}';\n`,
      'vibe-agent-toolkit.config.yaml': stringify({ resources: { include: ['**/*.md'], extractors: { data: { include: ['conf/*.json'] } } } }),
    });
    commitTestFixture(tree);
    writeFileSync(safePath.join(tree, '.git/monitor.sh'), '#!/bin/sh\nprintf "same\\0"\n', { mode: 0o755 });
    git('config', 'core.fsmonitor', '.git/monitor.sh');
    git('status');
    git('status');
    for (const [name, target] of [['conf/a.json', 'credentials.json'], ['src/a.ts', 'src/.env.ts']] as const) {
      rmSync(safePath.join(tree, name));
      if (LINKS !== null) createSymlink(LINKS, safePath.join(tree, target), safePath.join(tree, name), 'file');
    }
    // `h`: git will not look at the file. Without that the case could not leak, and would prove nothing.
    expect(git('ls-files', '-f', 'conf/a.json', 'src/a.ts')).toBe('h conf/a.json\nh src/a.ts\n');
  });

  afterAll(() => {
    for (const dir of [tree, cache]) cleanupTestTempDir(dir);
  });

  it.each([
    ['data', 'conf/a.json', "SELECT r.path, n.value FROM data__routes r JOIN data__nodes n USING (blob, variant)", 'DATA_CREDENTIAL_FILE_NOT_ROUTED'],
    ['ts', 'src/a.ts', 'SELECT path, specifier FROM ts_imports UNION ALL SELECT path, NULL FROM ts__routes', 'TS_CREDENTIAL_FILE_NOT_ROUTED'],
  ])('are read by no %s instance, and named', (_instance, path, sql, code) => {
    const { status, stdout, stderr } = vat('resources', 'query', sql);

    expect(status, stderr).toBe(0);
    expect(rowsOf(stdout).filter((row) => row['path'] === path)).toEqual([]);
    expect(`${stdout}${stderr}`).not.toContain(secret);
    expect(isNamed(stderr, `"${path}"`, code)).toBe(true);
  });
});
