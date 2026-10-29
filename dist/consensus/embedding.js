/** 默认：保守 stub，恒返回 null → Phase 3 跳过去重合并。 */
export class NullEmbeddingProvider {
    name = 'null';
    describe() {
        return { model: '', maxInputChars: 0, truncation: 'none' };
    }
    async embed(_texts) {
        return null;
    }
}
