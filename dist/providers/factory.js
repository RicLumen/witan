import { CodexCliProvider } from './cli/codex.js';
import { ClaudeCodeProvider } from './cli/claude-code.js';
import { GeminiApiProvider } from './api/gemini.js';
import { OpenAICompatibleProvider } from './api/openai-compatible.js';
import { MockProvider } from './mock.js';
export function createProvider(id, cfg) {
    switch (cfg.transport) {
        case 'codex-cli':
            return new CodexCliProvider({ name: id, binary: 'codex', binEnvVar: 'CODEX_BIN', model: cfg.model });
        case 'claude-code':
            return new ClaudeCodeProvider({ name: id, binary: 'claude', model: cfg.model });
        case 'gemini-api':
            return new GeminiApiProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? 'gemini-3.8-flash',
                baseURL: cfg.base_url,
            });
        case 'openai-compatible':
            return new OpenAICompatibleProvider({
                name: id,
                apiKey: cfg.api_key ?? '',
                model: cfg.model ?? '',
                baseURL: cfg.base_url,
            });
        case 'mock':
            return new MockProvider(id);
        // Explicitly unsupported: fail loudly instead of silently misrouting (R19).
        case 'anthropic-api':
            throw new Error(`Participant "${id}": transport "anthropic-api" is not implemented. ` +
                `Use transport "openai-compatible" with an Anthropic-compatible endpoint, or wait for native support.`);
        case 'gemini-cli':
            throw new Error(`Participant "${id}": transport "gemini-cli" is not supported (no programmatic free-tier path). ` +
                `Use "gemini-api" with an AI Studio key instead.`);
        default:
            throw new Error(`Unknown transport "${cfg.transport}" for participant "${id}"`);
    }
}
/** Build providers for the given ids and check each one's availability. */
export async function resolveParticipants(ids, participants, create = createProvider) {
    const results = [];
    for (const id of ids) {
        const cfg = participants[id];
        if (!cfg)
            throw new Error(`Unknown participant "${id}"`);
        const provider = create(id, cfg);
        let status;
        try {
            status = await provider.checkAvailability();
        }
        catch (err) {
            status = { available: false, reason: 'error', detail: err.message?.slice(0, 200) };
        }
        results.push({ id, provider, status });
    }
    return results;
}
