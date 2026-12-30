/** The maps the README shows, as an adopter would copy them, so that none goes stale. */

import { readFileSync } from 'node:fs';

import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';

const README = readFileSync(resolveFromImportMeta(import.meta.url, '../README.md'), 'utf8');

/** The text of each `ts` block that defines a map, in the README's order. */
export const README_MAPS: readonly string[] = [...README.matchAll(/^```(?:ts|typescript)\r?\n([\s\S]*?)^```/gm)].flatMap(([, code = '']) => (code.includes('defineMap({') ? [code] : []));
