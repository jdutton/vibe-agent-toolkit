import { describe, expect, it, vi } from 'vitest';

import { locationRoot } from '../src/utils.js';

describe('locationRoot', () => {
  it('is the root it is given, or the current directory at the call when there is none', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/planted/cwd');
    try {
      expect(locationRoot('/project')).toBe('/project');
      expect(cwd).not.toHaveBeenCalled();
      expect(locationRoot(undefined)).toBe('/planted/cwd');
    } finally {
      cwd.mockRestore();
    }
  });
});
