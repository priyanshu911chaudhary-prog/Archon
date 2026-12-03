export const EMBEDDING_MODEL = 'gemini-embedding-001' as const;
export const EMBEDDING_DIMENSIONS = 768 as const;
export const EMBEDDING_INPUT_VERSION = 1 as const;
export const EMBEDDING_MAX_BATCH_SIZE = 8 as const;
export const EMBEDDING_MAX_TEXT_BYTES = 2048 as const;

/** Normalize before conversion to pgvector's float32 representation. Reject zero/nonfinite vectors. */
export function normalizeEmbeddingVector(input: readonly number[]): number[] {
  if (input.length !== EMBEDDING_DIMENSIONS) {
    throw new Error('Invalid embedding vector.');
  }
  let scale = 0;
  for (const value of input) {
    if (!Number.isFinite(value)) throw new Error('Invalid embedding vector.');
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) throw new Error('Invalid embedding vector.');
  const scaled = input.map((value) => value / scale);
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
  return scaled.map((value) => Math.fround(value / norm));
}
