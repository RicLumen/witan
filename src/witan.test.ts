import { describe, it, expect } from 'vitest';
import { deliberate, type DeliberationOptions } from './deliberation/protocol.js';
import { MockProvider } from './providers/mock.js';
import { createProvider, resolveParticipants } from './providers/factory.js';
import { QuotaScheduler, QuotaExceededError } from './deliberation/scheduler.js';
import type { ParticipantConfig, WitanConfig } from './config/types.js';
import { extractJsonBlock, parseActionItems, parseDecision, parseVerification, takeJsonBlock } from './deliberation/output.js';
import { loadConfig, validateConfig } from './config/loader.js';

function testConfig(): WitanConfig {
  return {
    version: 1,
    participants: {
      'alice': { transport: 'mock' },
      'bob': { transport: 'mock' },
      'carol': { transport: 'mock' },
    },
    roles: {
      deliberators: ['alice', 'bob'],
      decider: 'carol',
      summarizer: 'carol',
      verifier: 'alice',
    },
    deliberation: { max_rounds: 2 },
  };
}

const summaryJson = (candidates: unknown[]) =>
  `总结文本\n\`\`\`json\n${JSON.stringify({ conclusion: '总结结论', candidates })}\n\`\`\``;
const verifyJson = (passed: boolean, issues: string[] = []) =>
  `核验意见\n\`\`\`json\n${JSON.stringify({ passed, issues, corrected_summary: '' })}\n\`\`\``;
const decideJson = (approved: unknown[], confidence = 'high', dissent: string[] = []) =>
  `决断\n\`\`\`json\n${JSON.stringify({ conclusion: '做 X', confidence, dissent, approved_actions: approved })}\n\`\`\``;

function scripted(create: (id: string, cfg: ParticipantConfig) => MockProvider): DeliberationOptions {
  return { createProvider: create as DeliberationOptions['createProvider'] };
}

describe('deliberation protocol', () => {
  it('R02: round requests are fresh — own previous reply only, no older rounds', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 3 };
    config.roles.deliberators = ['alice', 'bob', 'carol'];
    config.roles.summarizer = 'carol';
    config.roles.verifier = 'carol';
    config.roles.decider = 'carol';
    const mocks = new Map<string, MockProvider>();
    const result = await deliberate('MARKER-TOPIC', config, scripted((id) => {
      const m = new MockProvider(id, {
        replies: (i) => {
          // carol also covers summarize/verify/decide (calls 3,4,5) — those need valid JSON.
          if (id === 'carol' && i === 3) return summaryJson([]);
          if (id === 'carol' && i === 4) return verifyJson(true);
          if (id === 'carol' && i === 5) return decideJson([]);
          return `REPLY-${id}-round${i + 1}-UNIQUE`;
        },
      });
      mocks.set(id, m);
      return m;
    }));

    expect(result.status).toBe('completed');
    expect(result.rounds).toHaveLength(3);

    // Round 1: blind — no opponent content anywhere in the request.
    for (const [, m] of mocks) {
      const req = JSON.stringify(m.calls[0].messages);
      expect(req).not.toMatch(/REPLY-(alice|bob|carol)-/);
      expect(req).toMatch(/MARKER-TOPIC/);
    }

    // Rounds 2-3: immediately previous round only, including the
    // recipient's own reply. Older rounds stay out.
    for (const [id, m] of mocks) {
      for (let r = 1; r < 3; r++) {
        const req = JSON.stringify(m.calls[r].messages);
        expect(req).toMatch(/你自己上一轮/);
        expect(req).not.toContain(`REPLY-${id}-round${r + 1}`);
        const markers = [...req.matchAll(/REPLY-(alice|bob|carol)-round(\d+)-UNIQUE/g)];
        const own = markers.filter((match) => match[1] === id);
        expect(own).toHaveLength(1);
        expect(Number(own[0][2])).toBe(r);
        const others = markers.filter((match) => match[1] !== id);
        expect(others.length).toBeGreaterThan(0);
        for (const [, , roundNum] of markers) {
          expect(Number(roundNum)).toBe(r);
        }
      }
    }
  });

  it('omitted max_rounds defaults to 2', async () => {
    const config = testConfig();
    delete config.deliberation;
    const result = await deliberate('topic', config, scripted((id) => new MockProvider(id)));
    expect(result.rounds).toHaveLength(2);
  });

  it('R04: verifier unavailable → verification skipped and marked, not faked', async () => {
    const config = testConfig(); // verifier = alice
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'alice') return new MockProvider(id, { available: false, unavailableReason: 'no_auth' });
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: [
            summaryJson([{ title: 'T', detail: 'D', owner: 'executor', verification: 'V' }]),
            decideJson([{ title: 'T', detail: 'D', owner: 'executor', verification: 'V' }]),
          ],
        });
      }
      return new MockProvider(id);
    }));
    // alice is a deliberator too → only bob deliberates
    expect(result.participants).toEqual(['bob']);
    expect(result.verification.status).toBe('skipped');
    expect(result.stages.find((s) => s.stage === 'verify')?.status).toBe('skipped');
    expect(result.actionItems).toHaveLength(1); // decider still approved
  });

  it('R04: decider unavailable → blocked before spending', async () => {
    const config = testConfig(); // decider = carol
    const mocks = new Map<string, MockProvider>();
    const result = await deliberate('topic', config, scripted((id) => {
      const m = id === 'carol'
        ? new MockProvider(id, { available: false, unavailableReason: 'no_auth' })
        : new MockProvider(id);
      mocks.set(id, m);
      return m;
    }));
    expect(result.status).toBe('blocked');
    // No model calls at all: deliberators never ran.
    for (const [, m] of mocks) expect(m.calls).toHaveLength(0);
  });

  it('R04: summarizer unavailable → decider covers, marked as fallback', async () => {
    const config = testConfig();
    config.roles.summarizer = 'alice';
    config.roles.verifier = 'bob';
    // alice unavailable → summarizer falls back to decider (carol)
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'alice') return new MockProvider(id, { available: false });
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: [
            summaryJson([]),
            decideJson([]),
          ],
        });
      }
      if (id === 'bob') return new MockProvider(id, { replies: [verifyJson(true)] });
      return new MockProvider(id);
    }));
    const sumStage = result.stages.find((s) => s.stage === 'summarize');
    expect(sumStage?.detail).toMatch(/fallback/);
    expect(result.status).toBe('completed');
  });

  it('R03: a deliberator failing mid-run degrades, others continue', async () => {
    const config = testConfig();
    config.roles.deliberators = ['alice', 'bob'];
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'alice') return new MockProvider(id, { failOnCall: new Set([1]) }); // fails round 2
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: [summaryJson([]), verifyJson(true), decideJson([])],
        });
      }
      return new MockProvider(id); // bob ok
    }));
    expect(result.status).toBe('partial');
    const round2 = result.rounds[1];
    expect(round2.responses.find((r) => r.participant === 'alice')?.ok).toBe(false);
    expect(round2.responses.find((r) => r.participant === 'bob')?.ok).toBe(true);
    // Rounds preserved despite the failure.
    expect(result.rounds).toHaveLength(2);
  });

  it('R07: verifier opposes and decider rejects → final list empty, not the draft', async () => {
    const config = testConfig();
    const draft = [{ title: 'DELETE DATA', detail: 'rm -rf', owner: 'executor', verification: 'none' }];
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'carol') {
        return new MockProvider(id, {
          replies: [
            summaryJson(draft), // summarizer proposes
            decideJson([], 'high', ['行动有争议，未批准']), // decider rejects everything
          ],
        });
      }
      if (id === 'alice') return new MockProvider(id, { replies: [verifyJson(false, ['行动超出辩论范围'])] });
      return new MockProvider(id);
    }));
    expect(result.verification.status).toBe('failed');
    expect(result.verification.issues).toContain('行动超出辩论范围');
    expect(result.actionItems).toEqual([]); // NOT the draft
    expect(result.decision.dissent).toContain('行动有争议，未批准');
  });

  it('R08: no substring guessing — confidence and pass/fail come from JSON', async () => {
    const config = testConfig();
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'carol') {
        return new MockProvider(id, {
          // Text mentions "high" but JSON says low.
          replies: [
            '总结：high 风险已识别\n```json\n{"candidates": []}\n```',
            '决断：注意 high 风险\n```json\n{"conclusion": "c", "confidence": "low", "dissent": [], "approved_actions": []}\n```',
          ],
        });
      }
      if (id === 'alice') {
        // Text says "不应标记为核验通过" but JSON says passed:false.
        return new MockProvider(id, {
          replies: ['核验意见：不应标记为核验通过\n```json\n{"passed": false, "issues": ["x"], "corrected_summary": ""}\n```'],
        });
      }
      return new MockProvider(id);
    }));
    expect(result.verification.status).toBe('failed');
    expect(result.decision.confidence).toBe('low');
  });

  it('R08/R20: unparseable outputs produce explicit unknown, not silent pass', async () => {
    const config = testConfig();
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'carol') {
        return new MockProvider(id, { replies: ['纯文本总结，没有 JSON', '纯文本决断，没有 JSON'] });
      }
      if (id === 'alice') return new MockProvider(id, { replies: ['纯文本核验'] });
      return new MockProvider(id);
    }));
    expect(result.verification.status).toBe('unknown');
    expect(result.decision.confidence).toBe('unknown');
    expect(result.actionItems).toEqual([]);
    expect(result.parseErrors.length).toBeGreaterThan(0);
  });

  it('keeps one anonymous label per deliberator for the whole run', async () => {
    const config = testConfig();
    config.participants = {
      alice: { transport: 'mock' }, bob: { transport: 'mock' }, carol: { transport: 'mock' },
      sam: { transport: 'mock' }, vera: { transport: 'mock' }, dee: { transport: 'mock' },
    };
    config.roles = { deliberators: ['alice', 'bob', 'carol'], summarizer: 'sam', verifier: 'vera', decider: 'dee' };
    config.deliberation = { max_rounds: 3 };
    const mocks = new Map<string, MockProvider>();
    const result = await deliberate('topic', config, {
      createProvider: (id) => {
        const replies = id === 'sam' ? [summaryJson([])]
          : id === 'vera' ? [verifyJson(true)]
          : id === 'dee' ? [decideJson([])]
          : (i: number) => `TEXT-${id}-${i}`;
        const provider = new MockProvider(id, { replies });
        mocks.set(id, provider);
        return provider;
      },
    });
    expect(Object.keys(result.participantLabels).sort()).toEqual(['alice', 'bob', 'carol']);
    expect(new Set(Object.values(result.participantLabels)).size).toBe(3);
    const bobLabel = result.participantLabels.bob;
    const round2 = mocks.get('alice')!.calls[1].messages[0].content;
    const round3 = mocks.get('alice')!.calls[2].messages[0].content;
    expect(round2).toContain(bobLabel);
    expect(round3).toContain(bobLabel);
    expect(round2).toContain('TEXT-bob-0');
    expect(round2).toContain('TEXT-alice-0');
    expect(round2).not.toContain('TEXT-bob-1');
    expect(round3).toContain('TEXT-alice-1');
    expect(round3).toContain('TEXT-bob-1');
    expect(round3).not.toContain('TEXT-alice-0');
    expect(round3).not.toContain('TEXT-bob-0');
    expect(round2).not.toMatch(/### (alice|bob|carol)/);
    for (const id of ['sam', 'vera', 'dee']) {
      const text = mocks.get(id)!.calls[0].messages[0].content;
      expect(text).toContain(`### ${bobLabel}`);
      expect(text).not.toMatch(/### (alice|bob|carol)/);
      expect(text).not.toContain(JSON.stringify(result.participantLabels));
    }
  });

  it('keeps decider actions when only the summarizer JSON fails', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    const action = { title: 'Ship', detail: 'Do the thing', owner: 'executor', verification: 'Check it' };
    const result = await deliberate('topic', config, scripted((id) => {
      if (id === 'carol') return new MockProvider(id, { replies: ['总结坏了，没有 JSON', decideJson([action])] });
      if (id === 'alice') return new MockProvider(id, { replies: ['alice round', verifyJson(true)] });
      return new MockProvider(id, { replies: ['bob round'] });
    }));
    expect(result.summaryStatus).toBe('partial');
    expect(result.status).toBe('partial');
    expect(result.parseErrors.some((e) => e.startsWith('summarizer'))).toBe(true);
    expect(result.verification.status).toBe('passed');
    expect(result.actionItems).toEqual([expect.objectContaining({ title: 'Ship', owner: 'executor' })]);
  });
});

describe('output parsing', () => {
  it('R20: invalid action items are dropped with errors, never promoted', () => {
    const errors: string[] = [];
    const items = parseActionItems(
      [null, 42, 'text', {}, { owner: 'arbitrary-route', title: 'x' }, { title: 'ok', detail: 'do it', verification: 'check it', owner: 'executor' }],
      errors,
      'test'
    );
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('ok');
    expect(errors.length).toBeGreaterThanOrEqual(5);
  });

  it('extractJsonBlock distinguishes a missing fence from invalid JSON', () => {
    expect(extractJsonBlock('no json here')).toEqual({ ok: false, reason: 'missing' });
    expect(extractJsonBlock('```json\n{"a":1}')).toEqual({ ok: false, reason: 'missing' });
    const invalid: string[] = [];
    expect(takeJsonBlock('```json\n{ not json }\n```', invalid, 'phase1:alice')).toBeNull();
    expect(invalid).toEqual(['phase1:alice: invalid JSON']);
    const missing: string[] = [];
    expect(takeJsonBlock('plain text', missing, 'phase1:alice')).toBeNull();
    expect(missing).toEqual(['phase1:alice: no ```json block found']);
  });

  it('extractJsonBlock keeps a ```typescript sample inside a JSON string', () => {
    const value = {
      direction: '示例',
      proposal: '见：\n```typescript\nconst x = 1;\n```\n继续',
      summary: 'ok',
    };
    const text = '说明\n```json\n' + JSON.stringify(value, null, 2) + '\n```\n尾部';
    const block = extractJsonBlock(text);
    expect(block.ok).toBe(true);
    if (!block.ok) return;
    expect(block.value).toMatchObject({ proposal: value.proposal, summary: 'ok' });
  });

  it('parseVerification rejects non-boolean passed', () => {
    const errors: string[] = [];
    const v = parseVerification({ passed: 'yes' }, errors);
    expect(v.status).toBe('unknown');
    expect(errors.length).toBeGreaterThan(0);
  });

  it('parseDecision validates confidence enum', () => {
    const errors: string[] = [];
    const d = parseDecision({ conclusion: 'c', confidence: 'extreme', dissent: [], approved_actions: [] }, errors);
    expect(d.confidence).toBe('unknown');
  });
});

describe('v1 call deadline', () => {
  it('records a stalled participant as a failed attempt and finishes', async () => {
    const config = testConfig();
    config.deliberation = { max_rounds: 1 };
    config.participants = { alice: { transport: 'mock', call_timeout_ms: 40 } };
    config.roles = { deliberators: ['alice'], decider: 'alice', summarizer: 'alice', verifier: 'alice' };
    const result = await deliberate('topic', config, {
      createProvider: () => ({
        name: 'alice',
        transport: 'mock',
        model: 'm',
        toolPolicy: 'disabled' as const,
        async chat() { return new Promise<string>(() => {}); },
        async chatWithReceipt() { return new Promise(() => {}); },
        async checkAvailability() { return { available: true, detail: 'mock' }; },
      }),
    });
    expect(result.status).toBe('blocked');
    expect(result.rounds[0].responses[0].ok).toBe(false);
    expect(result.rounds[0].responses[0].error).toMatch(/timed out after 40ms/);
    expect(result.callsMade).toBeGreaterThan(0);
    expect(result.finishedAt).toBeTruthy();
  });
});

describe('factory', () => {
  it('R19: anthropic-api and gemini-cli are rejected explicitly', () => {
    expect(() => createProvider('x', { transport: 'anthropic-api' })).toThrow(/not implemented/);
    expect(() => createProvider('x', { transport: 'gemini-cli' })).toThrow(/not supported/);
  });

  it('R05: missing API key → no_auth availability, not a throw', async () => {
    const p = createProvider('g', { transport: 'gemini-api', api_key: '', model: 'gemini-3.8-flash' });
    const s = await p.checkAvailability();
    expect(s.available).toBe(false);
    expect(s.reason).toBe('no_auth');
    const p2 = createProvider('o', { transport: 'openai-compatible', api_key: '', model: 'm' });
    expect((await p2.checkAvailability()).reason).toBe('no_auth');
  });

  it('R09: gemini-api rejects base_url', () => {
    expect(() => createProvider('g', { transport: 'gemini-api', api_key: 'k', base_url: 'https://x' }))
      .toThrow(/base_url/);
  });

  it('resolves mock participants', async () => {
    const config = testConfig();
    const resolved = await resolveParticipants(['alice', 'bob'], config.participants);
    expect(resolved.every((r) => r.status.available)).toBe(true);
  });
});

describe('quota scheduler', () => {
  it('R06: refuses past rpd without retrying', async () => {
    const s = new QuotaScheduler();
    await s.schedule('k', { rpd: 1 }, async () => 'ok');
    await expect(s.schedule('k', { rpd: 1 }, async () => 'ok'))
      .rejects.toThrow(QuotaExceededError);
    expect(s.callsMade).toBe(1);
  });

  it('R06: enforces total call budget', async () => {
    const s = new QuotaScheduler(2);
    await s.schedule('a', undefined, async () => 1);
    await s.schedule('b', undefined, async () => 2);
    await expect(s.schedule('c', undefined, async () => 3)).rejects.toThrow(/budget exhausted/);
  });

  it('R06: paces calls by rpm', async () => {
    const s = new QuotaScheduler();
    const t0 = Date.now();
    await s.schedule('k', { rpm: 60 }, async () => 1); // 1s interval
    await s.schedule('k', { rpm: 60 }, async () => 2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });
});

describe('config', () => {
  it('R15: rejects bad rounds and duplicate deliberators', () => {
    const c = testConfig();
    c.deliberation = { max_rounds: 0 };
    expect(() => validateConfig(c)).toThrow(/max_rounds/);
    const c2 = testConfig();
    c2.roles.deliberators = ['alice', 'alice'];
    expect(() => validateConfig(c2)).toThrow(/Duplicate/);
    const c3 = testConfig();
    c3.roles.decider = 'nobody';
    expect(() => validateConfig(c3)).toThrow(/unknown participant/);
  });

  it('R14: explicit missing config path throws', () => {
    expect(() => loadConfig('/nonexistent/witan-config.yaml')).toThrow(/not found/);
  });

  it('R13: default config expands env vars', async () => {
    const { expandEnv } = await import('./config/loader.js');
    process.env.WITAN_TEST_KEY = 'test-key-123';
    try {
      const out = expandEnv({ key: '${WITAN_TEST_KEY}', nested: { v: 'pre-${WITAN_TEST_KEY}' } }) as Record<string, unknown>;
      expect(out.key).toBe('test-key-123');
      expect((out.nested as Record<string, string>).v).toBe('pre-test-key-123');
      expect(expandEnv({ key: '${WITAN_DEFINITELY_UNSET_VAR}' })).toEqual({ key: '' });
    } finally {
      delete process.env.WITAN_TEST_KEY;
    }
  });
});
