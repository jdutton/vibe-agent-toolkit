import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { classifyFsFault, type FsSide, isFsFaultError, issueLocation } from '@vibe-agent-toolkit/utils';

import { isMachineFault } from '../packaging-errors.js';

import { materializeIssue } from './rule-engine/index.js';

/**
 * The `SCAN_PATH_UNREADABLE` finding for a path of a skill's tree the system would not show, for a check that
 * goes on without it.
 *
 * @param error - What the listing or the probe threw
 * @param at - The caller's side, what it was doing, the path it asked for, what its answer now lacks, and the root of every location
 * @throws The classified fault when the machine ran out: that says nothing about the skill
 */
export function unreadablePathIssue(
  error: unknown,
  at: { readonly side: FsSide; readonly action: string; readonly path: string; readonly lacks: string; readonly locationRoot: string },
): ValidationIssue {
  const fault = classifyFsFault(error, { side: at.side, origin: 'content', action: at.action, path: at.path });
  if (!isFsFaultError(fault) || isMachineFault(fault)) throw fault;
  const location = issueLocation(fault.path ?? at.path, at.locationRoot) || '.';
  return materializeIssue('SCAN_PATH_UNREADABLE', { location, detail: `${location}: listing refused with ${fault.errno}; ${at.lacks}` });
}
