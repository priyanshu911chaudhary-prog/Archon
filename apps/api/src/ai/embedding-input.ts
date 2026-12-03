import { createHash } from 'node:crypto';
import {
  EMBEDDING_INPUT_VERSION,
  EMBEDDING_MAX_TEXT_BYTES,
  EMBEDDING_MODEL,
  countNodeSnippetRepresentedLines,
  isCanonicalRepoRelativePosixPath,
  type NodeType,
} from '@archon/shared';
import { checkEvidenceMetadataSafety, redactEvidenceSnippet } from './evidence-redaction.js';

export interface EmbeddingSource {
  readonly nodeType: NodeType;
  readonly filePath: string;
  readonly qualifiedName: string;
  readonly contentHash: string | null;
  readonly snippet: string | null;
  readonly snippetTruncated: boolean | null;
  readonly snippetStartLine: number | null;
  readonly snippetEndLine: number | null;
}

export interface PreparedEmbeddingDocument {
  readonly text: string;
  readonly inputHash: string;
  readonly contentHash: string;
  readonly clipped: boolean;
  readonly redacted: boolean;
}

function clipUtf8(text: string, budget: number): string {
  let result = '';
  let used = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8');
    if (used + bytes > budget) break;
    used += bytes;
    result += char;
  }
  return result;
}

/** Consume only verified, stored snippets. Redact the full available excerpt BEFORE clipping. */
export function prepareEmbeddingDocument(
  source: EmbeddingSource,
): PreparedEmbeddingDocument | null {
  if (
    source.nodeType === 'folder' ||
    source.snippet === null ||
    source.contentHash === null ||
    !/^[0-9a-f]{64}$/.test(source.contentHash) ||
    source.snippetTruncated === null ||
    source.snippetStartLine === null ||
    source.snippetEndLine === null ||
    !Number.isSafeInteger(source.snippetStartLine) ||
    !Number.isSafeInteger(source.snippetEndLine) ||
    source.snippetStartLine < 1 ||
    source.snippetEndLine < source.snippetStartLine ||
    !isCanonicalRepoRelativePosixPath(source.filePath) ||
    source.snippetEndLine - source.snippetStartLine + 1 !==
      countNodeSnippetRepresentedLines(source.snippet) ||
    checkEvidenceMetadataSafety([source.filePath, source.qualifiedName]).status !== 'safe'
  ) {
    return null;
  }
  const redaction = redactEvidenceSnippet({
    rawSnippet: source.snippet,
    ingestionTruncated: source.snippetTruncated,
  });
  if (redaction.status !== 'accepted') return null;
  const header = `${source.nodeType}\n${source.filePath}\n${source.qualifiedName}\n`;
  const budget = EMBEDDING_MAX_TEXT_BYTES - Buffer.byteLength(header, 'utf8');
  if (budget < 128) return null;
  const code = clipUtf8(redaction.snippet, budget);
  const clipped = code !== redaction.snippet;
  const checked = redactEvidenceSnippet({
    rawSnippet: code,
    ingestionTruncated: clipped || source.snippetTruncated,
  });
  if (checked.status !== 'accepted' || checked.snippet !== code) return null;
  const text = header + code;
  if (!isSafeEmbeddingText(text)) return null;
  const inputHash = createHash('sha256')
    .update(
      JSON.stringify([EMBEDDING_MODEL, EMBEDDING_INPUT_VERSION, 'RETRIEVAL_DOCUMENT', text]),
      'utf8',
    )
    .digest('hex');
  return {
    text,
    inputHash,
    contentHash: source.contentHash,
    clipped,
    redacted: redaction.redacted,
  };
}

/** Queries are not silently rewritten: sensitive/unsafe input stays local. */
export function isSafeEmbeddingText(text: unknown): text is string {
  if (
    typeof text !== 'string' ||
    text.trim().length === 0 ||
    Buffer.byteLength(text, 'utf8') > EMBEDDING_MAX_TEXT_BYTES
  )
    return false;
  const checked = redactEvidenceSnippet({ rawSnippet: text, ingestionTruncated: false });
  return checked.status === 'accepted' && checked.snippet === text;
}
