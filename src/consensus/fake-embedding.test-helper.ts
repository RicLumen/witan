import type { EmbeddingProvider, EmbeddingSpec } from './embedding.js';

/**
 * Deterministic embedding stand-in for tests. vectors[i] is texts[i];
 * a shorter vector list returns null (a failed encode). Not part of the
 * build: the production default is NullEmbeddingProvider.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'fake';
  constructor(
    private readonly vectors: number[][],
    private readonly spec: EmbeddingSpec = { model: 'fake-test-v1', maxInputChars: 8000, truncation: 'head' },
  ) {}
  describe(): EmbeddingSpec {
    return this.spec;
  }
  async embed(texts: string[]): Promise<number[][] | null> {
    if (texts.length > this.vectors.length) return null;
    return this.vectors.slice(0, texts.length);
  }
}
