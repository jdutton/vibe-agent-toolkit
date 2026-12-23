import { buildEvidence, type EvidenceRecord } from '@vibe-agent-toolkit/agent-skills';
import { shownUrl } from '@vibe-agent-toolkit/utils';

/**
 * Scan an MCP config object for server runtime requirements.
 * Each server with a `command` field yields an MCP_SERVER_COMMAND record;
 * each server with a `url` field yields an MCP_SERVER_URL record, without the URL's login or query,
 * where such a config holds its key.
 */
export function scanMcpConfig(
  config: Record<string, unknown>,
  filePath: string,
  locationRoot: string,
): EvidenceRecord[] {
  const evidence: EvidenceRecord[] = [];

  const servers = config['mcpServers'];
  if (!servers || typeof servers !== 'object') return evidence;

  for (const [serverName, serverConfig] of Object.entries(servers as Record<string, unknown>)) {
    if (!serverConfig || typeof serverConfig !== 'object') continue;
    const sc = serverConfig as Record<string, unknown>;

    const command = sc['command'];
    if (typeof command === 'string') {
      evidence.push(
        buildEvidence(
          'MCP_SERVER_COMMAND',
          filePath,
          locationRoot,
          `MCP server "${serverName}" command: ${command}`,
        ),
      );
    }

    const url = sc['url'];
    if (typeof url === 'string') {
      evidence.push(
        buildEvidence(
          'MCP_SERVER_URL',
          filePath,
          locationRoot,
          `MCP server "${serverName}" url: ${shownUrl(url)}`,
        ),
      );
    }
  }

  return evidence;
}
