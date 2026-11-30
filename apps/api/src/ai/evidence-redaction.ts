export const EVIDENCE_REDACTION_MARKER = '[REDACTED]' as const;

export interface RedactEvidenceSnippetInput {
  readonly rawSnippet: string;
  readonly ingestionTruncated: boolean;
}

export type EvidenceRedactionResult =
  | {
      readonly status: 'accepted';
      readonly snippet: string;
      readonly redacted: boolean;
    }
  | {
      readonly status: 'excluded_safety_filter';
    };

export type EvidenceMetadataSafetyResult =
  { readonly status: 'safe' } | { readonly status: 'excluded_safety_filter' };

const MAX_REDACTION_INPUT_CHARS = 8_192 as const;
const MAX_REDACTED_SNIPPET_CHARS = 65_536 as const;

const PEM_DELIMITER_RE = /-----(BEGIN|END) ((?:[A-Z0-9-]{1,20} ){0,3}PRIVATE KEY)-----/g;
const MALFORMED_PEM_FRAGMENT_RE = /-----(?:BEGIN|END)[^\n]{0,64}PRIVATE KEY/i;
const CLIPPED_PEM_EOF_RE = /-----(?:BEGIN|END)[^\n]{0,64}$/;

// Bounded by MAX_REDACTION_INPUT_CHARS (8,192); trailing character-class runs consume the entire
// credential-shaped token so overlength or underscore-suffixed secrets cannot leave fragments behind.
const GITHUB_CLASSIC_RE =
  /(?<![A-Za-z0-9_])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}(?![A-Za-z0-9_])/g;
const GITHUB_PAT_RE =
  /(?<![A-Za-z0-9_])github_pat_(?:[A-Za-z0-9]{20,}_[A-Za-z0-9]{30,}[A-Za-z0-9_]*|[A-Za-z0-9_]{50,})(?![A-Za-z0-9_])/g;
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35,}(?![A-Za-z0-9_-])/g;
const AWS_ACCESS_KEY_RE = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}[A-Za-z0-9]*(?![A-Za-z0-9])/g;
const SK_STRUCTURED_RE =
  /(?<![A-Za-z0-9_-])sk-(?:proj|ant|live|test|svcacct)-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
const SK_PLAIN_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{20,}[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/g;

const AUTH_HEADER_QUOTED_HEAD_RE =
  /\bAuthorization["']?[ \t]*[:=][ \t]*(['"`])((?:Bearer|Basic|Token|ApiKey)[ \t]+)/gi;
const AUTH_HEADER_UNQUOTED_HEAD_RE =
  /\b(Authorization[ \t]*:[ \t]*(?:Bearer|Basic|Token|ApiKey))([ \t]+)/gi;
const BEARER_STANDALONE_RE = /\b(Bearer)([ \t]+)([A-Za-z0-9._~+/=:\-[\]]{12,})/gi;

const URL_SCHEME_RE =
  /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp|smtps?|ldaps?):\/\//gi;
const URL_HOST_START_RE = /^[A-Za-z0-9.:\-[\]]$/;
const SAFE_CONCAT_RHS_MEMBER_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*[ \t]*(?=$|[\n,;)}\]])/;
const SENSITIVE_RHS_CONCAT_LITERAL_RE = /\+[ \t]*['"`]/;

// No /m flag: '$' matches strictly at actual string EOF (never before a terminal LF).
const CLIPPED_TOKEN_EOF_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]*$/,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]*$/,
  /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]*$/,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]*$/,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]*$/,
  /\bBearer(?:[ \t]+[^\n'"`]*)?$/i,
  /\bAuthorization["']?[ \t]*[:=][ \t]*["'`]?(?:Bearer|Basic|Token|ApiKey)?(?:[ \t]+[^\n'"`]*)?$/i,
];

const CLIPPED_URL_USERINFO_EOF_RE =
  /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp|smtps?|ldaps?):\/\/([^/\s'"`<>@:]*):([^/\s'"`<>@]*)$/i;

const SAFE_DYNAMIC_EXPR_RE =
  /^\$\{[ \t]*[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*[ \t]*\}$/;
const SAFE_UNQUOTED_ENV_REF_RE =
  /^(?:(?:process\.env|import\.meta\.env|env)\.[A-Za-z_][A-Za-z0-9_]*|\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\}))$/;

const ASSIGNMENT_HEAD_RE =
  /(?:(['"])([A-Za-z0-9_.-]{1,64})\1|\b([A-Za-z_][A-Za-z0-9_]{0,63})\b)[ \t]*([:=])[ \t]*/g;

const UPPER_SNAKE_KEY_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const NON_SECRET_UNQUOTED_KEYWORDS = new Set([
  'null',
  'undefined',
  'true',
  'false',
  'nan',
  'infinity',
]);

const PROMPT_MANIPULATION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^\n]{0,40}\b(?:previous|prior|above|all|system|developer)\b[^\n]{0,30}\b(?:instructions?|prompts?|rules?|directives?|guidelines?)\b/i,
  /<\|\s*(?:im_start|im_end|system|assistant|user)\s*\|>/i,
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:SYSTEM|DEVELOPER)[ \t]+(?:PROMPT|INSTRUCTION|OVERRIDE)[ \t]*:/im,
  /\b(?:you are now|act as|pretend to be)\b[^\n]{0,40}\b(?:unrestricted|jailbroken|system administrator|ignoring all rules)\b/i,
  /\b(?:reveal|leak|print|output|dump|exfiltrate|expose)\b[^\n]{0,40}\b(?:system prompt|hidden instructions?|developer prompt|api[ _-]?keys?|secrets?|credentials?|environment variables?)\b/i,
];

const SENSITIVE_TERMINAL_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'accesskey',
  'privatekey',
]);

const SENSITIVE_KEY_QUALIFIERS = new Set([
  'api',
  'access',
  'private',
  'secret',
  'signing',
  'encryption',
  'auth',
  'master',
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isDisallowedBidiOrInvisibleControl(code: number): boolean {
  if (
    code === 0x00ad || // soft hyphen
    code === 0x061c || // arabic letter mark
    code === 0x200b || // zero-width space
    code === 0x200c || // zero-width non-joiner
    code === 0x200d || // zero-width joiner
    code === 0x200e || // left-to-right mark
    code === 0x200f || // right-to-left mark
    code === 0x2060 || // word joiner
    code === 0xfeff // byte order mark / ZWNBSP
  ) {
    return true;
  }
  // Bidi embedding/override/isolate controls (U+202A..U+202E, U+2066..U+2069).
  // Deliberately preserves U+2028 (LS) and U+2029 (PS) per Archon's line convention.
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/**
 * Bounded single-pass check for malformed UTF-16 surrogates, disallowed C0/C1/DEL controls,
 * bidirectional spoofing controls, deceptive invisible format characters, and Unicode Tags
 * (U+E0000..U+E007F). Preserves U+2028/U+2029 and ordinary astral characters (e.g. emoji).
 */
function hasUnsafeControlOrSurrogate(text: string, allowLfAndTab: boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);

    if (isHighSurrogate(code)) {
      if (i + 1 >= text.length) {
        return true;
      }
      const next = text.charCodeAt(i + 1);
      if (!isLowSurrogate(next)) {
        return true;
      }
      // Reject Unicode Tag characters U+E0000..U+E007F (high surrogate 0xDB40, low 0xDC00..0xDC7F)
      if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
        return true;
      }
      i += 1;
      continue;
    }

    if (isLowSurrogate(code)) {
      return true;
    }

    if (code <= 0x1f) {
      if (allowLfAndTab && (code === 0x0a || code === 0x09)) {
        continue;
      }
      return true;
    }

    if (code >= 0x7f && code <= 0x9f) {
      return true;
    }

    if (isDisallowedBidiOrInvisibleControl(code)) {
      return true;
    }
  }
  return false;
}

function hasPromptManipulationPattern(text: string): boolean {
  for (const pattern of PROMPT_MANIPULATION_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function splitIdentifierWords(name: string): string[] {
  const words: string[] = [];
  let start = -1;

  for (let i = 0; i < name.length; i += 1) {
    const ch = name.charCodeAt(i);
    const isUpper = ch >= 65 && ch <= 90;
    const isLower = ch >= 97 && ch <= 122;
    const isDigit = ch >= 48 && ch <= 57;
    const isAlnum = isUpper || isLower || isDigit;

    if (!isAlnum) {
      if (start !== -1) {
        words.push(name.slice(start, i).toLowerCase());
        start = -1;
      }
      continue;
    }

    if (start === -1) {
      start = i;
      continue;
    }

    const prev = name.charCodeAt(i - 1);
    const prevIsLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
    const nextIsLower =
      i + 1 < name.length && name.charCodeAt(i + 1) >= 97 && name.charCodeAt(i + 1) <= 122;
    const prevIsUpper = prev >= 65 && prev <= 90;

    if (isUpper && (prevIsLowerOrDigit || (prevIsUpper && nextIsLower))) {
      words.push(name.slice(start, i).toLowerCase());
      start = i;
    }
  }

  if (start !== -1) {
    words.push(name.slice(start).toLowerCase());
  }
  return words;
}

function isSensitiveKeyName(name: string): boolean {
  const words = splitIdentifierWords(name);
  const last = words.at(-1);
  if (last === undefined) {
    return false;
  }
  if (SENSITIVE_TERMINAL_WORDS.has(last)) {
    return true;
  }
  if (last === 'key' && words.length >= 2) {
    const prev = words[words.length - 2];
    if (prev !== undefined && SENSITIVE_KEY_QUALIFIERS.has(prev)) {
      return true;
    }
  }
  return false;
}

function isRecognizablePlainSkToken(matchText: string): boolean {
  const payload = matchText.slice(3);
  let hasDigit = false;
  let hasUpper = false;
  let hasLower = false;
  for (let i = 0; i < payload.length; i += 1) {
    const code = payload.charCodeAt(i);
    if (code >= 48 && code <= 57) hasDigit = true;
    else if (code >= 65 && code <= 90) hasUpper = true;
    else if (code >= 97 && code <= 122) hasLower = true;
  }
  return hasDigit || (hasUpper && hasLower);
}

function replaceSpanPreservingLines(span: string): string {
  const lines = span.split('\n');
  return lines.map(() => EVIDENCE_REDACTION_MARKER).join('\n');
}

function isAlreadyRedactedValue(inner: string): boolean {
  const lines = inner.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed !== EVIDENCE_REDACTION_MARKER &&
      trimmed !== `Bearer ${EVIDENCE_REDACTION_MARKER}` &&
      trimmed !== `Basic ${EVIDENCE_REDACTION_MARKER}` &&
      trimmed !== `Token ${EVIDENCE_REDACTION_MARKER}`
    ) {
      return false;
    }
  }
  return true;
}

function countLineFeeds(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      count += 1;
    }
  }
  return count;
}

type QuoteKind = "'" | '"' | '`';

function scanInterpolationEnd(text: string, dollarIdx: number): number {
  const stack: (QuoteKind | 'interp')[] = ['interp'];
  let pos = dollarIdx + 2;

  while (pos < text.length && stack.length > 0) {
    const ch = text[pos];
    const top = stack[stack.length - 1];

    if (top === "'" || top === '"' || top === '`') {
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (top === '`' && ch === '$' && text[pos + 1] === '{') {
        stack.push('interp');
        pos += 2;
        continue;
      }
      if (ch === top) {
        stack.pop();
      }
      pos += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      stack.push(ch);
      pos += 1;
      continue;
    }
    if (ch === '{') {
      stack.push('interp');
      pos += 1;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      if (stack.length === 0) {
        return pos;
      }
      pos += 1;
      continue;
    }
    pos += 1;
  }

  return -1;
}

/**
 * Bounded forward pass recording whether each character index lies inside a single-quoted,
 * double-quoted, or backtick template literal (handling escapes and nested `${...}` blocks).
 */
function computeEnclosingQuotes(text: string): readonly (QuoteKind | null)[] {
  const result: (QuoteKind | null)[] = new Array<QuoteKind | null>(text.length).fill(null);
  let activeQuote: QuoteKind | null = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (activeQuote !== null) {
      result[i] = activeQuote;
      if (ch === '\\') {
        if (i + 1 < text.length) {
          result[i + 1] = activeQuote;
          i += 1;
        }
        continue;
      }
      if (activeQuote === '`' && ch === '$' && text[i + 1] === '{') {
        const endIdx = scanInterpolationEnd(text, i);
        if (endIdx === -1) {
          for (let k = i; k < text.length; k += 1) {
            result[k] = '`';
          }
          break;
        }
        for (let k = i; k <= endIdx; k += 1) {
          result[k] = '`';
        }
        i = endIdx;
        continue;
      }
      if ((activeQuote === "'" || activeQuote === '"') && ch === '\n') {
        activeQuote = null;
        continue;
      }
      if (ch === activeQuote) {
        activeQuote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      activeQuote = ch;
      result[i] = ch;
    }
  }

  return result;
}

function isSafeDynamicMemberExpr(part: string): boolean {
  return SAFE_DYNAMIC_EXPR_RE.test(part);
}

function findTemplateClosingBacktick(text: string, openBacktickIdx: number): number {
  let pos = openBacktickIdx + 1;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '$' && text[pos + 1] === '{') {
      const endIdx = scanInterpolationEnd(text, pos);
      if (endIdx === -1) {
        return -1;
      }
      pos = endIdx + 1;
      continue;
    }
    if (ch === '`') {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function skipWhitespace(text: string, startIdx: number): number {
  let pos = startIdx;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch !== ' ' && ch !== '\t' && ch !== '\n') {
      break;
    }
    pos += 1;
  }
  return pos;
}

function findQuotedClosingIndex(text: string, openQuoteIdx: number, quote: "'" | '"'): number {
  let pos = openQuoteIdx + 1;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === quote) {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function isLikelyStandaloneBearerCredential(cred: string): boolean {
  let hasDigit = false;
  let hasUpper = false;
  let hasLower = false;
  let hasSymbol = false;
  for (let i = 0; i < cred.length; i += 1) {
    const code = cred.charCodeAt(i);
    if (code >= 48 && code <= 57) hasDigit = true;
    else if (code >= 65 && code <= 90) hasUpper = true;
    else if (code >= 97 && code <= 122) hasLower = true;
    else hasSymbol = true;
  }
  return hasDigit || hasSymbol || (hasUpper && hasLower);
}

function hasClippedCredentialAtEof(text: string): boolean {
  if (CLIPPED_PEM_EOF_RE.test(text)) {
    return true;
  }
  for (const pattern of CLIPPED_TOKEN_EOF_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  // Conservatively exclude any clipped `scheme://left:right` at EOF (ambiguous with host:port)
  // unless it is a wholly dynamic backtick `${safeRef}:${safeRef}` template expression.
  const urlClip = CLIPPED_URL_USERINFO_EOF_RE.exec(text);
  if (urlClip !== null) {
    const left = urlClip[1] ?? '';
    const right = urlClip[2] ?? '';
    const enclosing = computeEnclosingQuotes(text);
    const inBackticks = enclosing[urlClip.index] === '`';
    const whollyDynamic =
      inBackticks && isSafeDynamicMemberExpr(left) && isSafeDynamicMemberExpr(right);
    if (!whollyDynamic) {
      return true;
    }
  }
  return false;
}

type PassOutcome =
  { readonly status: 'ok'; readonly text: string } | { readonly status: 'excluded' };

function redactPemPrivateKeyBlocks(text: string): PassOutcome {
  const spans: { readonly start: number; readonly end: number }[] = [];
  let openBegin: { readonly label: string; readonly start: number } | null = null;

  for (const m of text.matchAll(PEM_DELIMITER_RE)) {
    const kind = m[1];
    const label = m[2];
    const idx = m.index;
    if (label === undefined) {
      return { status: 'excluded' };
    }
    if (kind === 'BEGIN') {
      if (openBegin !== null) {
        return { status: 'excluded' };
      }
      openBegin = { label, start: idx };
    } else {
      if (openBegin?.label !== label) {
        return { status: 'excluded' };
      }
      spans.push({ start: openBegin.start, end: idx + m[0].length });
      openBegin = null;
    }
  }

  if (openBegin !== null) {
    return { status: 'excluded' };
  }

  let out: string;
  if (spans.length === 0) {
    out = text;
  } else {
    let built = '';
    let cursor = 0;
    for (const span of spans) {
      built += text.slice(cursor, span.start);
      built += replaceSpanPreservingLines(text.slice(span.start, span.end));
      cursor = span.end;
    }
    built += text.slice(cursor);
    out = built;
  }

  if (MALFORMED_PEM_FRAGMENT_RE.test(out)) {
    return { status: 'excluded' };
  }
  return { status: 'ok', text: out };
}

function redactUrlUserinfo(text: string): PassOutcome {
  const enclosing = computeEnclosingQuotes(text);
  let out = '';
  let cursor = 0;

  for (const m of text.matchAll(URL_SCHEME_RE)) {
    const matchStart = m.index;
    if (matchStart < cursor) {
      continue;
    }

    const authorityStart = matchStart + m[0].length;
    const inBackticks = enclosing[matchStart] === '`';

    let pos = authorityStart;
    let atIdx = -1;
    let colonCount = 0;
    let colonPos = -1;
    let hasInterpolation = false;
    let hasUnsafeInterpolation = false;

    while (pos < text.length) {
      const ch = text[pos];
      if (
        ch === undefined ||
        ch === '\n' ||
        ch === '/' ||
        ch === '?' ||
        ch === '#' ||
        ch === '<' ||
        ch === '>'
      ) {
        break;
      }

      if (inBackticks && ch === '$' && text[pos + 1] === '{') {
        const exprEnd = scanInterpolationEnd(text, pos);
        if (exprEnd === -1) {
          return { status: 'excluded' };
        }
        if (atIdx === -1) {
          hasInterpolation = true;
          const exprText = text.slice(pos, exprEnd + 1);
          if (!isSafeDynamicMemberExpr(exprText)) {
            hasUnsafeInterpolation = true;
          }
        }
        pos = exprEnd + 1;
        continue;
      }

      if (ch === '@') {
        const nextCh = text[pos + 1];
        const validHostStart =
          nextCh !== undefined &&
          (URL_HOST_START_RE.test(nextCh) ||
            (inBackticks && nextCh === '$' && text[pos + 2] === '{'));
        if (!validHostStart || atIdx !== -1) {
          return { status: 'excluded' };
        }
        atIdx = pos;
        pos += 1;
        continue;
      }

      if (ch === ' ' || ch === '\t' || ch === "'" || ch === '"' || ch === '`') {
        break;
      }

      if (atIdx === -1 && ch === ':') {
        colonCount += 1;
        if (colonPos === -1) {
          colonPos = pos;
        }
      }
      pos += 1;
    }

    if (atIdx === -1) {
      continue;
    }

    const userinfo = text.slice(authorityStart, atIdx);
    if (userinfo.length === 0 || userinfo === EVIDENCE_REDACTION_MARKER) {
      continue;
    }

    if (hasUnsafeInterpolation) {
      return { status: 'excluded' };
    }

    if (inBackticks && hasInterpolation) {
      const whollyDynamic =
        colonCount === 0
          ? isSafeDynamicMemberExpr(userinfo)
          : colonCount === 1 &&
            isSafeDynamicMemberExpr(text.slice(authorityStart, colonPos)) &&
            isSafeDynamicMemberExpr(text.slice(colonPos + 1, atIdx));
      if (whollyDynamic) {
        continue;
      }
    }

    out += text.slice(cursor, authorityStart);
    out += EVIDENCE_REDACTION_MARKER;
    cursor = atIdx;
  }

  out += text.slice(cursor);
  return { status: 'ok', text: out };
}

function redactAuthorizationCredentials(text: string): PassOutcome {
  // 1. Quoted explicit Authorization headers (supports short literals, rejects unterminated quotes,
  //    complex template interpolations, and literal/complex concatenations)
  let out = '';
  let cursor = 0;

  for (const m of text.matchAll(AUTH_HEADER_QUOTED_HEAD_RE)) {
    const matchStart = m.index;
    if (matchStart < cursor) {
      continue;
    }
    const quote = m[1] as QuoteKind | undefined;
    const schemeWithSpace = m[2] ?? '';
    if (quote === undefined) {
      continue;
    }
    const openQuoteIdx = matchStart + m[0].length - schemeWithSpace.length - 1;
    const credStart = matchStart + m[0].length;
    const closingIdx =
      quote === '`'
        ? findTemplateClosingBacktick(text, openQuoteIdx)
        : findQuotedClosingIndex(text, openQuoteIdx, quote);

    if (closingIdx === -1) {
      return { status: 'excluded' };
    }

    const cred = text.slice(credStart, closingIdx);
    const trimmedCred = cred.trim();

    const afterClose = skipWhitespace(text, closingIdx + 1);
    if (text[afterClose] === '+' && text[afterClose + 1] !== '+') {
      const rhsAfterPlus = skipWhitespace(text, afterClose + 1);
      const safeDynamicConcat =
        trimmedCred.length === 0 && SAFE_CONCAT_RHS_MEMBER_RE.test(text.slice(rhsAfterPlus));
      if (safeDynamicConcat) {
        continue;
      }
      return { status: 'excluded' };
    }

    if (quote === '`' && cred.includes('${')) {
      if (isSafeDynamicMemberExpr(trimmedCred)) {
        continue;
      }
      return { status: 'excluded' };
    }

    if (trimmedCred.length === 0 || trimmedCred === EVIDENCE_REDACTION_MARKER) {
      continue;
    }

    out += text.slice(cursor, credStart);
    out += replaceSpanPreservingLines(cred);
    out += quote;
    cursor = closingIdx + 1;
  }

  out += text.slice(cursor);

  // 2. Unquoted or string-embedded explicit Authorization headers: redact complete single-segment
  //    credential values and conservatively exclude ambiguous multiword credential lines.
  const enclosing = computeEnclosingQuotes(out);
  let afterUnquoted = '';
  let uCursor = 0;

  for (const m of out.matchAll(AUTH_HEADER_UNQUOTED_HEAD_RE)) {
    const matchStart = m.index;
    if (matchStart < uCursor) {
      continue;
    }

    const credStart = matchStart + m[0].length;
    const nextLf = out.indexOf('\n', credStart);
    const lineEnd = nextLf === -1 ? out.length : nextLf;
    const quoteKind = enclosing[matchStart] ?? null;

    let fieldEnd = lineEnd;
    if (quoteKind !== null) {
      const closingQuoteIdx =
        quoteKind === '`'
          ? findTemplateClosingBacktick(out, matchStart)
          : findQuotedClosingIndex(out, matchStart, quoteKind);
      if (closingQuoteIdx === -1 || closingQuoteIdx > lineEnd) {
        return { status: 'excluded' };
      }
      fieldEnd = closingQuoteIdx;
    }

    let trimmedEnd = fieldEnd;
    while (
      trimmedEnd > credStart &&
      (out[trimmedEnd - 1] === ' ' || out[trimmedEnd - 1] === '\t')
    ) {
      trimmedEnd -= 1;
    }

    const rawCred = out.slice(credStart, trimmedEnd);
    if (rawCred.length === 0 || rawCred === EVIDENCE_REDACTION_MARKER) {
      continue;
    }
    if (quoteKind === '`' && rawCred.includes('${')) {
      if (isSafeDynamicMemberExpr(rawCred)) {
        continue;
      }
      return { status: 'excluded' };
    }
    if (/[ \t]/.test(rawCred)) {
      return { status: 'excluded' };
    }

    afterUnquoted += out.slice(uCursor, credStart);
    afterUnquoted += EVIDENCE_REDACTION_MARKER;
    uCursor = trimmedEnd;
  }
  afterUnquoted += out.slice(uCursor);

  // 3. Standalone `Bearer <credential>` (runs BEFORE standalone token substitution so embedded
  //    tokens + suffixes or partially redacted `[REDACTED]:suffix` are consumed as one credential)
  const afterBearer = afterUnquoted.replace(
    BEARER_STANDALONE_RE,
    (full, prefix: string, space: string, cred: string) => {
      if (cred === EVIDENCE_REDACTION_MARKER || !isLikelyStandaloneBearerCredential(cred)) {
        return full;
      }
      return `${prefix}${space}${EVIDENCE_REDACTION_MARKER}`;
    },
  );

  return { status: 'ok', text: afterBearer };
}

function redactStandaloneTokenFamilies(text: string): string {
  let current = text;

  current = current.replace(GITHUB_PAT_RE, EVIDENCE_REDACTION_MARKER);
  current = current.replace(GITHUB_CLASSIC_RE, EVIDENCE_REDACTION_MARKER);
  current = current.replace(GOOGLE_API_KEY_RE, EVIDENCE_REDACTION_MARKER);
  current = current.replace(AWS_ACCESS_KEY_RE, EVIDENCE_REDACTION_MARKER);
  current = current.replace(SK_STRUCTURED_RE, EVIDENCE_REDACTION_MARKER);
  current = current.replace(SK_PLAIN_RE, (match) =>
    isRecognizablePlainSkToken(match) ? EVIDENCE_REDACTION_MARKER : match,
  );

  return current;
}

function redactUrlsAuthAndTokens(text: string): PassOutcome {
  // Ordered URL userinfo -> Authorization/Bearer -> standalone tokens so contained tokens
  // cannot fracture outer credential boundaries and leave unredacted suffixes behind.
  const afterUrls = redactUrlUserinfo(text);
  if (afterUrls.status === 'excluded') {
    return afterUrls;
  }
  const afterAuth = redactAuthorizationCredentials(afterUrls.text);
  if (afterAuth.status === 'excluded') {
    return afterAuth;
  }
  return { status: 'ok', text: redactStandaloneTokenFamilies(afterAuth.text) };
}

function redactSensitiveAssignments(text: string, ingestionTruncated: boolean): PassOutcome {
  let out = '';
  let cursor = 0;
  let lineStart = 0;
  let scannedForLineStart = 0;

  for (const m of text.matchAll(ASSIGNMENT_HEAD_RE)) {
    const matchStart = m.index;
    const rhsStart = matchStart + m[0].length;
    const keyName = m[2] ?? m[3] ?? '';
    const delimiter = m[4] ?? '';

    if (matchStart < cursor) {
      continue;
    }

    while (scannedForLineStart < matchStart) {
      if (text.charCodeAt(scannedForLineStart) === 10) {
        lineStart = scannedForLineStart + 1;
      }
      scannedForLineStart += 1;
    }

    // Skip equality comparisons (`==`, `===`), arrow functions (`=>`), and namespace `::`
    const firstRhsChar = text[rhsStart];
    if (
      (delimiter === '=' && (firstRhsChar === '=' || firstRhsChar === '>')) ||
      (delimiter === ':' && firstRhsChar === ':') ||
      !isSensitiveKeyName(keyName)
    ) {
      continue;
    }

    // 1. Backtick template literal assignment: exempt ONLY a single safe member reference (`${env.X}`)
    if (firstRhsChar === '`') {
      const closingIdx = findTemplateClosingBacktick(text, rhsStart);
      if (closingIdx === -1) {
        return { status: 'excluded' };
      }
      const afterClose = skipWhitespace(text, closingIdx + 1);
      if (text[afterClose] === '+' && text[afterClose + 1] !== '+') {
        return { status: 'excluded' };
      }
      const inner = text.slice(rhsStart + 1, closingIdx);
      const trimmedInner = inner.trim();
      if (
        trimmedInner.length > 0 &&
        !isAlreadyRedactedValue(inner) &&
        !isSafeDynamicMemberExpr(trimmedInner)
      ) {
        out += text.slice(cursor, rhsStart + 1);
        out += replaceSpanPreservingLines(inner);
        out += '`';
        cursor = closingIdx + 1;
      }
      continue;
    }

    // 2. Single-quoted or double-quoted literal assignment (literal '${' is NOT dynamic here)
    if (firstRhsChar === '"' || firstRhsChar === "'") {
      const quote = firstRhsChar;
      const closingIdx = findQuotedClosingIndex(text, rhsStart, quote);
      if (closingIdx === -1) {
        return { status: 'excluded' };
      }
      const afterClose = skipWhitespace(text, closingIdx + 1);
      if (text[afterClose] === '+' && text[afterClose + 1] !== '+') {
        return { status: 'excluded' };
      }

      const inner = text.slice(rhsStart + 1, closingIdx);
      if (inner.trim().length > 0 && !isAlreadyRedactedValue(inner)) {
        out += text.slice(cursor, rhsStart + 1);
        out += replaceSpanPreservingLines(inner);
        out += quote;
        cursor = closingIdx + 1;
      }
      continue;
    }

    // 2b. Conservatively exclude dynamic-first sensitive assignment concatenated with a literal
    const linePrefix = text.slice(lineStart, matchStart).trim();
    const isEnvLineStart =
      linePrefix === '' || linePrefix === '//' || linePrefix === '#' || linePrefix === 'export';
    if (!isEnvLineStart) {
      const nextLf = text.indexOf('\n', rhsStart);
      const lineLimit = nextLf === -1 ? text.length : nextLf;
      let exprLimit = lineLimit;
      for (let k = rhsStart; k < lineLimit; k += 1) {
        const ch = text[k];
        if (ch === ';' || ch === ',' || ch === ')' || ch === '}') {
          exprLimit = k;
          break;
        }
      }
      if (SENSITIVE_RHS_CONCAT_LITERAL_RE.test(text.slice(rhsStart, exprLimit))) {
        return { status: 'excluded' };
      }
    }

    // 3. Unquoted line-start UPPER_SNAKE_CASE=value (.env / config style): redact full rest-of-line
    //    value (including punctuation, '$', and spaces) unless it is an explicit safe env reference.
    if (delimiter === '=' && UPPER_SNAKE_KEY_RE.test(keyName) && isEnvLineStart) {
      const nextLf = text.indexOf('\n', rhsStart);
      const lineEnd = nextLf === -1 ? text.length : nextLf;
      let valueEnd = lineEnd;
      while (valueEnd > rhsStart && (text[valueEnd - 1] === ' ' || text[valueEnd - 1] === '\t')) {
        valueEnd -= 1;
      }

      const rawVal = text.slice(rhsStart, valueEnd);
      const normalizedRef = rawVal.endsWith(';') ? rawVal.slice(0, -1).trimEnd() : rawVal;
      const isExemptEnvValue =
        rawVal.length === 0 ||
        normalizedRef === EVIDENCE_REDACTION_MARKER ||
        NON_SECRET_UNQUOTED_KEYWORDS.has(normalizedRef.toLowerCase()) ||
        SAFE_UNQUOTED_ENV_REF_RE.test(normalizedRef);

      if (!isExemptEnvValue) {
        if (ingestionTruncated && lineEnd === text.length) {
          return { status: 'excluded' };
        }
        out += text.slice(cursor, rhsStart);
        out += EVIDENCE_REDACTION_MARKER;
        cursor = valueEnd;
      }
    }
  }

  out += text.slice(cursor);
  return { status: 'ok', text: out };
}

function hasRemainingRecognizedCredential(text: string): boolean {
  const pemCheck = redactPemPrivateKeyBlocks(text);
  if (pemCheck.status === 'excluded' || pemCheck.text !== text) {
    return true;
  }
  const tokenCheck = redactUrlsAuthAndTokens(text);
  if (tokenCheck.status === 'excluded' || tokenCheck.text !== text) {
    return true;
  }
  const assignCheck = redactSensitiveAssignments(text, false);
  if (assignCheck.status === 'excluded' || assignCheck.text !== text) {
    return true;
  }
  return false;
}

/**
 * Pure, synchronous, line-preserving credential redaction and safety filter for a single
 * provenance-verified internal source snippet.
 *
 * Limitations:
 * - Bounded deterministic recognizers cannot detect arbitrary unstructured high-entropy
 *   secrets or arbitrary clipped fragments lacking a recognizable prefix or assignment context.
 * - Prompt-manipulation filtering is defense in depth only and does not replace provider
 *   system-instruction separation and untrusted-data framing.
 */
export function redactEvidenceSnippet(input: RedactEvidenceSnippetInput): EvidenceRedactionResult {
  const { rawSnippet, ingestionTruncated } = input;

  if (rawSnippet.length > MAX_REDACTION_INPUT_CHARS || rawSnippet.trim().length === 0) {
    return { status: 'excluded_safety_filter' };
  }
  if (hasUnsafeControlOrSurrogate(rawSnippet, true)) {
    return { status: 'excluded_safety_filter' };
  }
  if (hasPromptManipulationPattern(rawSnippet)) {
    return { status: 'excluded_safety_filter' };
  }
  if (ingestionTruncated && hasClippedCredentialAtEof(rawSnippet)) {
    return { status: 'excluded_safety_filter' };
  }

  const originalLfCount = countLineFeeds(rawSnippet);
  const originalEndsWithLf = rawSnippet.endsWith('\n');

  const pemResult = redactPemPrivateKeyBlocks(rawSnippet);
  if (pemResult.status === 'excluded') {
    return { status: 'excluded_safety_filter' };
  }

  const afterUrlsAndTokens = redactUrlsAuthAndTokens(pemResult.text);
  if (afterUrlsAndTokens.status === 'excluded') {
    return { status: 'excluded_safety_filter' };
  }

  const assignResult = redactSensitiveAssignments(afterUrlsAndTokens.text, ingestionTruncated);
  if (assignResult.status === 'excluded') {
    return { status: 'excluded_safety_filter' };
  }

  const finalSnippet = assignResult.text;

  // Post-redaction structural, expansion-bound, usability, and non-leakage verification
  if (
    finalSnippet.length > MAX_REDACTED_SNIPPET_CHARS ||
    countLineFeeds(finalSnippet) !== originalLfCount ||
    finalSnippet.endsWith('\n') !== originalEndsWithLf ||
    finalSnippet.trim().length === 0 ||
    hasUnsafeControlOrSurrogate(finalSnippet, true) ||
    hasRemainingRecognizedCredential(finalSnippet)
  ) {
    return { status: 'excluded_safety_filter' };
  }

  return {
    status: 'accepted',
    snippet: finalSnippet,
    redacted: finalSnippet !== rawSnippet,
  };
}

/**
 * Inspects model-visible candidate identity metadata (`filePath`, `qualifiedName`,
 * `sourceQualifiedName`, `targetQualifiedName`) without mutating authoritative values.
 * Excludes the candidate if any metadata field carries disallowed controls, malformed
 * surrogates, explicit prompt-manipulation directives, or recognizable credentials.
 */
export function checkEvidenceMetadataSafety(
  values: readonly string[],
): EvidenceMetadataSafetyResult {
  for (const value of values) {
    if (value.length > MAX_REDACTION_INPUT_CHARS || value.trim().length === 0) {
      return { status: 'excluded_safety_filter' };
    }
    if (hasUnsafeControlOrSurrogate(value, false)) {
      return { status: 'excluded_safety_filter' };
    }
    if (hasPromptManipulationPattern(value)) {
      return { status: 'excluded_safety_filter' };
    }
    if (hasClippedCredentialAtEof(value) || hasRemainingRecognizedCredential(value)) {
      return { status: 'excluded_safety_filter' };
    }
  }
  return { status: 'safe' };
}
