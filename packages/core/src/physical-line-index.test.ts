import { describe, expect, it } from 'vitest';
import {
  PhysicalLineIndex,
  getPhysicalLineAtOffset,
  slicePrefixSurrogateSafe,
  sliceWindowSurrogateSafe,
} from './physical-line-index.js';
import { createAnalysisProject } from './project.js';

describe('PhysicalLineIndex and surrogate-safe UTF-16 slicers', () => {
  it('handles LF, CRLF, bare CR, mixed endings, empty source, EOF, and U+2028/U+2029 consistently', () => {
    // Empty source
    const empty = new PhysicalLineIndex('');
    expect(empty.getTotalLines()).toBe(1);
    expect(empty.getLocationAtOffset(0)).toEqual({ line: 1, column: 1 });
    expect(empty.getLineText(0)).toBe('');
    expect(getPhysicalLineAtOffset('', 0)).toBe(1);

    // Mixed: line 1 "ab\r\n" (0..3), line 2 "cd\r" (4..6), line 3 "e\u2028f\u2029g\n" (7..12), line 4 "🚀h" (13..15)
    const mixed = 'ab\r\ncd\re\u2028f\u2029g\n🚀h';
    const idx = new PhysicalLineIndex(mixed);
    expect(idx.getTotalLines()).toBe(4);
    expect(idx.getLineText(0)).toBe('ab');
    expect(idx.getLineText(1)).toBe('cd');
    expect(idx.getLineText(2)).toBe('e\u2028f\u2029g');
    expect(idx.getLineText(3)).toBe('🚀h');

    // Offsets on CR and LF of CRLF stay on line 1; standalone CR stays on line 2; LF stays on line 3
    expect(idx.getLocationAtOffset(2)).toEqual({ line: 1, column: 3 }); // \r of \r\n
    expect(idx.getLocationAtOffset(3)).toEqual({ line: 1, column: 4 }); // \n of \r\n
    expect(idx.getLocationAtOffset(4)).toEqual({ line: 2, column: 1 }); // 'c'
    expect(idx.getLocationAtOffset(6)).toEqual({ line: 2, column: 3 }); // standalone \r
    expect(idx.getLocationAtOffset(7)).toEqual({ line: 3, column: 1 }); // 'e'
    expect(idx.getLocationAtOffset(9)).toEqual({ line: 3, column: 3 }); // 'f' after U+2028 (ordinary char)
    expect(idx.getLocationAtOffset(11)).toEqual({ line: 3, column: 5 }); // 'g' after U+2029 (ordinary char)
    expect(idx.getLocationAtOffset(12)).toEqual({ line: 3, column: 6 }); // \n
    // UTF-16 column after 2-unit astral emoji '🚀' at offset 13..14 -> 'h' at offset 15 is col 3
    expect(idx.getLocationAtOffset(13)).toEqual({ line: 4, column: 1 });
    expect(idx.getLocationAtOffset(15)).toEqual({ line: 4, column: 3 });
    expect(idx.getLocationAtOffset(mixed.length)).toEqual({ line: 4, column: 4 }); // EOF

    for (let off = 0; off <= mixed.length; off += 1) {
      expect(getPhysicalLineAtOffset(mixed, off)).toBe(idx.getLocationAtOffset(off).line);
    }

    // Trailing newline produces final empty line matching historical EOF count
    const trailing = new PhysicalLineIndex('a\nb\n');
    expect(trailing.getTotalLines()).toBe(3);
    expect(trailing.getLocationAtOffset(4)).toEqual({ line: 3, column: 1 });
  });

  it('moves UTF-16 surrogate split boundaries inward without producing lone surrogates', () => {
    // 'a' (0), '🚀' (1..2), 'b' (3)
    const sample = 'a🚀b';
    expect(slicePrefixSurrogateSafe(sample, 4)).toEqual({ text: 'a🚀b', truncated: false });
    expect(slicePrefixSurrogateSafe(sample, 3)).toEqual({ text: 'a🚀', truncated: true });
    expect(slicePrefixSurrogateSafe(sample, 2)).toEqual({ text: 'a', truncated: true });
    expect(slicePrefixSurrogateSafe('🚀', 1)).toEqual({ text: '', truncated: true });
    expect(slicePrefixSurrogateSafe('', 0)).toEqual({ text: '', truncated: false });
    expect(slicePrefixSurrogateSafe('x', 0)).toEqual({ text: '', truncated: true });

    // Window slicer moves both start and end inward when cutting astral pairs
    expect(sliceWindowSurrogateSafe('🚀x🚀', 1, 4)).toBe('x');
    expect(sliceWindowSurrogateSafe('🚀', 0, 1)).toBe('');
    expect(sliceWindowSurrogateSafe('🚀', 1, 2)).toBe('');
  });

  it('reports bare-CR syntax-error warning line numbers using the unified physical line convention', () => {
    const bareCrBroken = 'const a = 1;\rconst b = 2;\rconst broken = ;';
    const ctx = createAnalysisProject({
      sourceFiles: [
        {
          relativePath: 'src/broken-cr.ts',
          content: bareCrBroken,
          byteLength: Buffer.byteLength(bareCrBroken, 'utf8'),
        },
      ],
      skipLoadingLibFiles: true,
    });
    expect(ctx.skippedSyntaxErrorFilesCount).toBe(1);
    expect(ctx.syntaxWarnings[0]?.line).toBe(3);
  });
});
