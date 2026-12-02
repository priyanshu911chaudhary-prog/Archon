import { entries as readTarEntries } from 'tar';
import { describe, expect, it } from 'vitest';
import { buildGzippedUstar, buildUstarBuffer } from './tar-test-utils.js';

async function parseWithRealTarParser(
  archive: Buffer,
): Promise<{ path: string; type: string; content: string; linkpath?: string }[]> {
  const results: { path: string; type: string; content: string; linkpath?: string }[] = [];
  for await (const entry of readTarEntries(archive, { strict: true, platform: 'posix' })) {
    results.push({
      path: entry.path,
      type: entry.type,
      content: Buffer.from(await entry.bytes()).toString('utf8'),
      linkpath: entry.linkpath,
    });
  }
  return results;
}

describe('tar-test-utils ustar builder sanity check', () => {
  it('produces valid ustar and gzipped ustar archives readable by real tar Parser', async () => {
    const entries = [
      { path: 'repo-sha/', typeFlag: '5' as const },
      { path: 'repo-sha/src/index.ts', content: 'export const x = 42;\n' },
      { path: 'repo-sha/link.ts', typeFlag: '2' as const, linkName: 'src/index.ts' },
    ];

    const plainParsed = await parseWithRealTarParser(buildUstarBuffer(entries));
    expect(plainParsed).toEqual([
      { path: 'repo-sha/', type: 'Directory', content: '', linkpath: undefined },
      {
        path: 'repo-sha/src/index.ts',
        type: 'File',
        content: 'export const x = 42;\n',
        linkpath: undefined,
      },
      {
        path: 'repo-sha/link.ts',
        type: 'SymbolicLink',
        content: '',
        linkpath: 'src/index.ts',
      },
    ]);

    const gzipParsed = await parseWithRealTarParser(buildGzippedUstar(entries));
    expect(gzipParsed).toHaveLength(3);
    expect(gzipParsed[1]?.content).toBe('export const x = 42;\n');
  });
});
