/**
 * Core provider abstraction.
 *
 * A provider is model-agnostic transport + auth. Roles (deliberator, decider,
 * executor, verifier) are assigned to *participants* in config, never hardcoded
 * to a provider. See config/types.ts.
 */
/**
 * One attempt with its receipt, for any provider. Providers with
 * chatWithReceipt use it; the rest run chat() once and get an honest
 * unknown-basis receipt (requested model known, reported model null,
 * usage unknown). The fallback never re-issues the attempt and never
 * fabricates reported values.
 */
export async function callWithReceipt(provider, messages, systemPrompt, options) {
    if (provider.chatWithReceipt)
        return provider.chatWithReceipt(messages, systemPrompt, options);
    const text = await provider.chat(messages, systemPrompt, options);
    return {
        text,
        receipt: {
            requestedModel: provider.model,
            reportedModel: null,
            usage: { basis: 'unknown' },
            source: 'unknown',
        },
    };
}
