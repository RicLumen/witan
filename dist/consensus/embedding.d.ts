/**
 * Embedding 可插拔接口（§5 Phase 3）。
 *
 * 设计文档字面要求：
 * - embedding 只用于"提名"合并候选，不证明等价；
 * - 编码失败 / 模型未配置 / 长度策略无法完成 → 保守不合并
 *   （dedup_strict=true 时转 blocked；不得悄悄换模型/换截断/强制合并）。
 *
 * 因此默认实现是保守 stub：恒返回 null → 全部走"不合并"。
 * 真实模型由用户配置接入（不在本仓库实现，不下载模型）。
 */
export interface EmbeddingProvider {
    readonly name: string;
    /**
     * 对一批文本编码。任一失败 → 返回 null（整体保守不合并），
     * 不抛错、不部分合并。
     */
    embed(texts: string[]): Promise<number[][] | null>;
}
/** 默认：保守 stub，恒返回 null → Phase 3 跳过去重合并。 */
export declare class NullEmbeddingProvider implements EmbeddingProvider {
    readonly name = "null";
    embed(_texts: string[]): Promise<null>;
}
/**
 * 确定性测试替身：按预设向量返回。
 * vectors[i] 对应 texts[i]；长度不足时返回 null（模拟失败）。
 */
export declare class FakeEmbeddingProvider implements EmbeddingProvider {
    private readonly vectors;
    readonly name = "fake";
    constructor(vectors: number[][]);
    embed(texts: string[]): Promise<number[][] | null>;
}
