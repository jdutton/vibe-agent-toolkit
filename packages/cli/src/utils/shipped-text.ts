import { openForReading } from '@vibe-agent-toolkit/utils/io';

/**
 * The text of a file that ships byte for byte, for a check to judge as Claude will read it: as UTF-8, a
 * byte-order mark kept.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread; what the open or the read throws otherwise
 */
export async function readShippedText(path: string): Promise<string> {
  const reader = await openForReading(path);
  try {
    return (await reader.readAll()).toString('utf-8');
  } finally {
    await reader.close();
  }
}
