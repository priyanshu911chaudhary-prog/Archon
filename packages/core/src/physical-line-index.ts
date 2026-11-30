import type { SourceLocation } from './qualified-name.js';

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Computes a 1-based physical line number at UTF-16 `offset` without allocating a full line index.
 * Treats `\r\n`, `\n`, and standalone `\r` each as one physical line break.
 * Unicode U+2028 (LS) and U+2029 (PS) are ordinary characters under Archon's physical-line
 * convention (distinct from TypeScript's lexical line-terminator scanner).
 */
export function getPhysicalLineAtOffset(sourceText: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, sourceText.length));
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    const code = sourceText.charCodeAt(i);
    if (code === 10) {
      line += 1;
    } else if (code === 13) {
      if (i + 1 < sourceText.length && sourceText.charCodeAt(i + 1) === 10) {
        // Offsets on the CR or LF of a CRLF pair remain on the line terminated by that pair.
        if (i + 1 < clamped) {
          line += 1;
          i += 1;
        }
      } else {
        line += 1;
      }
    }
  }
  return line;
}

/**
 * Shared physical source-line index for LF, CRLF, standalone CR, and mixed line endings.
 * Stores compact start/end UTF-16 offset arrays rather than duplicating every source line.
 *
 * Offset mapping rules:
 * - Offsets on `\r`, `\n`, or either byte of `\r\n` map to the line terminated by that break.
 * - `offset === text.length` (EOF) maps to the final line (an empty trailing line when the
 *   source ends with a line break).
 * - U+2028 and U+2029 are treated as ordinary non-breaking characters.
 */
export class PhysicalLineIndex {
  private readonly lineStarts: readonly number[];
  private readonly lineEnds: readonly number[];

  constructor(private readonly text: string) {
    const starts: number[] = [0];
    const ends: number[] = [];

    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 10) {
        const lineEnd =
          i > (starts[starts.length - 1] ?? 0) && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
        ends.push(lineEnd);
        starts.push(i + 1);
      } else if (code === 13 && text.charCodeAt(i + 1) !== 10) {
        ends.push(i);
        starts.push(i + 1);
      }
    }
    ends.push(text.length);

    this.lineStarts = starts;
    this.lineEnds = ends;
  }

  getLocationAtOffset(offset: number): SourceLocation {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let low = 0;
    let high = this.lineStarts.length - 1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const lineStart = this.lineStarts[mid] ?? 0;
      if (lineStart <= clamped) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const lineIdx = Math.max(0, high);
    const lineStart = this.lineStarts[lineIdx] ?? 0;
    return {
      line: lineIdx + 1,
      column: clamped - lineStart + 1,
    };
  }

  getTotalLines(): number {
    if (this.text.length === 0) {
      return 1;
    }
    return this.lineStarts.length;
  }

  getLineLength(lineIndexZeroBased: number): number {
    const start = this.lineStarts[lineIndexZeroBased] ?? 0;
    const end = this.lineEnds[lineIndexZeroBased] ?? start;
    return Math.max(0, end - start);
  }

  getLineText(lineIndexZeroBased: number): string {
    const start = this.lineStarts[lineIndexZeroBased] ?? 0;
    const end = this.lineEnds[lineIndexZeroBased] ?? start;
    return this.text.slice(start, end);
  }
}

export interface SurrogateSafePrefixResult {
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * Prefix-slices `text` to at most `maxChars` UTF-16 code units, moving the cut boundary
 * inward by 1 unit if it would split a valid UTF-16 surrogate pair.
 */
export function slicePrefixSurrogateSafe(
  text: string,
  maxChars: number,
): SurrogateSafePrefixResult {
  if (maxChars <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  let end = maxChars;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return { text: text.slice(0, end), truncated: true };
}

/**
 * Slices `text[start..end)` while moving either boundary inward by 1 UTF-16 unit if it
 * would split a valid UTF-16 surrogate pair.
 */
export function sliceWindowSurrogateSafe(text: string, rawStart: number, rawEnd: number): string {
  let start = Math.max(0, Math.min(rawStart, text.length));
  let end = Math.max(start, Math.min(rawEnd, text.length));
  if (
    start > 0 &&
    start < end &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  if (
    end > start &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(start, end);
}
