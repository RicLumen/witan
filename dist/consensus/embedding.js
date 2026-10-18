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
/**
 * 确定性测试替身：按预设向量返回。
 * vectors[i] 对应 texts[i]；长度不足时返回 null（模拟失败）。
 */
export class FakeEmbeddingProvider {
    vectors;
    spec;
    name = 'fake';
    constructor(vectors, spec = { model: 'fake-test-v1', maxInputChars: 8000, truncation: 'head' }) {
        this.vectors = vectors;
        this.spec = spec;
    }
    describe() {
        return this.spec;
    }
    async embed(texts) {
        if (texts.length > this.vectors.length)
            return null;
        return this.vectors.slice(0, texts.length);
    }
}
