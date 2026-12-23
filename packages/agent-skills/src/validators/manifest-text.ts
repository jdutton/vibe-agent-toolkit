import { openForReadingSync } from '@vibe-agent-toolkit/utils/io';

/**
 * The text of a manifest an author wrote.
 *
 * @throws an `EFTYPE` errno for a named pipe, socket or device, unread: it could be waited on for ever
 */
export function readManifestText(path: string): string {
	const reader = openForReadingSync(path);
	try {
		return reader.readAll().toString('utf-8');
	} finally {
		reader.close();
	}
}
