/**
 * withProviderScope teardown semantics (item 4 slice 3, review round 3):
 * without onDisposeError, a failing provider dispose rejects the whole
 * scope with AggregateError AFTER fn() settled — the exact post-settle
 * rejection JobManager's trackTask pause guard must survive.
 */
import { describe, it, expect } from 'vitest';
import { resolveParticipants, withProviderScope } from './factory.js';

describe('withProviderScope teardown', () => {
  it('throws AggregateError when a provider dispose fails', async () => {
    // Registration happens in resolveParticipants (not createProvider):
    // onProvider patches the registered instance's dispose, so the
    // teardown below exercises the real scope path JobManager uses.
    let caught: unknown;
    try {
      await withProviderScope(async () => {
        await resolveParticipants(['x'], { x: { transport: 'mock' } }, undefined, {
          onProvider: (p) => {
            p.dispose = async () => { throw new Error('dispose boom'); };
          },
        });
        return 'ok';
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).message).toMatch('Provider resource cleanup failed');
    expect((caught as AggregateError).errors).toHaveLength(1);
  });

  it('resolves when dispose is clean', async () => {
    await expect(withProviderScope(async () => {
      await resolveParticipants(['x'], { x: { transport: 'mock' } });
      return 'ok';
    })).resolves.toBe('ok');
  });
});
