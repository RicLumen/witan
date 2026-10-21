export class MockProvider {
    name;
    transport = 'mock';
    model = 'mock';
    /** 测试替身：无工具能力，v2 zero-tool 准入通过。 */
    toolPolicy = 'disabled';
    calls = [];
    behavior;
    constructor(name = 'mock', behavior = ['mock reply']) {
        this.name = name;
        this.behavior = Array.isArray(behavior) ? { replies: behavior } : behavior;
    }
    async chat(messages, systemPrompt) {
        const callIndex = this.calls.length;
        this.calls.push({ messages, systemPrompt });
        if (this.behavior.failOnCall?.has(callIndex)) {
            throw new Error(`mock failure on call ${callIndex}`);
        }
        const replies = this.behavior.replies ?? ['mock reply'];
        if (typeof replies === 'function')
            return replies(callIndex, messages, systemPrompt);
        return replies[callIndex % replies.length];
    }
    async checkAvailability() {
        if (this.behavior.available === false) {
            return { available: false, reason: this.behavior.unavailableReason ?? 'no_auth', detail: 'mock unavailable' };
        }
        return { available: true, detail: 'mock' };
    }
}
