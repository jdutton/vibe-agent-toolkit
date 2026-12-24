/**
 * The verbs loaded only when they run: one whose module lost its export says which, where a static
 * import would have, and each is one `vat doctor` reaches through a group it loads.
 */

import { describe, expect, it, vi } from 'vitest';

import { COMMAND_LOADERS, LAZY_VERB_LOADERS } from '../src/command-loaders.js';
import { lazyAction } from '../src/utils/optional-backend.js';

vi.mock('../src/commands/resources/validate.js', () => ({ validateCommand: undefined }));

describe('LAZY_VERB_LOADERS', () => {
  it('a module without its action is an error naming the file and the export, from the loader and from the command', async () => {
    const load = LAZY_VERB_LOADERS.resources.validate;
    const said = "The module './commands/resources/validate.js' does not provide an export named 'validateCommand'";

    await expect(load()).rejects.toThrow(said);
    await expect(lazyAction('resources validate', null, load)(undefined, {})).rejects.toThrow(said);
  });

  it('is keyed by commands vat doctor loads', () => {
    expect(Object.keys(LAZY_VERB_LOADERS).filter((group) => !Object.hasOwn(COMMAND_LOADERS, group))).toEqual([]);
  });
});
