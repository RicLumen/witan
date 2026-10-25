/**
 * Role-key migration (round-5 item P1): role calls moved from
 * `phase<N>:...` keys to the disjoint `role:...` namespace, so no
 * participant id can ever collide with a role key. Old checkpoints
 * carry the old keys; validateCheckpoint translates them.
 */
import { describe, expect, it } from 'vitest';
import { migrateRoleKey } from './checkpoint.js';

describe('migrateRoleKey', () => {
  it('renames every old-scheme role key to the role: namespace', () => {
    const cases: [string, string][] = [
      ['phase2:tiebreak', 'role:phase2:tiebreak'],
      ['phase3:gray', 'role:phase3:gray'],
      ['phase4:d-01:advocate', 'role:phase4:d-01:advocate'],
      ['phase4:d-01:critic', 'role:phase4:d-01:critic'],
      ['phase4:d-01:fix', 'role:phase4:d-01:fix'],
      ['phase4:d-01:fixReview', 'role:phase4:d-01:fixReview'],
      ['phase4:d-01:riskDisposition', 'role:phase4:d-01:riskDisposition'],
      ['phase5:decider', 'role:phase5:decider'],
      ['phase5:riskDisposition', 'role:phase5:riskDisposition'],
      ['phase6:revise', 'role:phase6:revise'],
      ['phase6:review', 'role:phase6:review'],
      ['phase6:authorize', 'role:phase6:authorize'],
    ];
    for (const [oldKey, newKey] of cases) {
      expect(migrateRoleKey(oldKey, ['alice', 'bob', 'carol'])).toBe(newKey);
    }
  });

  it('keeps phase2:tiebreak as the ballot key when a deliberator is named tiebreak', () => {
    expect(migrateRoleKey('phase2:tiebreak', ['alice', 'tiebreak', 'carol'])).toBe('phase2:tiebreak');
    expect(migrateRoleKey('phase2:tiebreak', ['alice', 'bob', 'carol'])).toBe('role:phase2:tiebreak');
  });

  it('migrates the round-5 intermediate tiebreak key, with the same ballot exception (round-6 item P1)', () => {
    expect(migrateRoleKey('phase2:tiebreak:decider', ['alice', 'bob', 'carol'])).toBe('role:phase2:tiebreak');
    expect(migrateRoleKey('phase2:tiebreak:decider', ['alice', 'tiebreak:decider', 'carol'])).toBe('phase2:tiebreak:decider');
  });

  it('leaves participant keys and unknown keys untouched', () => {
    expect(migrateRoleKey('phase1:alice', ['alice'])).toBe('phase1:alice');
    expect(migrateRoleKey('phase2:org:bob', ['org:bob'])).toBe('phase2:org:bob');
    expect(migrateRoleKey('phase6:carol:r2', ['carol'])).toBe('phase6:carol:r2');
    expect(migrateRoleKey('role:phase2:tiebreak', ['alice'])).toBe('role:phase2:tiebreak');
    expect(migrateRoleKey('phase9:mystery', ['alice'])).toBe('phase9:mystery');
  });
});
