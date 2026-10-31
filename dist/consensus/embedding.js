/** 默认：保守 stub，恒返回 null。协议在小候选池上改问 decider，大池仍不合并。 */
export class NullEmbeddingProvider {
    name = 'null';
    describe() {
        return { model: '', maxInputChars: 0, truncation: 'none' };
    }
    async embed(_texts) {
        return null;
    }
}
