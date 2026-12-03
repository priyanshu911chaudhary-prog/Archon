import { describe, expect, it } from 'vitest';
import { fuseSearchRanks } from './search-repository.js';
const metadata = (id: string) => ({
  id,
  nodeType: 'file' as const,
  name: `${id}.ts`,
  qualifiedName: `file:${id}.ts`,
  filePath: `${id}.ts`,
  startLine: 1,
  endLine: 1,
});
describe('Phase 10 deterministic search ranking', () => {
  it('fuses complementary ranks with deterministic ties and unique identities', () => {
    const a = metadata('a');
    const b = metadata('b');
    const c = metadata('c');
    const actual = fuseSearchRanks([a, b], [c, b], 3);
    expect(actual.map((row) => [row.id, row.keywordRank, row.semanticRank])).toEqual([
      ['b', 2, 2],
      ['a', 1, null],
      ['c', null, 1],
    ]);
    expect(fuseSearchRanks([a, b], [c, b], 1)).toEqual(actual.slice(0, 1));
    expect(fuseSearchRanks([], [], 30)).toEqual([]);
  });
});
