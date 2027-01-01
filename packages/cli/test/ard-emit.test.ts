/**
 * `vat ard emit` — assembling surfaces out of the project config, and refusing
 * to invent the parts the ARD specification does not define.
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { exitCodeForReport, type ExitDeterminingDocument } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, normalizedTmpdir, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { ARD_EMIT_REPORT_SCHEMA } from '../src/commands/ard/emit-schema.js';
import {
  ArdConfigMissingError,
  ardEmitCommand,
  buildArdEmitReport,
  runArdEmit,
  type ArdEmitOptions,
} from '../src/commands/ard/emit.js';
import { createArdCommand } from '../src/commands/ard/index.js';
import { collectArdSurfaces } from '../src/commands/ard/surfaces.js';
import { refusalCodeOf } from '../src/utils/command-refusal.js';

import {
  CONFIG_YAML_ARD_DOT_NAMESPACE,
  CONFIG_YAML_ARD_SHADOWED_KEYS,
  CONFIG_YAML_ARD_WITHOUT_BASE_URL,
  CONFIG_YAML_WITHOUT_ARD,
  CONFIG_YAML_WITH_ARD,
  CONFIG_YAML_WITH_ARD_AND_REMOVED_KEY,
  FIXTURE_MARKETPLACE,
  FIXTURE_PUBLISHER,
  PUBLISHED_SKILL,
  QUALIFIED_MARKETPLACE_KEY,
  REMOVED_RESOURCES_KEY,
  SKILLS_PROJECT,
  UNPUBLISHED_SKILL,
  projectWith,
  projectWithMarketplace,
  projectWithMarketplaceOverrides,
  projectWithSkill,
  removeConfigFile,
} from './ard-test-helpers.js';

/** The author-supplied media type the marketplace cases hand in. */
const VENDOR_CATALOG_TYPE = 'application/x-vendor-catalog+json';

const LINKS = symlinkCapability();
const workDir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-ard-cli-'));

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/**
 * Run the command with stdout, stderr and `process.exit` all captured.
 *
 * One helper rather than a spy dance per case: three cases already hand-rolled
 * the same four steps, and a machine-readable report has to be asserted on the
 * STREAM it reaches — a fact nobody prints is the same silence a report exists
 * to end.
 */
async function captureEmit(
  root: string,
  options: Omit<ArdEmitOptions, 'projectRoot' | 'output'> = {}
): Promise<{ stdout: string; stderr: string; exitCalls: unknown[][] }> {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  let stdout = '';
  let stderr = '';
  let exitCalls: unknown[][] = [];
  try {
    await ardEmitCommand({
      projectRoot: root,
      output: safePath.join(root, 'out', 'ard.json'),
      ...options,
    });
    // 🪤 Read the calls BEFORE restoring: `mockRestore()` resets the spy, which
    // clears `mock.calls` — asserting afterwards sees zero calls and fails for a
    // reason that has nothing to do with the code under test.
    stdout = outSpy.mock.calls.map((call) => String(call[0])).join('');
    stderr = errSpy.mock.calls.map((call) => String(call[0])).join('');
    exitCalls = exitSpy.mock.calls;
  } finally {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    outSpy.mockRestore();
  }
  return { stdout, stderr, exitCalls };
}

/** The rendered `emit` help, which is where the exit-code contract is published. */
function emitHelpText(): string {
  const emit = createArdCommand().commands.find((c) => c.name() === 'emit');
  // `helpInformation()` renders only the generated body — the Exit Codes block
  // lives in an `addHelpText('after')` hook, which only `outputHelp()` runs.
  let help = '';
  emit?.configureOutput({
    writeOut: (chunk) => {
      help += chunk;
    },
  });
  emit?.outputHelp();
  return help;
}

describe('collectArdSurfaces', () => {
  it('derives one surface per published skill', () => {
    const { surfaces } = collectArdSurfaces(SKILLS_PROJECT, {});
    expect(surfaces.map((s) => s.name)).toEqual([PUBLISHED_SKILL]);
    expect(surfaces[0]?.kind).toBe('skill');
    expect(surfaces[0]?.urlPath).toBe(`skills/${PUBLISHED_SKILL}`);
  });

  it('skips a skill the project has opted out of publishing', () => {
    const { skipped } = collectArdSurfaces(SKILLS_PROJECT, {});
    expect(skipped).toEqual([expect.objectContaining({ name: UNPUBLISHED_SKILL, kind: 'skill' })]);
    expect(skipped[0]?.reason).toMatch(/publish/i);
  });

  it('threads a derived version onto every surface', () => {
    const { surfaces } = collectArdSurfaces(SKILLS_PROJECT, { version: '0.2.0' });
    expect(surfaces[0]?.version).toBe('0.2.0');
  });

  it('skips a marketplace unless the author supplied an explicit type', () => {
    const { surfaces, skipped } = collectArdSurfaces(projectWithMarketplace(), {});
    expect(surfaces.map((s) => s.name)).toEqual([PUBLISHED_SKILL]);
    expect(skipped.find((s) => s.kind === 'marketplace')?.reason).toMatch(/ard\.entries/);
  });

  it('emits a marketplace once an explicit type is configured', () => {
    const { surfaces } = collectArdSurfaces(
      projectWithMarketplace(VENDOR_CATALOG_TYPE),
      {}
    );
    expect(surfaces.map((s) => s.kind).sort((a, b) => a.localeCompare(b))).toEqual([
      'marketplace',
      'skill',
    ]);
  });

  it('skips an OKF bundle unless the author supplied an explicit type', () => {
    const { skipped } = collectArdSurfaces(
      { ...SKILLS_PROJECT, okf: { bundles: { handbook: { root: 'docs/handbook' } } } },
      {}
    );
    expect(skipped.find((s) => s.kind === 'okf-bundle')?.reason).toMatch(/ard\.entries/);
  });
});

/**
 * Emit and read back, in one place. Both callers ran the verb, then re-derived
 * the same output path and re-parsed the file with the same eslint-disabled
 * read — a jscpd clone, and two copies of a path convention that must agree
 * with the one `runArdEmit` was given.
 */
async function emitAndRead(root: string): Promise<{
  result: Awaited<ReturnType<typeof runArdEmit>>;
  manifest: { '@context'?: string; entries: Array<Record<string, unknown>> };
}> {
  const outputPath = safePath.join(root, 'out', 'ard.json');
  const result = await runArdEmit({ projectRoot: root, output: outputPath });
  const manifest = JSON.parse(readFileSync(outputPath, 'utf-8')) as {
    '@context'?: string;
    entries: Array<Record<string, unknown>>;
  };
  return { result, manifest };
}

describe('runArdEmit', () => {
  it('writes a manifest carrying every derived entry', async () => {
    const root = projectWithSkill(workDir, 'emits', CONFIG_YAML_WITH_ARD);

    const { result, manifest } = await emitAndRead(root);

    expect(result.entryCount).toBe(1);
    expect(manifest['@context']).toContain('agenticresourcediscovery.org');
    expect(manifest.entries[0]?.['identifier']).toBe(`urn:air:example.com:skills:${PUBLISHED_SKILL}`);
    expect(manifest.entries[0]?.['type']).toBe('application/ai-skill+md');
    expect(manifest.entries[0]?.['url']).toBe(`https://example.com/catalog/skills/${PUBLISHED_SKILL}`);
  });

  it('builds a document its own published schema accepts', async () => {
    // The Zod object matches what the command WRITES — the drift test only
    // proves the JSON file matches the Zod object.
    const root = projectWithSkill(workDir, 'schema-accepts', CONFIG_YAML_WITH_ARD);
    const { result } = await emitAndRead(root);

    expect(ARD_EMIT_REPORT_SCHEMA.safeParse(buildArdEmitReport(result, { strict: false })).success).toBe(true);
  });

  it('refuses when the project declares no `ard` block at all', async () => {
    const root = projectWith(workDir, 'no-ard', CONFIG_YAML_WITHOUT_ARD);
    await expect(
      runArdEmit({ projectRoot: root, output: safePath.join(root, 'ard.json') })
    ).rejects.toBeInstanceOf(ArdConfigMissingError);
  });

  it('refuses when no config file is found at all', async () => {
    const root = projectWith(workDir, 'bare', CONFIG_YAML_WITHOUT_ARD);
    removeConfigFile(root);
    await expect(
      runArdEmit({ projectRoot: root, output: safePath.join(root, 'ard.json') })
    ).rejects.toBeInstanceOf(ArdConfigMissingError);
  });
});

describe('runArdEmit — a config key VAT removed does not take the command down', () => {
  // 🚨 A real adopter carries `resources.metadata`, a key removed from the
  // schema in v0.1.16 and silently discarded ever since. When
  // `ResourcesConfigSchema` went strict, `vat ard emit` died at config load with
  // exit 2 — a command that never reads `resources:` — and the fix landed in the
  // shared loader, where no `ard` test could see it regress. This pins the
  // whole lane for THIS command: the manifest is written, the key is named on
  // stderr, and the exit is the success it always should have been.
  it('names the key on stderr, writes the manifest, and exits 0', async () => {
    const root = projectWithSkill(workDir, 'removed-key', CONFIG_YAML_WITH_ARD_AND_REMOVED_KEY);
    const { stderr, exitCalls } = await captureEmit(root);

    // Every ending exits through the code its report derives — 0 here.
    expect(exitCalls).toEqual([[0]]);
    expect(existsSync(safePath.join(root, 'out', 'ard.json'))).toBe(true);
    expect(stderr).toContain(`unrecognized key "${REMOVED_RESOURCES_KEY}"`);
    expect(stderr).toContain('Ignoring the unknown key(s) and continuing');
  });
});

describe('ardEmitCommand exit behaviour', () => {
  // 🚨 This case was named "when derivation fails" and handed a config with no
  // `ard:` block at all — the OTHER arm of exit 1, and one three cases below
  // already cover. The derivation arm, which is the half a CI author is most
  // likely to hit, was never executed: `ard.baseUrl` absent means no surface can
  // satisfy ARD's `url` XOR `data`, and that is a refusal, not a system error.
  it('exits 1 when a surface cannot be derived into a conformant entry', async () => {
    const root = projectWithSkill(workDir, 'exit-one-derivation', CONFIG_YAML_ARD_WITHOUT_BASE_URL);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let exitCalls: unknown[][] = [];
    let stderr = '';
    try {
      await ardEmitCommand({ projectRoot: root, output: safePath.join(root, 'ard.json') });
      // 🪤 Read the calls BEFORE restoring: `mockRestore()` resets the spy,
      // which clears `mock.calls` — asserting afterwards sees zero calls and
      // fails for a reason that has nothing to do with the code under test.
      exitCalls = exitSpy.mock.calls;
      stderr = errSpy.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(exitCalls).toEqual([[1]]);
    expect(stderr).toMatch(/ard\.baseUrl/);
  });
});

describe('collectArdSurfaces — config keys are cross-checked against discovery', () => {
  // 🚨 `ard emit` advertised every `skills.config` key with no existence check,
  // so a project with NO `skills/` directory and two config keys published two
  // entries carrying real URLs at exit 0, with nothing on stderr — a discovery
  // document that is entirely 404s. The `skipped` channel exists precisely so a
  // surface is never silently DROPPED; silently INVENTING one had no guard.
  it('skips a config key no discovered skill answers to', () => {
    const { surfaces, skipped } = collectArdSurfaces(SKILLS_PROJECT, { discoveredSkills: [] });

    expect(surfaces).toHaveLength(0);
    expect(skipped.find((s) => s.name === PUBLISHED_SKILL)?.reason).toMatch(/discover/i);
  });

  it('emits a config key that discovery confirms', () => {
    const { surfaces, skipped } = collectArdSurfaces(SKILLS_PROJECT, {
      discoveredSkills: [PUBLISHED_SKILL],
    });

    expect(surfaces.map((s) => s.name)).toEqual([PUBLISHED_SKILL]);
    expect(skipped.filter((s) => s.name === PUBLISHED_SKILL)).toHaveLength(0);
  });

  it('does not report an unpublished skill twice', () => {
    const { skipped } = collectArdSurfaces(SKILLS_PROJECT, { discoveredSkills: [] });

    expect(skipped.filter((s) => s.name === UNPUBLISHED_SKILL)).toHaveLength(1);
  });
});

describe('runArdEmit — a manifest never advertises a skill that is not there', () => {
  it('advertises nothing, and says why, for config keys with no SKILL.md', async () => {
    const root = projectWith(workDir, 'ghosts', CONFIG_YAML_WITH_ARD);
    const outputPath = safePath.join(root, 'out', 'ard.json');

    const result = await runArdEmit({ projectRoot: root, output: outputPath });

    expect(result.entryCount).toBe(0);
    expect(result.skipped.map((s) => s.name)).toContain(PUBLISHED_SKILL);
    expect(result.skipped[0]?.reason).toMatch(/discover/i);
  });

  it('omits an empty package.json `version` rather than emitting one', async () => {
    // 🚨 `"version": ""` reached the entry and emitted `"version": ""` at exit
    // 0 — a field asserting a version that is not one.
    const root = projectWithSkill(workDir, 'blank-version', CONFIG_YAML_WITH_ARD);
    writeFileSync(safePath.join(root, 'package.json'), '{"name":"x","version":""}\n', 'utf-8');

    const { result, manifest } = await emitAndRead(root);

    expect(result.entryCount).toBe(1);
    expect(manifest.entries[0]).not.toHaveProperty('version');
  });

  it('refuses a package.json that is not JSON rather than emitting an unversioned manifest', async () => {
    // "Absent" is the only shape that omits the version. A manifest that is
    // there and broken used to be read the same way — an entry with no
    // `version`, exit 0, from a tree npm itself cannot load.
    const root = projectWithSkill(workDir, 'broken-manifest', CONFIG_YAML_WITH_ARD);
    writeFileSync(safePath.join(root, 'package.json'), '{"name":"x",', 'utf-8');

    await expect(emitAndRead(root)).rejects.toThrow(/package\.json is not valid JSON/);
  });

  it.skipIf(LINKS === null)('refuses a package.json that is a link out of the project: its version would be published', async () => {
    const root = projectWithSkill(workDir, 'linked-manifest', CONFIG_YAML_WITH_ARD);
    writeFileSync(safePath.join(workDir, 'outside.json'), '{"name":"x","version":"9.9.9"}\n', 'utf-8');
    if (LINKS !== null) createSymlink(LINKS, '../outside.json', safePath.join(root, 'package.json'), 'file');

    await expect(emitAndRead(root)).rejects.toThrow(/package\.json is reached by a symbolic link/);
  });
});

describe('runArdEmit — which of the three absences it is', () => {
  // 🚨 `--project-root /nope/nothing/here` reported "No `ard:` configuration
  // found", prescribing an edit to a file in a directory that does not exist.
  // `loadConfig` returns `undefined` for both "no directory" and "no config
  // file", so the command had to stat the root itself to tell them apart.
  it('says the project root does not exist, and does not prescribe a config edit', async () => {
    const missing = safePath.join(workDir, 'definitely-not-here');

    await expect(
      runArdEmit({ projectRoot: missing, output: safePath.join(workDir, 'x.json') })
    ).rejects.toThrow(/does not exist/i);
  });

  it.skipIf(CANNOT_DENY_READS)('refuses a root the OS will not stat as INPUT_UNREADABLE, never as absent', async () => {
    const parent = safePath.join(workDir, 'untraversable-root');
    mkdirSyncReal(safePath.join(parent, 'project'), { recursive: true });
    chmodSync(parent, 0o000);
    try {
      const failure = await runArdEmit({ projectRoot: safePath.join(parent, 'project'), output: safePath.join(workDir, 'y.json') })
        .then(() => undefined, (error: unknown) => error);
      expect(refusalCodeOf(failure)).toBe('INPUT_UNREADABLE');
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it('says the config FILE is missing when the root exists but carries none', async () => {
    const root = projectWith(workDir, 'no-file', CONFIG_YAML_WITHOUT_ARD);
    removeConfigFile(root);

    await expect(
      runArdEmit({ projectRoot: root, output: safePath.join(root, 'ard.json') })
    ).rejects.toThrow(/vibe-agent-toolkit\.config\.yaml/);
  });

  it('still names the `ard:` block when the config exists without one', async () => {
    const root = projectWith(workDir, 'no-block', CONFIG_YAML_WITHOUT_ARD);

    await expect(
      runArdEmit({ projectRoot: root, output: safePath.join(root, 'ard.json') })
    ).rejects.toThrow(/`ard:`/);
  });
});

describe('ardEmitCommand — an --output the OS will not write', () => {
  it('publishes RUN_INCOMPLETE at exit 2, never INTERNAL_ERROR', async () => {
    const root = projectWithSkill(workDir, 'unwritable-output', CONFIG_YAML_WITH_ARD);
    // A FILE where the output's parent directory must be: the mkdir fails on every platform.
    writeFileSync(safePath.join(root, 'out'), 'not a directory\n');

    const { stdout, exitCalls } = await captureEmit(root, { format: 'json' });

    expect(exitCalls).toEqual([[2]]);
    const document = JSON.parse(stdout) as { status: string; error?: { code: string } };
    expect(document.status).toBe('error');
    expect(document.error?.code).toBe('RUN_INCOMPLETE');
  });
});

describe('ardEmitCommand exit codes agree with the help text', () => {
  // 🚨 The command's own help published exit 2 as "Unexpected internal
  // failure", yet EVERY config-shape mistake exits 2 — `ard.publisher: "My
  // Company"` produced the carefully-written adopter message at EXIT=2, so CI
  // reading 2 as a crash pages someone for a typo. The sibling
  // `vat okf validate` labels 2 "System error" and enumerates user-input causes
  // under it; that is the label this command now uses, and a missing config
  // FILE moves to 2 to match the sibling for the same condition.
  const exitCodeFor = async (root: string): Promise<unknown[][]> => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let calls: unknown[][] = [];
    try {
      await ardEmitCommand({ projectRoot: root, output: safePath.join(workDir, 'exit.json') });
      calls = exitSpy.mock.calls;
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    }
    return calls;
  };

  it('exits 2 when the project root does not exist', async () => {
    expect(await exitCodeFor(safePath.join(workDir, 'still-not-here'))).toEqual([[2]]);
  });

  it('exits 2 when no config file is found, as `vat okf validate` does', async () => {
    const root = projectWith(workDir, 'exit-two-file', CONFIG_YAML_WITHOUT_ARD);
    removeConfigFile(root);
    expect(await exitCodeFor(root)).toEqual([[2]]);
  });

  it('exits 1 when the config exists but declares no `ard:` block', async () => {
    const root = projectWith(workDir, 'exit-one-block', CONFIG_YAML_WITHOUT_ARD);
    expect(await exitCodeFor(root)).toEqual([[1]]);
  });

  it('exits 1 for BOTH arms the help puts under 1, and publishes both', () => {
    // 🚨 The commit footer said "a missing ARD config now exits 2", which is
    // false for the commonest case — a config file that exists with no `ard:`
    // block still exits 1. The RULE the code implements: exit 1 means VAT read
    // this project and produced no manifest by its own rules (no `ard:` block,
    // or a surface it could not derive); exit 2 means it never got that far (no
    // root, no config file, a config it cannot parse, an internal failure).
    // Pinned against the HELP, so the two cannot drift apart again.
    const emit = createArdCommand().commands.find((c) => c.name() === 'emit');
    let help = '';
    emit?.configureOutput({ writeOut: (chunk) => { help += chunk; } });
    emit?.outputHelp();

    const exitOneLine = help.split('\n').find((line) => line.includes('1 - ')) ?? '';
    expect(exitOneLine).toMatch(/`ard:` block/);
    expect(exitOneLine).toMatch(/derived/);
  });

  it('publishes exit 2 as a refusal naming its code, not an internal failure', () => {
    const emit = createArdCommand().commands.find((c) => c.name() === 'emit');
    // `helpInformation()` renders only the generated body — the Exit Codes
    // block lives in an `addHelpText('after')` hook, which only `outputHelp()`
    // runs. Asserting on the former would pass no matter what the block said.
    let help = '';
    emit?.configureOutput({ writeOut: (chunk) => { help += chunk; } });
    emit?.outputHelp();

    expect(help).toMatch(/2 - The command could not do its job/);
    expect(help).toMatch(/USAGE_INVALID/);
    expect(help).toMatch(/CONFIG_INVALID/);
    expect(help).not.toMatch(/Unexpected internal failure/);
  });
});

describe('collectArdSurfaces — the QUALIFIED override key outranks the bare one', () => {
  // 🚨 This site carried its own copy of the precedence rule, and neither copy
  // was pinned: two mutations reversing them to bare-first stayed green across
  // the whole suite. Here the rule decides EMITTABILITY — a marketplace is
  // advertised only if the block that wins carries a `type` — so a reversal
  // publishes, or hides, a surface with nothing on stderr to say so.
  const marketplaceOf = (config: ReturnType<typeof projectWithMarketplaceOverrides>) =>
    collectArdSurfaces(config, { discoveredSkills: [PUBLISHED_SKILL] });

  it('emits the marketplace when only the QUALIFIED block carries a type', () => {
    const { surfaces } = marketplaceOf(
      projectWithMarketplaceOverrides({
        [FIXTURE_MARKETPLACE]: { capabilities: ['FromBareKey'] },
        [QUALIFIED_MARKETPLACE_KEY]: { type: VENDOR_CATALOG_TYPE },
      })
    );
    expect(surfaces.map((s) => s.kind)).toContain('marketplace');
  });

  it('skips the marketplace when the QUALIFIED block carries none, whatever the bare one says', () => {
    const { surfaces, skipped } = marketplaceOf(
      projectWithMarketplaceOverrides({
        [FIXTURE_MARKETPLACE]: { type: VENDOR_CATALOG_TYPE },
        [QUALIFIED_MARKETPLACE_KEY]: { capabilities: ['FromQualifiedKey'] },
      })
    );
    expect(surfaces.map((s) => s.kind)).not.toContain('marketplace');
    expect(skipped.find((s) => s.kind === 'marketplace')?.reason).toMatch(/ard\.entries/);
  });
});

describe('runArdEmit — a bare override block that loses is NAMED, not dropped', () => {
  // The precedence rule is deterministic and documented, so this is not an
  // error. But the losing block is dead config the author cannot see is dead —
  // the same silence the ambiguity refusal exists to end.
  it('reports the shadowed bare key beside the qualified one that won', async () => {
    const root = projectWithSkill(workDir, 'shadowed', CONFIG_YAML_ARD_SHADOWED_KEYS);

    const { result, manifest } = await emitAndRead(root);

    expect(manifest.entries[0]?.['capabilities']).toEqual(['FromQualifiedKey']);

    expect(result.shadowed).toEqual([
      {
        kind: 'skill',
        name: PUBLISHED_SKILL,
        shadowedKey: PUBLISHED_SKILL,
        winningKey: `skill:${PUBLISHED_SKILL}`,
      },
    ]);
  });

  // 🪤 A fact on the result object nobody prints is the same silence in a new
  // place — the report has to reach the terminal, and only running the COMMAND
  // proves that it does.
  it('says so on stderr, and still exits 0', async () => {
    const root = projectWithSkill(workDir, 'shadowed-stderr', CONFIG_YAML_ARD_SHADOWED_KEYS);
    const { stderr, exitCalls } = await captureEmit(root);

    expect(stderr).toContain(`ard.entries.${PUBLISHED_SKILL}`);
    expect(stderr).toContain(`ard.entries."skill:${PUBLISHED_SKILL}"`);
    expect(exitCalls).toEqual([[0]]);
  });

  it('says so on stderr under --format json too, as the report carries it', async () => {
    const root = projectWithSkill(workDir, 'shadowed-stderr-json', CONFIG_YAML_ARD_SHADOWED_KEYS);
    const { stdout, stderr } = await captureEmit(root, { format: 'json' });

    const findings = (JSON.parse(stdout) as { findings: Array<{ code: string }> }).findings;
    expect(findings.length).toBeGreaterThan(0);
    for (const { code } of findings) expect(stderr).toContain(`[${code}]`);
  });
});

describe('runArdEmit — a dot segment never reaches a published address', () => {
  // 🚨 `ard.namespace: ".."` emitted `https://example.com/tenants/acme/<name>`
  // for a base of `…/acme/catalog` at exit 0: the manifest addressed one level
  // above where its own identifiers say the resources live.
  it('refuses a config whose namespace is a dot segment, and writes nothing', async () => {
    const root = projectWithSkill(workDir, 'dot-namespace', CONFIG_YAML_ARD_DOT_NAMESPACE);
    const outputPath = safePath.join(root, 'out', 'ard.json');

    await expect(runArdEmit({ projectRoot: root, output: outputPath })).rejects.toThrow(
      /namespace/i
    );
    expect(existsSync(outputPath)).toBe(false);
  });
});

describe('createArdCommand', () => {
  it('registers an `emit` subcommand', () => {
    const command = createArdCommand();
    expect(command.name()).toBe('ard');
    expect(command.commands.map((c) => c.name())).toContain('emit');
  });
});

/**
 * A run that advertises nothing has to be visible to a MACHINE.
 *
 * 🚨 `vat ard emit` over a config declaring `skills.config.ghost` with no
 * `skills/` directory wrote `{"entries":[]}`, printed `Wrote 0 ARD entries`, put
 * the reason on stderr and exited 0. A CI step that emits and publishes is
 * therefore GREEN over a discovery document advertising nothing, and there was
 * nothing on stdout to gate on: no `--format`, and the help's "Exit Codes"
 * section listed only `0 - Manifest written`, so a reader could not learn that
 * stderr may carry findings at exit 0.
 *
 * The empty manifest itself is a legal artifact and the default exit code stays
 * 0 — changing it would break every adopter whose repository legitimately
 * declares nothing yet. What is fixed is that the run now PUBLISHES what it
 * skipped, and says so in its own help.
 */
describe('ardEmitCommand — a zero-entry run is machine-readable and documented', () => {
  /** A config naming one skill that is on disk and one that is not. */
  const CONFIG_YAML_ARD_ONE_GHOST = [
    'skills:',
    '  include: ["skills/**/SKILL.md"]',
    '  config:',
    `    ${PUBLISHED_SKILL}: {}`,
    '    ghost-skill: {}',
    'ard:',
    `  publisher: ${FIXTURE_PUBLISHER}`,
    '  baseUrl: https://example.com/catalog',
    '',
  ].join('\n');

  /**
   * A project that opted into ARD and declares no surface at all.
   *
   * 🪤 Distinct from the ghost-skill fixture, and the distinction is what makes
   * the EMPTY arm of `--strict` testable: every other zero-entry fixture here
   * also skips a surface, so a case handed one of those exits 1 through the
   * skip branch and proves nothing about the empty one.
   */
  const CONFIG_YAML_ARD_NO_SURFACES = [
    'ard:',
    `  publisher: ${FIXTURE_PUBLISHER}`,
    '  baseUrl: https://example.com/catalog',
    '',
  ].join('\n');

  const reportFrom = (stdout: string): Record<string, unknown> =>
    JSON.parse(stdout) as Record<string, unknown>;
  const reportData = (report: Record<string, unknown>): Record<string, unknown> =>
    report['data'] as Record<string, unknown>;

  it('publishes the skip count beside a finding per skipped surface as JSON', async () => {
    const root = projectWith(workDir, 'json-empty', CONFIG_YAML_WITH_ARD);

    const { stdout } = await captureEmit(root, { format: 'json' });

    const report = reportFrom(stdout);
    expect(reportData(report)['entryCount']).toBe(0);
    expect(reportData(report)['skippedCount']).toBe(1);
    expect(report['examined']).toBe(1);
    expect(report['status']).toBe('findings');
    expect(report['findings']).toEqual([
      expect.objectContaining({
        code: 'ARD_SURFACE_SKIPPED',
        severity: 'warning',
        message: expect.stringContaining(`skipped skill "${PUBLISHED_SKILL}"`),
      }),
    ]);
  });

  // The count is the thing a CI step reads; the LIST is the thing a human then
  // acts on. Both, or the report answers "how many" and not "which".
  it('separates a manifest that advertises nothing from one that advertises something', async () => {
    const empty = projectWith(workDir, 'json-status-empty', CONFIG_YAML_WITH_ARD);
    const full = projectWithSkill(workDir, 'json-status-written', CONFIG_YAML_WITH_ARD);

    const emptyReport = reportFrom((await captureEmit(empty, { format: 'json' })).stdout);
    const fullReport = reportFrom((await captureEmit(full, { format: 'json' })).stdout);

    expect(reportData(emptyReport)['entryCount']).toBe(0);
    expect(reportData(fullReport)['entryCount']).toBe(1);
    expect(reportData(fullReport)['skippedCount']).toBe(0);
    expect(fullReport['status']).toBe('ok');
  });

  it('refuses an empty manifest — nothing examined is exit 1, not a clean pass', async () => {
    const root = projectWith(workDir, 'default-exit-empty', CONFIG_YAML_ARD_NO_SURFACES);

    const { exitCalls, stdout } = await captureEmit(root, { format: 'json' });

    // Nothing declared, nothing skipped: the denominator says so, and the writer
    // refuses a run that examined nothing, as it does for every report verb.
    expect(reportFrom(stdout)).toMatchObject({
      status: 'findings',
      examined: 0,
      findings: [expect.objectContaining({ code: 'RESOURCE_CHECK_BROKEN', severity: 'error' })],
      data: { entryCount: 0, skippedCount: 0 },
    });
    expect(exitCalls).toEqual([[1]]);
  });

  it('exits 1 under --strict when the manifest advertises nothing, skips or not', async () => {
    const root = projectWith(workDir, 'strict-empty', CONFIG_YAML_ARD_NO_SURFACES);

    const { exitCalls, stderr } = await captureEmit(root, { strict: true });

    expect(exitCalls).toEqual([[1]]);
    expect(stderr).toMatch(/--strict: the manifest advertises nothing/);
    // As the one finding line every finding prints as.
    expect(stderr).toMatch(/^ *error: --strict: the manifest advertises nothing.* \[[A-Z_]+\]$/mu);
  });

  // The other half of the same gate, and a DIFFERENT run shape: entries were
  // written, so an assertion that only knew the empty case would pass here
  // while the surface nobody can reach went unreported.
  it('exits 1 under --strict when a configured surface was skipped, entries or not', async () => {
    const root = projectWithSkill(workDir, 'strict-skipped', CONFIG_YAML_ARD_ONE_GHOST);

    const { exitCalls, stdout } = await captureEmit(root, { strict: true, format: 'json' });

    const report = reportFrom(stdout);
    expect(reportData(report)['entryCount']).toBe(1);
    expect(reportData(report)['skippedCount']).toBe(1);
    expect(exitCalls).toEqual([[1]]);
  });

  it('exits 0 under --strict when every configured surface was emitted', async () => {
    const root = projectWithSkill(workDir, 'strict-clean', CONFIG_YAML_WITH_ARD);

    expect((await captureEmit(root, { strict: true })).exitCalls).toEqual([[0]]);
  });

  // 🪤 Every case above calls the handler directly, which cannot see whether
  // Commander actually HANDS it the two new flags: an option declared
  // `--strict` that the handler reads as `options.strict` is one rename away
  // from a gate that is documented, tested and never reached. So this one
  // drives the parser.
  it('reaches the gate through the parsed command line, not just the handler', async () => {
    const root = projectWith(workDir, 'parsed-strict', CONFIG_YAML_WITH_ARD);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let exitCalls: unknown[][] = [];
    let stdout = '';
    let stderr = '';
    try {
      await createArdCommand().parseAsync(
        ['emit', '--project-root', root, '--output', safePath.join(root, 'out', 'ard.json'),
          '--format', 'json', '--strict'],
        { from: 'user' }
      );
      exitCalls = exitSpy.mock.calls;
      stdout = outSpy.mock.calls.map((call) => String(call[0])).join('');
      stderr = errSpy.mock.calls.map((call) => String(call[0])).join('');
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
      outSpy.mockRestore();
    }
    expect(reportData(reportFrom(stdout))['entryCount']).toBe(0);
    // 🪤 The exit code ALONE cannot see this: `process.exit` is mocked, so
    // Commander's own "unknown option" path exits 1 too — renaming the option
    // in the parser left this case green until it asserted on the message only
    // the gate writes.
    // The refusal is a FINDING in the published report now — the document and
    // the exit code say the same thing — rather than a stderr line beside a
    // report that still read `ok`.
    const strictFinding = (reportFrom(stdout)['findings'] as Array<{ code: string; message: string }>)
      .find((finding) => finding.code === 'ARD_STRICT_REFUSED');
    expect(strictFinding?.message).toMatch(/--strict: 1 configured surface was not advertised/);
    expect(stderr).not.toMatch(/unknown option/i);
    expect(exitCalls).toEqual([[1]]);
  });

  // 🪤 A gate nobody can find is the banner-addressed-to-a-human shape: the
  // behaviour is only useful if the contract is READABLE from `--help`, which
  // is where a CI author looks before writing the step.
  it('publishes the zero-entry case and its gate in the exit-code contract', () => {
    const help = emitHelpText();

    // Whole BLOCKS, not first lines: the contract wraps, and an assertion
    // scoped to one line would pass or fail on where the text breaks rather
    // than on what it says.
    const lines = help.split('\n');
    const zeroAt = lines.findIndex((line) => line.includes('0 - '));
    const oneAt = lines.findIndex((line) => line.includes('1 - '));
    const twoAt = lines.findIndex((line) => line.includes('2 - '));
    const exitZeroBlock = lines.slice(zeroAt, oneAt).join(' ');
    const exitOneBlock = lines.slice(oneAt, twoAt).join(' ');

    expect(exitZeroBlock).toMatch(/skip/i);
    // A block reaching no surface examined nothing: refused at 1, never a clean 0.
    expect(exitOneBlock).toMatch(/reaches no surface/i);
    expect(exitOneBlock).toMatch(/RESOURCE_CHECK_BROKEN/);
    expect(help).toMatch(/--strict/);
    expect(help).toMatch(/--format/);
  });
});

/**
 * A `--format json` run is a promise about a CHANNEL, not about the happy path.
 *
 * The rule this suite enforces — a caller that has a `--format` option MUST
 * publish its failure in that format — exists because a
 * CI wrapper reading stdout gets a parse error on top of whatever went wrong,
 * and has to guess at the second failure to find the first. `ard emit` honoured
 * it on the success path alone, and dropped it on every EXPECTED failure it
 * has — the commonest being the one each repository that never opted into ARD
 * hits on its first run.
 *
 * 🔑 The property is "no exit path is silent on stdout under `--format json`",
 * asserted over every exit path the command has rather than over the one that
 * prompted it, which would pin the instance.
 *
 * ⚠️ The third case was written as a CONTROL — an arm expected to pass already,
 * because it exits 2 and exit 2 was believed to route through the
 * last-resort failure handler, which honoured the format. It failed with the other two.
 * Both `ArdConfigMissingError` codes leave through one inline `return`, so the
 * "unexpected failure" handler was never on this path at all and the defect was
 * a third wider than the reasoning that found it. The arm stays, now as a case
 * rather than a control: a control that fails is telling you the model was
 * wrong, and the assertion's own reachability is established by the success-path
 * JSON tests above.
 */
describe('ardEmitCommand — every exit path honours --format json', () => {
  const exitPaths = [
    {
      path: 'the project declares no `ard` block',
      root: (): string => projectWith(workDir, 'json-no-ard-block', CONFIG_YAML_WITHOUT_ARD),
      exitCode: 1,
      // A finding about the PROJECT — it used to be the envelope's ERROR branch
      // at exit 1, a document and a code that disagreed.
      status: 'findings',
    },
    {
      path: 'a surface cannot be derived into a conformant entry',
      root: (): string =>
        projectWithSkill(workDir, 'json-derivation-fails', CONFIG_YAML_ARD_WITHOUT_BASE_URL),
      exitCode: 1,
      status: 'findings',
    },
    {
      // Once the control: this path was believed to reach the format-honouring
      // failure handler. It now ends through the writer's refusal.
      path: 'no config file is found at all',
      root: (): string => {
        const root = projectWith(workDir, 'json-no-config', CONFIG_YAML_WITHOUT_ARD);
        removeConfigFile(root);
        return root;
      },
      exitCode: 2,
      status: 'error',
    },
  ] as const;

  it.each(exitPaths)('publishes a JSON document when $path', async ({ root, exitCode, status }) => {
    const { stdout, exitCalls } = await captureEmit(root(), { format: 'json' });

    expect(exitCalls).toEqual([[exitCode]]);
    expect(stdout).not.toBe('');
    // Parseable, not merely non-empty: the failure this closes is a consumer's
    // `jq` choking, which an unparseable byte would reproduce exactly.
    expect(() => JSON.parse(stdout) as unknown).not.toThrow();
    const report = JSON.parse(stdout) as ExitDeterminingDocument;
    expect(report).toMatchObject({ status });
    // The code is the one the published document derives, on every path.
    expect(exitCodeForReport(report)).toBe(exitCode);
  });
});
