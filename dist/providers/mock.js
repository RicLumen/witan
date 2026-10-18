export class MockProvider {
    name;
    transport = 'mock';
    model = 'mock';
    replies;
    cursor = 0;
    calls = [];
    constructor(name = 'mock', replies = ['mock reply']) {
        this.name = name;
        this.replies = replies;
    }
    async chat(messages, systemPrompt) {
        this.calls.push({ messages, systemPrompt });
        const reply = this.replies[this.cursor % this.replies.length];
        this.cursor++;
        return reply;
    }
    async checkAvailability() {
        return { available: true, detail: 'mock' };
    }
}
