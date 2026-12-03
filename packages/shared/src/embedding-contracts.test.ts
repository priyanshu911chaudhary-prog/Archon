import { describe, expect, it } from 'vitest';
import { EMBEDDING_DIMENSIONS, normalizeEmbeddingVector } from './embedding-contracts.js';

describe('Phase 10 embedding vectors', () => {
  it('normalizes finite vectors without mutating the input and avoids numerical overflow', () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => Number.MAX_VALUE);
    const output = normalizeEmbeddingVector(vector);
    expect(output).toHaveLength(768);
    expect(output.reduce((sum, value) => sum + value * value, 0)).toBeCloseTo(1, 6);
    expect(vector[0]).toBe(Number.MAX_VALUE);
    expect(normalizeEmbeddingVector(Array.from({ length: 768 }, () => Number.MIN_VALUE))).toEqual(
      output,
    );
  });

  it('rejects wrong dimensions, sparse arrays, zero vectors and nonfinite coordinates', () => {
    const unit = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
    expect(normalizeEmbeddingVector(unit)).toEqual(unit);
    for (const vector of [
      unit.slice(1),
      [...unit, 0],
      Array.from({ length: 768 }, () => 0),
      [NaN, ...unit.slice(1)],
      [Infinity, ...unit.slice(1)],
      Array<number>(768),
    ]) {
      expect(() => normalizeEmbeddingVector(vector)).toThrow('Invalid embedding vector.');
    }
  });
});
