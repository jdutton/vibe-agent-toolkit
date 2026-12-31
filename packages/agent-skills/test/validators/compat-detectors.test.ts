import { isPerRunParseRefusal, SKILL_TEXT_DECLARATION, skillTextFactsOf } from '@vibe-agent-toolkit/resources';
import { testKeyed } from '@vibe-agent-toolkit/resources/testing';
import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import {
  allowedToolsDeclarations as allowedToolsOnFacts,
  detectorFrontmatter,
  runCompatDetectors as runOnFacts,
  type DetectorOutput,
} from '../../src/validators/compat-detectors.js';
import { setupParseRoute } from '../test-helpers.js';

/** Every parse in this file runs in the bounded worker, on one dispatcher. */
const ROUTE = setupParseRoute();

/** The detectors over `content`'s skill-text record, as every lane hands them one. */
function runCompatDetectors(
  content: string,
  filePath: string,
  locationRoot: string,
  frontmatter: Readonly<Record<string, unknown>> | undefined,
): DetectorOutput {
  return runOnFacts(skillTextFactsOf(content, SKILL_TEXT_DECLARATION), filePath, locationRoot, frontmatter);
}

/** `allowed-tools` declarations over `content`'s skill-text record. */
function allowedToolsDeclarations(
  content: string,
  frontmatter: Readonly<Record<string, unknown>> | undefined,
): ReturnType<typeof allowedToolsOnFacts> {
  return allowedToolsOnFacts(skillTextFactsOf(content, SKILL_TEXT_DECLARATION), frontmatter);
}

/**
 * Anchor root for these detector tests. `runCompatDetectors` requires one and
 * relativizes every evidence `location.file` against it; the root-relative
 * paths these cases pass round-trip through any root unchanged.
 */
const LOCATION_ROOT = safePath.resolve('/project');

/** The detectors over `content`, its frontmatter parsed once as a caller with no parse of its own does. */
async function detect(content: string, filePath: string, locationRoot: string): Promise<DetectorOutput> {
  return runCompatDetectors(content, filePath, locationRoot, await detectorFrontmatter(testKeyed(content, 'markdown'), ROUTE));
}

/** Frontmatter line that declares a local-shell tool. */
const ALLOWED_TOOLS_BASH = 'allowed-tools: [Bash]';

/** Root-relative path of the skill under test, as its location must be spelled. */
const SKILL_REL_PATH = 'skills/example/SKILL.md';

/** Build a minimal SKILL.md content string from frontmatter fields and a body. */
function skill(opts: {
  name?: string;
  description?: string;
  extraFrontmatter?: string;
  body: string;
}): string {
  const lines = ['---', `name: ${opts.name ?? 'x'}`, `description: ${opts.description ?? 'y'}`];
  if (opts.extraFrontmatter !== undefined) {
    lines.push(opts.extraFrontmatter);
  }
  lines.push('---', '', opts.body);
  return lines.join('\n');
}

/** Wrap a command in a fenced bash code block. */
function bashBlock(command: string): string {
  return `\`\`\`bash\n${command}\n\`\`\`\n`;
}

/** Wrap code in a fenced code block with the given language. */
function codeBlock(lang: string, code: string): string {
  return `\`\`\`${lang}\n${code}\n\`\`\`\n`;
}

const SHELL_OBS = 'CAPABILITY_LOCAL_SHELL';
const CLI_OBS = 'CAPABILITY_EXTERNAL_CLI';
const AUTH_OBS = 'CAPABILITY_BROWSER_AUTH';

function obsCodes(observations: ReadonlyArray<{ code: string }>): string[] {
  return observations.map(o => o.code);
}

describe('runCompatDetectors', () => {
  it('reads allowed-tools from the frontmatter its caller already parsed, never a second parse of its own', async () => {
    // A second parse of the same block could be refused for this run where the
    // first was not, aborting the whole run from inside a detector.
    const { evidence } = runCompatDetectors('# No frontmatter in these bytes\n', SKILL_REL_PATH, LOCATION_ROOT, { 'allowed-tools': ['Bash'] });
    expect(evidence.map(e => e.patternId)).toEqual(['ALLOWED_TOOLS_LOCAL_SHELL']);
  });

  it('anchors an absolute file path at the location root instead of emitting it verbatim', async () => {
    // The producers are handed ABSOLUTE skill paths by every real caller. An
    // evidence `location` is contractually a root-relative POSIX path, so an
    // absolute one leaks the developer's home directory into audit output.
    const content = skill({
      name: 'shell-skill',
      description: 'Requires the Bash tool.',
      extraFrontmatter: ALLOWED_TOOLS_BASH,
      body: '# Content\n\n```bash\naz login\n```',
    });
    const absolute = safePath.join(LOCATION_ROOT, SKILL_REL_PATH);

    const { evidence } = await detect(content, absolute, LOCATION_ROOT);

    expect(evidence.length).toBeGreaterThan(0);
    for (const e of evidence) {
      expect(e.location.file).toBe(SKILL_REL_PATH);
    }
    // Same file, stated relatively: identical anchored location.
    const relative = await detect(content, SKILL_REL_PATH, LOCATION_ROOT);
    expect(relative.evidence.map(e => e.location)).toEqual(evidence.map(e => e.location));
  });

  it('returns empty evidence and observations for portable content', async () => {
    const content = skill({
      name: 'portable-skill',
      description: 'A skill that does not touch shells, browsers, or external CLIs.',
      body: "# Portable skill\n\nCall the Anthropic API with 'node' or the bundled SDK.",
    });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(evidence).toHaveLength(0);
    expect(observations).toHaveLength(0);
  });

  it('produces evidence with stable pattern IDs and locations', async () => {
    const content = skill({
      name: 'shell-skill',
      description: 'Requires the Bash tool.',
      extraFrontmatter: ALLOWED_TOOLS_BASH,
      body: '# Content',
    });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(observations).toHaveLength(1);
    expect(observations[0]?.code).toBe(SHELL_OBS);
    for (const e of evidence) {
      expect(e.source).toBe('code');
      expect(e.location.file).toBe('SKILL.md');
      expect(e.matchText.length).toBeGreaterThan(0);
      expect(['high', 'medium', 'low']).toContain(e.confidence);
    }
  });
});

describe('local-shell capability', () => {
  it('emits CAPABILITY_LOCAL_SHELL when allowed-tools frontmatter lists Bash', async () => {
    const content = skill({
      name: 'uses-bash',
      description: 'Uses Bash.',
      extraFrontmatter: 'allowed-tools: [Bash, Read]',
      body: 'Body.',
    });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(SHELL_OBS);
    expect(evidence.some(e => e.patternId === 'ALLOWED_TOOLS_LOCAL_SHELL')).toBe(true);
  });

  it.each(['Edit', 'Write', 'NotebookEdit'])('emits CAPABILITY_LOCAL_SHELL when allowed-tools lists %s', async (tool) => {
    const content = skill({
      name: `uses-${tool.toLowerCase()}`,
      extraFrontmatter: `allowed-tools: [${tool}]`,
      body: 'Body.',
    });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations), `expected fire for ${tool}`).toContain(SHELL_OBS);
  });

  it('emits CAPABILITY_LOCAL_SHELL when prose references the Bash tool by name', async () => {
    const content = skill({ body: 'Use the Bash tool to run `ls`.' });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(SHELL_OBS);
    expect(evidence.some(e => e.patternId === 'PROSE_LOCAL_SHELL_TOOL_REFERENCE')).toBe(true);
  });

  it('emits CAPABILITY_LOCAL_SHELL on direct bash invocations in fenced shell code blocks', async () => {
    const content = skill({ body: `Run this:\n\n${bashBlock('echo hello')}` });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(SHELL_OBS);
    expect(evidence.some(e => e.patternId === 'FENCED_SHELL_BLOCK')).toBe(true);
  });

  it('does not emit shell capability for node-only or python-only content', async () => {
    const content = skill({
      body: `${codeBlock('javascript', "console.log('hi');")}\nRead files using the Read tool.`,
    });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).not.toContain(SHELL_OBS);
  });

  it('rolls multiple shell-family signals into a single CAPABILITY_LOCAL_SHELL observation', async () => {
    const content = skill({
      extraFrontmatter: ALLOWED_TOOLS_BASH,
      body: `Use the Bash tool.\n\n${bashBlock('ls')}`,
    });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    const shellObs = observations.filter(o => o.code === SHELL_OBS);
    expect(shellObs).toHaveLength(1);
    // Supporting evidence references each contributing pattern
    expect(shellObs[0]?.supportingEvidence).toEqual(
      expect.arrayContaining(['ALLOWED_TOOLS_LOCAL_SHELL', 'PROSE_LOCAL_SHELL_TOOL_REFERENCE', 'FENCED_SHELL_BLOCK']),
    );
  });
});

/**
 * Every spelling Claude Code accepts for `allowed-tools:`, the EXACT ordered
 * declarations it carries, and whether a local-shell tool is among them. The
 * exact list is asserted (not a count) so a mis-split — `Read Bash` read as one
 * declaration named "Read Bash", or `Bash(git commit -m "a b")` split at its
 * inner space — cannot pass. `skill()` emits `---`, `name`, `description`, then
 * the extra frontmatter, so the key sits at line 4 in every row.
 */
const ALLOWED_TOOLS_SPELLINGS: ReadonlyArray<{
  label: string;
  frontmatter: string;
  declarations: string[];
  shell: boolean;
}> = [
  { label: 'comma-separated scalar', frontmatter: 'allowed-tools: Read, Bash', declarations: ['Read', 'Bash'], shell: true },
  { label: 'space-separated scalar (documented spelling)', frontmatter: 'allowed-tools: Read Bash', declarations: ['Read', 'Bash'], shell: true },
  { label: 'space-separated scalar, no shell tool', frontmatter: 'allowed-tools: Read Grep', declarations: ['Read', 'Grep'], shell: false },
  { label: 'flow sequence', frontmatter: 'allowed-tools: [Read, Bash]', declarations: ['Read', 'Bash'], shell: true },
  { label: 'block sequence, 2-space', frontmatter: 'allowed-tools:\n  - Read\n  - Edit', declarations: ['Read', 'Edit'], shell: true },
  { label: 'block sequence, 4-space', frontmatter: 'allowed-tools:\n    - Read\n    - Write', declarations: ['Read', 'Write'], shell: true },
  { label: 'block sequence, 4-space, no shell tool', frontmatter: 'allowed-tools:\n    - Read\n    - Grep', declarations: ['Read', 'Grep'], shell: false },
  { label: 'quoted flow item', frontmatter: 'allowed-tools: ["Read(*)", Grep]', declarations: ['Read(*)', 'Grep'], shell: false },
  { label: 'quoted scalar carrying a pattern', frontmatter: 'allowed-tools: "Read(*) Edit"', declarations: ['Read(*)', 'Edit'], shell: true },
  {
    label: 'a Bash pattern whose argument holds spaces and quotes stays ONE declaration',
    frontmatter: 'allowed-tools: Bash(git commit -m "a b") Read',
    declarations: ['Bash(git commit -m "a b")', 'Read'],
    shell: true,
  },
  { label: 'a scoped Bash pattern declares the Bash tool', frontmatter: 'allowed-tools: Bash(git:*)', declarations: ['Bash(git:*)'], shell: true },
  { label: 'CRLF line endings', frontmatter: 'allowed-tools: Read Bash\r\nmodel: sonnet', declarations: ['Read', 'Bash'], shell: true },
  // A `)` INSIDE a quoted argument does not close the declaration: the split
  // tracked parenthesis depth only, so `Bash(git commit -m "a) b") Read` came
  // out as THREE declarations, the first of them `Bash(git commit -m "a)`.
  {
    label: 'a Bash pattern whose quoted argument holds a closing paren stays ONE declaration',
    frontmatter: 'allowed-tools: Bash(git commit -m "a) b") Read',
    declarations: ['Bash(git commit -m "a) b")', 'Read'],
    shell: true,
  },
  {
    label: 'a single-quoted argument holding a paren and a space',
    frontmatter: "allowed-tools: \"Bash(echo 'x) y') Read\"",
    declarations: ["Bash(echo 'x) y')", 'Read'],
    shell: true,
  },
  // YAML lets the key be quoted, or padded before its colon; the value parsed
  // either way but the key's LINE was lost (the locator matched `^allowed-tools:` only).
  { label: 'a double-quoted key', frontmatter: '"allowed-tools": Bash', declarations: ['Bash'], shell: true },
  { label: 'a single-quoted key', frontmatter: "'allowed-tools': Bash", declarations: ['Bash'], shell: true },
  { label: 'a space before the colon', frontmatter: 'allowed-tools : Bash', declarations: ['Bash'], shell: true },
];

describe('allowed-tools frontmatter spellings', () => {
  it.each(ALLOWED_TOOLS_SPELLINGS)('reads $label as its declarations', async ({ frontmatter, declarations }) => {
    const content = skill({ extraFrontmatter: frontmatter, body: 'Body.' });
    expect(allowedToolsDeclarations(content, await detectorFrontmatter(testKeyed(content, 'markdown'), ROUTE))).toEqual({ tools: declarations, line: 4 });
  });

  it.each(ALLOWED_TOOLS_SPELLINGS)('gives $label the same local-shell verdict as the flow form', async ({ frontmatter, shell }) => {
    const content = skill({ extraFrontmatter: frontmatter, body: 'Body.' });
    const { evidence, observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    const fired = evidence.filter(e => e.patternId === 'ALLOWED_TOOLS_LOCAL_SHELL');
    expect(fired.map(e => e.location.line), frontmatter).toEqual(shell ? [4] : []);
    expect(obsCodes(observations).includes(SHELL_OBS), frontmatter).toBe(shell);
  });

  it('declares nothing when the frontmatter does not parse, and still scans the body', async () => {
    // The skill validator names this file SKILL_MISSING_FRONTMATTER on the same
    // run; the detector must not read a bogus declaration out of it.
    const content = skill({ extraFrontmatter: 'allowed-tools: [Read, Bash', body: bashBlock('ls') });
    expect(allowedToolsDeclarations(content, await detectorFrontmatter(testKeyed(content, 'markdown'), ROUTE))).toEqual({ tools: [], line: 0 });
    const { evidence } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(evidence.map(e => e.patternId)).toEqual(['FENCED_SHELL_BLOCK']);
  });

  it('rethrows a parse the worker refused: an unread block is not "no allowed-tools"', async () => {
    const depth = 50_000;
    const content = skill({ extraFrontmatter: `allowed-tools: [Bash]\nnested: ${'['.repeat(depth)}${']'.repeat(depth)}`, body: 'Body.' });
    const thrown: unknown = await detectorFrontmatter(testKeyed(content, 'markdown'), ROUTE).then(() => undefined, (error: unknown) => error);
    expect(isPerRunParseRefusal(thrown)).toBe(true);
  });

  it('declares nothing when the key is absent', async () => {
    expect(allowedToolsDeclarations(skill({ body: 'Body.' }), await detectorFrontmatter(testKeyed(skill({ body: 'Body.' }), 'markdown'), ROUTE))).toEqual({ tools: [], line: 0 });
  });
});

describe('external-CLI capability', () => {
  it.each([
    ['az', 'az account show'],
    ['aws', 'aws s3 ls'],
    ['gcloud', 'gcloud projects list'],
    ['kubectl', 'kubectl get pods'],
    ['docker', 'docker build .'],
    ['terraform', 'terraform apply'],
    ['gh', 'gh pr create'],
    ['op', 'op item list'],
  ])('emits CAPABILITY_EXTERNAL_CLI for %s invocation in a shell code block', async (binary, command) => {
    const content = skill({ description: `uses ${binary}`, body: bashBlock(command) });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    const cliObs = observations.filter(o => o.code === CLI_OBS);
    expect(cliObs.length, `expected fire for ${binary}`).toBeGreaterThanOrEqual(1);
    expect(cliObs.some(o => (o.payload as { binary: string } | undefined)?.binary === binary)).toBe(true);
  });

  it('does not emit external-CLI for references inside prose (no shell context)', async () => {
    const content = skill({ body: "See the Azure docs for the 'az' command syntax." });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).not.toContain(CLI_OBS);
  });

  it('does not emit external-CLI for bundled binaries like node/npx', async () => {
    const content = skill({ body: bashBlock('node scripts/do-thing.mjs\nnpx tsc') });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).not.toContain(CLI_OBS);
  });

  it('rolls multiple invocations of the same binary into a single observation', async () => {
    const content = skill({ body: bashBlock('az login\naz account show\naz vm list') });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    const cliObs = observations.filter(o => o.code === CLI_OBS);
    expect(cliObs).toHaveLength(1);
    expect((cliObs[0]?.payload as { binary: string } | undefined)?.binary).toBe('az');
  });

  it('emits one CAPABILITY_EXTERNAL_CLI observation per distinct binary', async () => {
    const content = '```bash\naz login\ngh auth login\n```';
    const { observations } = await detect(content, safePath.join(LOCATION_ROOT, 'test/SKILL.md'), LOCATION_ROOT);
    const cliObs = observations.filter(o => o.code === 'CAPABILITY_EXTERNAL_CLI');
    const binaries = cliObs.map(o => (o.payload as { binary: string }).binary).sort((a, b) => a.localeCompare(b));
    expect(binaries).toEqual(['az', 'gh']);
  });
});

describe('browser-auth capability', () => {
  it('emits CAPABILITY_BROWSER_AUTH on MSAL usage (Python msal import)', async () => {
    const content = skill({ body: codeBlock('python', 'from msal import PublicClientApplication') });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(AUTH_OBS);
  });

  it('emits CAPABILITY_BROWSER_AUTH on JS @azure/msal-* imports', async () => {
    const content = skill({
      body: codeBlock('javascript', "import { PublicClientApplication } from '@azure/msal-node';"),
    });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(AUTH_OBS);
  });

  it.each([
    ['az login', 'az login'],
    ['gcloud auth login', 'gcloud auth login'],
    ['aws sso login', 'aws sso login'],
  ])('emits CAPABILITY_BROWSER_AUTH on %s in a shell code block', async (_name, cmd) => {
    const content = skill({ description: `uses ${_name}`, body: bashBlock(cmd) });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(AUTH_OBS);
  });

  it('emits CAPABILITY_BROWSER_AUTH on webbrowser.open() calls', async () => {
    const content = skill({
      body: codeBlock('python', "import webbrowser\nwebbrowser.open('https://login.example.com/oauth')"),
    });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).toContain(AUTH_OBS);
  });

  it('does not fire on unrelated OAuth prose or token-based flows', async () => {
    const content = skill({ body: 'Use the bearer token from `AZURE_CLIENT_SECRET` for service-principal auth.' });
    const { observations } = await detect(content, 'SKILL.md', LOCATION_ROOT);
    expect(obsCodes(observations)).not.toContain(AUTH_OBS);
  });
});
