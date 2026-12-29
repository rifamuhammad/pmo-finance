import { afterEach, expect, it, vi } from 'vitest';
import { enforceSeparationOfDuties, isSelfApprovalAllowed } from '../middleware/auth.js';

afterEach(() => { vi.unstubAllEnvs(); });

it.each(['production', 'staging', ''])('blocks self approval even with the flag in %s', mode => {
  vi.stubEnv('NODE_ENV', mode);
  vi.stubEnv('ALLOW_SELF_APPROVAL', 'true');
  expect(isSelfApprovalAllowed()).toBe(false);
  expect(() => enforceSeparationOfDuties('creator', 'creator')).toThrow(/Pemisahan/);
  expect(() => enforceSeparationOfDuties('creator', 'other')).not.toThrow();
});
