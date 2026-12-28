import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ZodType } from 'zod';

import {
  ClaudeConfigSchema,
  ClaudeMarketplacePluginEntrySchema,
  ClaudeMarketplaceSchema,
  CollectionValidationSchema,
  ExtentDeclarationSchema,
  ExternalUrlValidationSchema,
  ProjectConfigSchema,
  SkillExecutableEntrySchema,
  SkillFileEntrySchema,
  SkillPackagingConfigSchema,
  SkillsConfigSchema,
  SkillTestGlobalConfigSchema,
  TestConfigSchema,
} from '../../src/schemas/project-config.js';
import type { SkillExecutableEntry, SkillFileEntry } from '../../src/schemas/project-config.js';

const SKILL_GLOB_INCLUDE = 'skills/**/SKILL.md';
const GRADER_MODEL = 'claude-sonnet-5';
const CSVSUM_PATH = 'scripts/csvsum.py';
const CSVSUM_HOW_INVOKED = 'uv run csvsum.py';
const SCRATCH_GLOB = 'scratch/**';
const EXAMPLE_REPO = 'example-org/example-repo';

const VAT_DEV_AGENTS_CONFIG = fileURLToPath(
  new URL('../../../vat-development-agents/vibe-agent-toolkit.config.yaml', import.meta.url),
);

/** Assert that parsing `input` against `schema` fails with an `unrecognized_keys` Zod issue. */
function expectStrictRejection(schema: ZodType, input: unknown): void {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  if (!result.success) {
    const issue = result.error.issues.find((i) => i.code === 'unrecognized_keys');
    expect(issue).toBeDefined();
  }
}

describe('SkillFileEntrySchema', () => {
  const BASE_SOURCE = 'dist/report.mjs';
  const BASE_DEST = 'report.mjs';

  it('parses a valid entry with integrity: true', () => {
    const result = SkillFileEntrySchema.safeParse({
      source: BASE_SOURCE,
      dest: BASE_DEST,
      integrity: true,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.integrity).toBe(true);
    }
  });

  it('parses a valid entry with integrity omitted (undefined)', () => {
    const result = SkillFileEntrySchema.safeParse({
      source: BASE_SOURCE,
      dest: BASE_DEST,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.integrity).toBeUndefined();
    }
  });

  it('rejects integrity: "yes" (wrong type — must be boolean)', () => {
    const result = SkillFileEntrySchema.safeParse({
      source: BASE_SOURCE,
      dest: BASE_DEST,
      integrity: 'yes',
    });
    expect(result.success).toBe(false);
  });

  it('type-level: SkillFileEntry accepts integrity?: boolean', () => {
    // compile-time check — if the type is wrong this file will not typecheck
    const entry: SkillFileEntry = { source: 'dist/a.mjs', dest: 'a.mjs', integrity: true };
    expect(entry.integrity).toBe(true);
  });

  // H1 — dest must be a contained relative path (zip-slip-class write-anywhere guard).
  it('accepts a nested relative dest', () => {
    const result = SkillFileEntrySchema.safeParse({ source: BASE_SOURCE, dest: 'a/b/c.mjs' });
    expect(result.success).toBe(true);
  });

  it('rejects a dest containing a ".." traversal segment', () => {
    for (const dest of ['../../../etc/x', '../escape.json', 'a/../../b']) {
      const result = SkillFileEntrySchema.safeParse({ source: BASE_SOURCE, dest });
      expect(result.success).toBe(false);
    }
  });

  it('rejects an absolute POSIX dest', () => {
    const result = SkillFileEntrySchema.safeParse({ source: BASE_SOURCE, dest: '/etc/passwd' });
    expect(result.success).toBe(false);
  });

  it('rejects a Windows drive-letter dest (host-independent)', () => {
    const result = SkillFileEntrySchema.safeParse({ source: BASE_SOURCE, dest: String.raw`C:\Users\evil` });
    expect(result.success).toBe(false);
  });

  // A `..` segment AFTER a glob's static base is a malformed pattern, not a
  // path: `glob` honors it and climbs above the base it was resolved against,
  // so `expandGlobEntry` throws and the build dies. The pre-build gate has no
  // bucket for that verdict and was silent on it, so a config that could never
  // build passed validation and failed only at copy time. Rejecting it here
  // makes the config unloadable, which every lane already reports through the
  // existing config-error path — no new validation code required.
  it('rejects a ".." segment in a glob source\'s magic remainder', () => {
    for (const source of [
      'dist/gen/**/../../secrets/*',
      'dist/**/../*.mjs',
      'a/*/../b/*.json',
    ]) {
      const result = SkillFileEntrySchema.safeParse({ source, dest: BASE_DEST });
      expect(result.success, `expected rejection for ${source}`).toBe(false);
    }
  });

  // The STATIC base may legitimately begin with `..` — that is the deliberate
  // sibling-base monorepo feature, and narrowing it here would break it. Only
  // the magic remainder is constrained, exactly mirroring the runtime throw.
  it('still accepts a `..` in the static base of a glob source', () => {
    const result = SkillFileEntrySchema.safeParse({
      source: '../shared/dist/**/*.mjs',
      dest: BASE_DEST,
    });
    expect(result.success).toBe(true);
  });

  it('still accepts a non-glob source containing ".."', () => {
    const result = SkillFileEntrySchema.safeParse({
      source: '../shared/dist/a.mjs',
      dest: BASE_DEST,
    });
    expect(result.success).toBe(true);
  });
});

describe('SkillPackagingConfigSchema', () => {
  it('parses validation.severity and validation.allow', () => {
    const result = SkillPackagingConfigSchema.safeParse({
      linkFollowDepth: 1,
      validation: {
        severity: { LINK_DROPPED_BY_DEPTH: 'error' },
        allow: {
          PACKAGED_UNREFERENCED_FILE: [{ paths: ['internal/*.json'], reason: 'runtime consumed' }],
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it('allows validation.allow entries without explicit paths (defaults to ["**/*"])', () => {
    const result = SkillPackagingConfigSchema.safeParse({
      validation: {
        allow: {
          SKILL_LENGTH_EXCEEDS_RECOMMENDED: [{ reason: 'whole-skill concern' }],
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      const entry = result.data.validation?.allow?.SKILL_LENGTH_EXCEEDS_RECOMMENDED?.[0];
      expect(entry?.paths).toEqual(['**/*']);
    }
  });

  it('rejects the removed ignoreValidationErrors field via strict mode', () => {
    expectStrictRejection(SkillPackagingConfigSchema, {
      ignoreValidationErrors: { SKILL_TOO_MANY_FILES: 'reason' },
    });
  });

  it('rejects unknown keys via strict mode', () => {
    expectStrictRejection(SkillPackagingConfigSchema, { unknownTypo: 123 });
  });

  it('parses executables[] with path, kind, and howInvoked', () => {
    const result = SkillPackagingConfigSchema.safeParse({
      executables: [
        { path: CSVSUM_PATH, kind: 'python', howInvoked: CSVSUM_HOW_INVOKED },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.executables?.[0]).toEqual({
        path: CSVSUM_PATH,
        kind: 'python',
        howInvoked: CSVSUM_HOW_INVOKED,
      });
    }
  });

  it('parses a config without executables (optional)', () => {
    const result = SkillPackagingConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.executables).toBeUndefined();
    }
  });

  it('rejects an executables entry with an unknown key (strict)', () => {
    const result = SkillPackagingConfigSchema.safeParse({
      executables: [
        { path: CSVSUM_PATH, kind: 'python', howInvoked: CSVSUM_HOW_INVOKED, bogus: true },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('rejects an executables entry with a bad kind enum value', () => {
    const result = SkillPackagingConfigSchema.safeParse({
      executables: [
        { path: CSVSUM_PATH, kind: 'ruby', howInvoked: 'ruby csvsum.rb' },
      ],
    });
    expect(result.success).toBe(false);
  });
});

describe('SkillExecutableEntrySchema', () => {
  it('parses each supported kind', () => {
    for (const kind of ['node', 'python', 'shell', 'pwsh', 'binary'] as const) {
      const result = SkillExecutableEntrySchema.safeParse({
        path: 'bin/tool',
        kind,
        howInvoked: 'run it',
      });
      expect(result.success).toBe(true);
    }
  });

  it('rejects an empty path', () => {
    const result = SkillExecutableEntrySchema.safeParse({
      path: '',
      kind: 'node',
      howInvoked: 'node dist/tool.mjs',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an empty howInvoked', () => {
    const result = SkillExecutableEntrySchema.safeParse({
      path: 'dist/tool.mjs',
      kind: 'node',
      howInvoked: '',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown key via strict mode', () => {
    expectStrictRejection(SkillExecutableEntrySchema, {
      path: 'dist/tool.mjs',
      kind: 'node',
      howInvoked: 'node dist/tool.mjs',
      extra: 'nope',
    });
  });

  it('type-level: SkillExecutableEntry has path/kind/howInvoked', () => {
    // compile-time check — if the type is wrong this file will not typecheck
    const entry: SkillExecutableEntry = {
      path: 'scripts/csvsum.py',
      kind: 'python',
      howInvoked: 'uv run csvsum.py',
    };
    expect(entry.kind).toBe('python');
  });
});

describe('TestConfigSchema', () => {
  it('accepts an empty test config (all fields optional)', () => {
    const result = TestConfigSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('accepts a build: command string', () => {
    const result = TestConfigSchema.safeParse({ build: 'pnpm bundle:report' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.build).toBe('pnpm bundle:report');
    }
  });

  it('rejects an empty build: string (min 1 char)', () => {
    const result = TestConfigSchema.safeParse({ build: '' });
    expect(result.success).toBe(false);
  });

  it('rejects unknown keys via strict mode', () => {
    const result = TestConfigSchema.safeParse({ unknownField: true });
    expect(result.success).toBe(false);
  });

  it('rejects graderModel — the global grader is deliberately kept out of the per-skill schema (issue #145)', () => {
    const result = TestConfigSchema.safeParse({ graderModel: GRADER_MODEL });
    expect(result.success).toBe(false);
  });
});

describe('SkillTestGlobalConfigSchema', () => {
  it('accepts an empty global test config (all fields optional)', () => {
    const result = SkillTestGlobalConfigSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('parses graderModel + concurrency', () => {
    const result = SkillTestGlobalConfigSchema.safeParse({
      graderModel: GRADER_MODEL,
      concurrency: 4,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.graderModel).toBe(GRADER_MODEL);
      expect(result.data.concurrency).toBe(4);
    }
  });

  it('rejects an unknown key via strict mode', () => {
    expectStrictRejection(SkillTestGlobalConfigSchema, { bogus: true });
  });

  it('rejects a non-positive concurrency', () => {
    const result = SkillTestGlobalConfigSchema.safeParse({ concurrency: 0 });
    expect(result.success).toBe(false);
  });
});

describe('SkillsConfigSchema', () => {
  it('accepts a minimal valid skills config', () => {
    const result = SkillsConfigSchema.safeParse({
      include: [SKILL_GLOB_INCLUDE],
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown keys at the skills level', () => {
    const result = SkillsConfigSchema.safeParse({
      include: [SKILL_GLOB_INCLUDE],
      bogusKey: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects nested ignoreValidationErrors under skills.config.<name>', () => {
    const result = SkillsConfigSchema.safeParse({
      include: [SKILL_GLOB_INCLUDE],
      config: {
        foo: {
          ignoreValidationErrors: { SKILL_TOO_MANY_FILES: 'reason' },
        },
      },
    });
    expect(result.success).toBe(false);
  });
});

describe('ProjectConfigSchema', () => {
  it('accepts a minimal valid project config', () => {
    const result = ProjectConfigSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  describe('the `version` key is deleted', () => {
    // The npm package version is the only version this project has. The key is
    // an unrecognized root key like any other, whatever its value.
    it.each([
      ['the historical 1', { version: 1 }],
      ['another number', { version: 2 }],
      ['a string', { version: 'banana' }],
      ['null', { version: null }],
    ])('refuses the key %s', (_label, config) => {
      expect(ProjectConfigSchema.safeParse(config).success).toBe(false);
    });
  });

  it('rejects unknown top-level keys', () => {
    const result = ProjectConfigSchema.safeParse({
      bogusRoot: 'nope',
    });
    expect(result.success).toBe(false);
  });

  it('parses a top-level test: { graderModel, concurrency } node', () => {
    const result = ProjectConfigSchema.safeParse({
      test: { graderModel: GRADER_MODEL, concurrency: 4 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.test).toEqual({ graderModel: GRADER_MODEL, concurrency: 4 });
    }
  });

  it('rejects an unknown key under the top-level test node (strict)', () => {
    expectStrictRejection(ProjectConfigSchema, {
      test: { graderModel: GRADER_MODEL, bogus: true },
    });
  });

  it('parses the vat-development-agents config from disk', async () => {
    const content = await readFile(VAT_DEV_AGENTS_CONFIG, 'utf-8');
    const parsed = parseYaml(content);

    const result = ProjectConfigSchema.safeParse(parsed);
    if (!result.success) {
      const errors = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('\n');
      throw new Error(`vat-development-agents config failed to parse:\n${errors}`);
    }
    expect(result.success).toBe(true);
  });
});

describe('ClaudeMarketplacePluginEntrySchema (full plugin support)', () => {
  it('accepts plugin with skills: "*"', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: '*',
    });
    expect(result.success).toBe(true);
  });

  it('accepts plugin with skills: [names]', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: ['foo', 'bar*', '*baz'],
    });
    expect(result.success).toBe(true);
  });

  // `success === true` alone would still pass if the field were silently dropped
  // or coerced — the value has to come back out byte-for-byte. Directory-shaped
  // spellings are accepted syntax too (tree-copy normalizes a bare directory name
  // and its trailing-slash form to cover the subtree), so the schema must not
  // narrow those away either.
  it.each([
    { shape: 'globs', exclude: [SCRATCH_GLOB, 'docs/internal/**'] },
    { shape: 'directory-shaped spellings', exclude: ['scratch', 'docs/internal/', 'notes.md'] },
  ])('round-trips exclude $shape unchanged', ({ exclude }) => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: '*',
      exclude,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.exclude).toEqual(exclude);
    }
  });

  it('rejects a bare string exclude (must be an array)', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: '*',
      exclude: SCRATCH_GLOB,
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-string exclude entries', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: '*',
      exclude: [123],
    });
    expect(result.success).toBe(false);
  });

  it('leaves exclude undefined when not declared', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'my-plugin',
      skills: '*',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.exclude).toBeUndefined();
    }
  });

  it('requires skills field on plugin entry', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({ name: 'my-plugin' });
    expect(result.success).toBe(false);
  });

  it('accepts plugin with name regex conforming (lowercase alnum + hyphens)', () => {
    for (const name of ['foo', 'foo-bar', 'a1', 'p1-p2-p3']) {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({ name, skills: '*' });
      expect(result.success).toBe(true);
    }
  });

  it('rejects plugin name with uppercase or invalid chars', () => {
    for (const name of ['Foo', 'foo_bar', 'foo.bar', '-foo', 'foo!', '']) {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({ name, skills: '*' });
      expect(result.success).toBe(false);
    }
  });

  it('accepts optional source path', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'p',
      skills: '*',
      source: 'custom/dir',
    });
    expect(result.success).toBe(true);
  });

  it('accepts files[] with source+dest entries', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'p',
      skills: [],
      files: [{ source: 'dist/hooks/h.mjs', dest: 'hooks/h.mjs' }],
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown top-level keys (strict)', () => {
    const result = ClaudeMarketplacePluginEntrySchema.safeParse({
      name: 'p',
      skills: '*',
      bogus: true,
    });
    expect(result.success).toBe(false);
  });

  describe('version field', () => {
    it('accepts a valid semver version', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
        version: '0.2.0',
      });
      expect(result.success).toBe(true);
    });

    it('accepts a prerelease semver version', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
        version: '1.0.0-rc.1',
      });
      expect(result.success).toBe(true);
    });

    it('accepts an entry without version (backwards compat)', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.version).toBeUndefined();
      }
    });

    it('rejects a non-semver version string', () => {
      for (const version of ['not-a-version', '1.2', '1', 'latest', '']) {
        const result = ClaudeMarketplacePluginEntrySchema.safeParse({
          name: 'p',
          skills: '*',
          version,
        });
        expect(result.success).toBe(false);
      }
    });
  });

  describe('changelog field', () => {
    it('accepts a relative changelog path', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
        changelog: 'CHANGELOG.md',
      });
      expect(result.success).toBe(true);
    });

    it('accepts a nested relative changelog path', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
        changelog: 'docs/CHANGELOG.md',
      });
      expect(result.success).toBe(true);
    });

    it('leaves changelog undefined when not declared', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: '*',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.changelog).toBeUndefined();
      }
    });
  });

  describe('externalSource field', () => {
    it('accepts a github external source with skills: []', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: [],
        externalSource: { source: 'github', repo: EXAMPLE_REPO, ref: 'main' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.externalSource).toEqual({
          source: 'github',
          repo: EXAMPLE_REPO,
          ref: 'main',
        });
      }
    });

    it.each(['url', 'npm', 'pip'] as const)('accepts a %s external source', (kind) => {
      const bySource = {
        url: { source: 'url', url: 'https://example.com/plugin.git' },
        npm: { source: 'npm', package: '@example/plugin' },
        pip: { source: 'pip', package: 'example-plugin' },
      } as const;
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: [],
        externalSource: bySource[kind],
      });
      expect(result.success).toBe(true);
    });

    // Every combination below is rejected by the SAME superRefine, so one
    // table-driven case carries them all: only `overrides` and (for the
    // fields the refine names explicitly) `issuePath` differ per row.
    const EXTERNAL_SOURCE_CONFLICTS: ReadonlyArray<{
      label: string;
      overrides: Record<string, unknown>;
      issuePath?: string;
    }> = [
      { label: 'skills: "*"', overrides: { skills: '*' }, issuePath: 'skills' },
      { label: 'a non-empty skills array', overrides: { skills: ['some-skill'] }, issuePath: 'skills' },
      { label: 'source', overrides: { skills: [], source: 'plugins/other-dir' }, issuePath: 'source' },
      { label: 'exclude', overrides: { skills: [], exclude: [SCRATCH_GLOB] }, issuePath: 'exclude' },
      { label: 'changelog', overrides: { skills: [], changelog: 'CHANGELOG.md' }, issuePath: 'changelog' },
      {
        label: 'files',
        overrides: { skills: [], files: [{ source: 'dist/hook.mjs', dest: 'hooks/hook.mjs' }] },
        issuePath: 'files',
      },
    ];

    it.each(EXTERNAL_SOURCE_CONFLICTS)(
      'rejects $label alongside externalSource',
      ({ overrides, issuePath }) => {
        const result = ClaudeMarketplacePluginEntrySchema.safeParse({
          name: 'p',
          ...overrides,
          externalSource: { source: 'github', repo: EXAMPLE_REPO },
        });
        expect(result.success).toBe(false);
        if (!result.success && issuePath) {
          expect(result.error.issues.some((i) => i.path.join('.') === issuePath)).toBe(true);
        }
      },
    );

    it('rejects an unknown externalSource discriminant', () => {
      const result = ClaudeMarketplacePluginEntrySchema.safeParse({
        name: 'p',
        skills: [],
        externalSource: { source: 'ftp', host: 'example.com' },
      });
      expect(result.success).toBe(false);
    });
  });
});

describe('ClaudeMarketplaceSchema (pool filter)', () => {
  it('accepts top-level skills: "*"', () => {
    const result = ClaudeMarketplaceSchema.safeParse({
      owner: { name: 'Test Org' },
      skills: '*',
      plugins: [{ name: 'test', skills: '*' }],
    });
    expect(result.success).toBe(true);
  });

  it('accepts top-level skills: [names]', () => {
    const result = ClaudeMarketplaceSchema.safeParse({
      owner: { name: 'Test Org' },
      skills: ['foo*'],
      plugins: [{ name: 'test', skills: '*' }],
    });
    expect(result.success).toBe(true);
  });

  it('accepts marketplace without skills filter (allows all)', () => {
    const result = ClaudeMarketplaceSchema.safeParse({
      owner: { name: 'Test Org' },
      plugins: [{ name: 'test', skills: '*' }],
    });
    expect(result.success).toBe(true);
  });
});

describe('ClaudeConfigSchema marketplace names', () => {
  // A marketplace name is joined into dist/.claude/plugins/marketplaces/<name>, and `vat claude
  // plugin build` removes that directory before rebuilding it — a name that is not one path
  // segment would aim the removal outside dist/.
  const marketplace = { owner: { name: 'Test Org' }, plugins: [{ name: 'p1', skills: [] }] };
  const parseWithMarketplace = (name: string) =>
    ProjectConfigSchema.safeParse({ claude: { marketplaces: { [name]: marketplace } } });

  it.each(['../../../../victim', '..', '.', 'a/b', String.raw`a\b`, '', 'C:evil'])(
    'refuses marketplace name %j',
    (name) => {
      const result = parseWithMarketplace(name);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain('marketplace name');
    },
  );

  it('accepts a single-segment marketplace name', () => {
    expect(parseWithMarketplace('my-marketplace').success).toBe(true);
  });
});

describe('CollectionValidationSchema dataSchema', () => {
  it('accepts validation.dataSchema beside frontmatterSchema', () => {
    const input = { frontmatterSchema: 'a.json', dataSchema: 'b.json', mode: 'strict' };
    expect(CollectionValidationSchema.parse(input)).toEqual(input);
    expect(CollectionValidationSchema.safeParse({ dataSchema: 1 }).success).toBe(false);
  });
});

/** The numbers YAML can write that a narrower number schema would refuse. */
describe('project config numbers', () => {
  const PAST_SAFE_INTEGERS = 2 ** 53;

  it.each([
    ['timeout', PAST_SAFE_INTEGERS, true],
    ['stall', PAST_SAFE_INTEGERS, true],
    ['maxTurns', PAST_SAFE_INTEGERS, true],
    // `.inf`: no budget cap.
    ['maxBudgetUsd', Number.POSITIVE_INFINITY, true],
    ['timeout', 1.5, false],
    ['timeout', 0, false],
    ['timeout', Number.POSITIVE_INFINITY, false],
    ['timeout', Number.NaN, false],
    ['maxBudgetUsd', 0, false],
    ['maxBudgetUsd', Number.NEGATIVE_INFINITY, false],
    ['maxBudgetUsd', Number.NaN, false],
    ['maxBudgetUsd', '5', false],
  ])('a test %s of %s: accepted is %s', (key, value, accepted) => {
    expect(TestConfigSchema.safeParse({ [key]: value }).success).toBe(accepted);
  });

  it('accepts a whole number of any size wherever one is asked for', () => {
    expect(SkillTestGlobalConfigSchema.safeParse({ concurrency: PAST_SAFE_INTEGERS }).success).toBe(true);
    expect(SkillPackagingConfigSchema.safeParse({ linkFollowDepth: PAST_SAFE_INTEGERS }).success).toBe(true);
    expect(ExtentDeclarationSchema.safeParse({ kind: 'skill', closureFrom: 'SKILL.md', maxDepth: PAST_SAFE_INTEGERS }).success).toBe(true);
    expect(ExternalUrlValidationSchema.safeParse({ timeout: PAST_SAFE_INTEGERS }).success).toBe(true);
  });

  it('says why a record key is refused, in the key schema\'s own words', () => {
    const { error } = ClaudeConfigSchema.safeParse({ marketplaces: { 'a/b': { plugins: [] } } });

    expect(error?.issues.map(({ message }) => message).join('\n')).toContain('marketplace name must be a single path segment');
  });
});
