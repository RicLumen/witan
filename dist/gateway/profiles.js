const PROFILES = [
    {
        id: 'codex-responses-v1',
        wireProtocol: 'responses',
        authSchemes: ['bearer'],
        identityHeaders: ['chatgpt-account-id'],
        routes: [
            {
                id: 'codex-responses',
                wireProtocol: 'responses',
                incoming: { method: 'POST', path: '/v1/responses' },
                upstream: { method: 'POST', path: '/backend-api/codex/responses' },
                queryKeys: [],
                retryOnAuth401: true,
            },
        ],
    },
    {
        id: 'anthropic-messages-v1',
        wireProtocol: 'anthropic',
        authSchemes: ['x-api-key'],
        routes: [
            {
                id: 'anthropic-messages',
                wireProtocol: 'anthropic',
                incoming: { method: 'POST', path: '/v1/messages' },
                upstream: { method: 'POST', path: '/v1/messages' },
                queryKeys: [],
                retryOnAuth401: true,
            },
        ],
    },
    {
        id: 'agy-internal-v1',
        wireProtocol: 'gemini',
        authSchemes: ['bearer'],
        note: 'Provisional: method names verified from agy traffic shape; the incoming path prefix is confirmed in S8. Exact paths only, no wildcard.',
        routes: [
            {
                id: 'agy-fetch-models',
                wireProtocol: 'gemini',
                incoming: { method: 'POST', path: '/v1internal:fetchAvailableModels' },
                upstream: { method: 'POST', path: '/v1internal:fetchAvailableModels' },
                queryKeys: [],
                retryOnAuth401: false,
            },
            {
                id: 'agy-load-assist',
                wireProtocol: 'gemini',
                incoming: { method: 'POST', path: '/v1internal:loadCodeAssist' },
                upstream: { method: 'POST', path: '/v1internal:loadCodeAssist' },
                queryKeys: [],
                retryOnAuth401: false,
            },
            {
                id: 'agy-generate',
                wireProtocol: 'gemini',
                incoming: { method: 'POST', path: '/v1internal:generateContent' },
                upstream: { method: 'POST', path: '/v1internal:generateContent' },
                queryKeys: [],
                retryOnAuth401: false,
            },
            {
                id: 'agy-stream-generate',
                wireProtocol: 'gemini',
                incoming: { method: 'POST', path: '/v1internal:streamGenerateContent' },
                upstream: { method: 'POST', path: '/v1internal:streamGenerateContent' },
                queryKeys: [],
                retryOnAuth401: false,
            },
        ],
    },
    {
        id: 'openai-responses-v1',
        wireProtocol: 'responses',
        authSchemes: ['bearer'],
        routes: [
            {
                id: 'openai-responses',
                wireProtocol: 'responses',
                incoming: { method: 'POST', path: '/v1/responses' },
                upstream: { method: 'POST', path: '/v1/responses' },
                queryKeys: [],
                retryOnAuth401: true,
            },
        ],
    },
    {
        id: 'gemini-generate-content-v1',
        wireProtocol: 'gemini',
        authSchemes: ['bearer'],
        identityHeaders: ['x-goog-user-project'],
        note: 'Official Gemini API streamGenerateContent. The {model} segment is the participant model id, not a wildcard. Not Vertex.',
        routes: [
            {
                id: 'gemini-stream-generate',
                wireProtocol: 'gemini',
                incoming: { method: 'POST', path: '/v1beta/models/{model}:streamGenerateContent' },
                upstream: { method: 'POST', path: '/v1beta/models/{model}:streamGenerateContent' },
                queryKeys: ['alt', 'key'],
                retryOnAuth401: true,
            },
        ],
    },
    {
        id: 'openai-chat-v1',
        wireProtocol: 'chat',
        authSchemes: ['bearer'],
        routes: [
            {
                id: 'openai-chat',
                wireProtocol: 'chat',
                incoming: { method: 'POST', path: '/v1/chat/completions' },
                upstream: { method: 'POST', path: '/v1/chat/completions' },
                queryKeys: [],
                retryOnAuth401: true,
            },
        ],
    },
];
export function getProfile(id) {
    const found = PROFILES.find((p) => p.id === id);
    if (!found)
        throw new Error(`unknown route profile: ${id}`);
    return found;
}
