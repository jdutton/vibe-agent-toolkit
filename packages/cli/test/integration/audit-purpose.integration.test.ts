/**
 * Whose files an audit says it reads: `--user` walks what Claude installed, any other audit a path the
 * operator gave. The place counters cannot tell the two apart, so the purposes are taken where they are stated.
 */

import type * as ClaudeMarketplace from '@vibe-agent-toolkit/claude-marketplace';
import { safePath } from '@vibe-agent-toolkit/utils';
import { plantFiles, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { auditCommand } from '../../src/commands/audit.js';

const stated = vi.hoisted(() => new Set<string>());
vi.mock('@vibe-agent-toolkit/claude-marketplace', async (importOriginal) => {
  const real = await importOriginal<typeof ClaudeMarketplace>();
  const stating = <T extends { purpose: string }, R>(kind: string, extract: (path: string, options: T) => R) => (path: string, options: T): R => {
    stated.add(`${kind} ${options.purpose}`);
    return extract(path, options);
  };
  return {
    ...real,
    extractClaudePluginInventory: stating('plugin', real.extractClaudePluginInventory),
    extractClaudeMarketplaceInventory: stating('marketplace', real.extractClaudeMarketplaceInventory),
  };
});

const scratch = tempDirTracker('audit-purpose-');
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  stated.clear();
  scratch.cleanupAll();
});

/** A marketplace holding one plugin, and that plugin holding a skill at its root and one below. */
function plantMarketplace(directory: string): void {
  const skill = (name: string): string => `---\nname: ${name}\ndescription: A skill that is here to be audited, and does nothing else.\n---\n\n# ${name}\n`;
  plantFiles(directory, {
    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'shop', owner: { name: 'me' }, plugins: [{ name: 'one', source: './plugins/one' }] }),
    'plugins/one/.claude-plugin/plugin.json': JSON.stringify({ name: 'one', version: '1.0.0', description: 'One.' }),
    'plugins/one/SKILL.md': skill('one'),
    'plugins/one/skills/two/SKILL.md': skill('two'),
  });
}

/** Run the verb up to where it would end the process. */
async function audit(...args: Parameters<typeof auditCommand>): Promise<void> {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const ended = new Error('the verb ended');
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw ended;
  });
  await auditCommand(...args).catch((error: unknown) => {
    if (error !== ended) throw error;
  });
}

describe('the purpose an audit states for a plugin and a marketplace', () => {
  it('is claudeSettings for everything --user reaches', async () => {
    const claude = scratch.create();
    plantMarketplace(safePath.join(claude, 'plugins/marketplaces/shop'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    await audit(undefined, { user: true });
    expect([...stated]).toEqual(['plugin claudeSettings']);
  });

  it('is operatorPath for a path given to it', async () => {
    const shop = scratch.create();
    plantMarketplace(shop);
    await audit(shop, {});
    expect([...stated].toSorted((a, b) => a.localeCompare(b))).toEqual(['marketplace operatorPath', 'plugin operatorPath']);
  });
});
