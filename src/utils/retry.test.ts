/**
 * withRetry must never replace a SecurityFailure (or a resume refusal)
 * with an AbortError merely because the run signal aborted concurrently
 * (round-3 item 4): security takes priority over pause, and a refusal
 * must reach the refusal branch, not the pause branch.
 */
import { describe, expect, it } from 'vitest';
import { withRetry } from './retry.js';
import { SecurityFailure } from '../admission/security.js';
import { ResumeRefusedError } from '../deliberation/checkpoint.js';

describe('withRetry security/refusal priority', () => {
  it('does not replace SecurityFailure with AbortError when the signal aborts mid-attempt', async () => {
    const controller = new AbortController();
    await expect(withRetry(async () => {
      controller.abort();
      throw new SecurityFailure('breach');
    }, { signal: controller.signal })).rejects.toThrow(SecurityFailure);
  });

  it('does not replace ResumeRefusedError with AbortError when the signal aborts mid-attempt', async () => {
    const controller = new AbortController();
    await expect(withRetry(async () => {
      controller.abort();
      throw new ResumeRefusedError('refusing resume');
    }, { signal: controller.signal })).rejects.toThrow(ResumeRefusedError);
  });
});
