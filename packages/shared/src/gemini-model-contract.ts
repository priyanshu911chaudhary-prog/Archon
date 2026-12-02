import { z } from 'zod';

export const MAX_GEMINI_MODEL_LENGTH = 100 as const;
export const GEMINI_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Validates a plain Gemini model identifier (no URLs, path separators, query strings,
 * fragments, whitespace, control characters, or traversal-like `..` sequences).
 */
export const geminiModelIdentifierSchema = z
  .string()
  .min(1, { error: 'Model identifier must not be empty' })
  .max(MAX_GEMINI_MODEL_LENGTH, {
    error: `Model identifier must be <= ${String(MAX_GEMINI_MODEL_LENGTH)} characters`,
  })
  .regex(GEMINI_MODEL_ID_RE, {
    error:
      'Must be a plain model identifier using only ASCII letters, digits, ".", "_", or "-" (no URLs, paths, spaces, or control characters)',
  })
  .refine((val) => !val.includes('..') && !val.endsWith('.'), {
    error: 'Model identifier must not contain ".." or end with "."',
  });
