/**
 * Embedding 可插拔接口（§5 Phase 3）。
 *
 * 设计文档字面要求：
 * - embedding 只用于"提名"合并候选，不证明等价；
 * - 编码失败 / 模型未配置 / 长度策略无法完成 → 协议侧处理
 *   （dedup_strict=true 时转 blocked；候选池 ≤3 且至少两个入围时，
 *   由 decider 一次判断是否相同；更大的池保守不合并。
 *   不得悄悄换模型/换截断/强制合并）。
 *
 * 因此默认实现是保守 stub：恒返回 null。是否改问 decider 由协议决定。
 * 真实模型由用户配置接入（不在本仓库实现，不下载模型）。
 */
/**
 * Embedding 适配器契约（R-16 / §5 Phase 3）：
 * - 固定模型 + revision（部署前在真实样本上校准）；
 * - 输入长度上限与超长策略（超长按固定策略处理并记录，不得悄悄换模型/换截断）；
 * - 任一失败 → 返回 null，不抛错、不部分返回。协议再决定小池改问 decider 或保守不合并。
 */
export interface EmbeddingSpec {
  /** 模型标识，含 revision，如 "bge-m3@20240101"。未配置为 ''。 */
  model: string;
  /** 单文本输入上限（字符）。0 表示未声明。 */
  maxInputChars: number;
  /** 超长策略。 */
  truncation: 'none' | 'head' | 'segments';
}

export interface EmbeddingProvider {
  readonly name: string;
  /** 适配器契约：模型/revision、长度约束、失败语义。 */
  describe(): EmbeddingSpec;
  /**
   * 对一批文本编码。任一失败 → 返回 null，不抛错、不部分返回。
   */
  embed(texts: string[]): Promise<number[][] | null>;
}

/** 默认：保守 stub，恒返回 null。协议在小候选池上改问 decider，大池仍不合并。 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'null';
  describe(): EmbeddingSpec {
    return { model: '', maxInputChars: 0, truncation: 'none' };
  }
  async embed(_texts: string[]): Promise<null> {
    return null;
  }
}
