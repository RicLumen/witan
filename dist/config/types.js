/**
 * Witan configuration.
 *
 * Design rule: roles are assignments, not architecture. Any participant
 * (provider + model) can fill any role. The default below reflects one
 * user's subscriptions; it is not a product constraint.
 */
/** v1 rounds when `deliberation.max_rounds` is omitted. Explicit config and `--rounds` still win. */
export const DEFAULT_MAX_ROUNDS = 2;
export const DEFAULT_CONFIG = {
    version: 1,
    participants: {
        // Example only — replace with your own subscriptions.
        'gpt-main': { transport: 'codex-cli' },
        'gemini-free': {
            transport: 'gemini-api',
            model: 'gemini-3.8-flash',
            api_key: '${GOOGLE_API_KEY}',
            quota: { rpm: 10 },
        },
    },
    roles: {
        deliberators: ['gpt-main', 'gemini-free'],
        decider: 'gpt-main',
        summarizer: 'gpt-main',
        verifier: 'gemini-free',
    },
    deliberation: { max_rounds: DEFAULT_MAX_ROUNDS },
};
