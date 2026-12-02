import { afterEach, describe, expect, it } from 'vitest';
import { PublicEnvValidationError, getPublicEnv, parsePublicEnv } from '@/lib/env';

describe('apps/web public environment validation', () => {
  const originalApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL;

  afterEach(() => {
    if (originalApiBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_API_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBaseUrl;
    }
  });

  it('accepts valid HTTP and HTTPS origins and normalizes optional trailing slash and casing', () => {
    const validCases: readonly (readonly [string, string])[] = [
      ['http://localhost:4000', 'http://localhost:4000'],
      ['http://localhost:4000/', 'http://localhost:4000'],
      ['HTTP://LOCALHOST:4000/', 'http://localhost:4000'],
      ['http://localhost:80/', 'http://localhost'],
      ['http://127.0.0.1:4000', 'http://127.0.0.1:4000'],
      ['http://127.0.0.1:4000/', 'http://127.0.0.1:4000'],
      ['http://[::1]:4000/', 'http://[::1]:4000'],
      ['http://[0:0:0:0:0:0:0:1]:4000/', 'http://[::1]:4000'],
      ['https://localhost:4000', 'https://localhost:4000'],
      ['https://api.archon.example', 'https://api.archon.example'],
      ['https://api.archon.example/', 'https://api.archon.example'],
      ['HTTPS://API.Archon.Example:443/', 'https://api.archon.example'],
      ['https://api.archon.example:8443/', 'https://api.archon.example:8443'],
    ];

    for (const [input, expectedOrigin] of validCases) {
      const parsed = parsePublicEnv(input);
      expect(parsed).toEqual({ apiBaseUrl: expectedOrigin });
      expect(Object.isFrozen(parsed)).toBe(true);
    }
  });

  it('rejects missing, blank, or whitespace-padded NEXT_PUBLIC_API_BASE_URL values', () => {
    const invalidWhitespaceCases: readonly (string | undefined)[] = [
      undefined,
      '',
      '   ',
      '\t\n',
      ' http://localhost:4000',
      'http://localhost:4000 ',
      ' http://localhost:4000 ',
      'http://local host:4000',
      'http://localhost:4000\n',
      'http://localhost:4000\u0000',
    ];

    for (const raw of invalidWhitespaceCases) {
      expect(() => parsePublicEnv(raw)).toThrow(PublicEnvValidationError);
    }
  });

  it('rejects credentials, non-root paths, query strings, hash fragments, and non-HTTP protocols', () => {
    const invalidOriginCases: readonly string[] = [
      'ftp://api.archon.example',
      'javascript:alert(1)',
      'file:///tmp/api',
      'localhost:4000',
      'http://',
      'https:///',
      'http://api.archon.example',
      'http://api.archon.example:4000',
      'http://api.archon.example/',
      'http://192.168.1.10:4000',
      'http://0.0.0.0:4000',
      'http://127.0.0.2:4000',
      'http://[::2]:4000',
      'http://localhost.example.com:4000',
      'http://localhost.:4000',
      'http://user:pass@localhost:4000',
      'https://token@api.archon.example',
      'https://@api.archon.example',
      'http://localhost:4000/api',
      'http://localhost:4000/api/v1',
      'http://localhost:4000//',
      'http://localhost:4000/.',
      'http://localhost:4000/..',
      'http://localhost:4000?',
      'http://localhost:4000/?',
      'http://localhost:4000?foo=bar',
      'http://localhost:4000#',
      'http://localhost:4000/#',
      'http://localhost:4000#section',
      'http://localhost:4000\\',
      'http://localhost:99999',
    ];

    const secret = 'ARCHON_SYNTH_ENV_CREDENTIAL_81B2B';
    try {
      parsePublicEnv(`https://${secret}@api.archon.example`);
      throw new Error('Expected credentials to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(PublicEnvValidationError);
      if (error instanceof PublicEnvValidationError) {
        expect(error.message).not.toContain(secret);
      }
    }

    for (const raw of invalidOriginCases) {
      let caught: unknown;
      try {
        parsePublicEnv(raw);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught, `Expected "${raw}" to throw PublicEnvValidationError`).toBeInstanceOf(
        PublicEnvValidationError,
      );
      if (caught instanceof PublicEnvValidationError) {
        expect(caught.code).toBe('INVALID_PUBLIC_ENV');
        expect(caught.name).toBe('PublicEnvValidationError');
      }
    }
  });

  it('reads and validates process.env.NEXT_PUBLIC_API_BASE_URL via getPublicEnv without silent fallbacks', () => {
    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://api.archon.example/';
    expect(getPublicEnv()).toEqual({ apiBaseUrl: 'https://api.archon.example' });

    process.env.NEXT_PUBLIC_API_BASE_URL = 'http://127.0.0.1:4000/';
    expect(getPublicEnv()).toEqual({ apiBaseUrl: 'http://127.0.0.1:4000' });

    process.env.NEXT_PUBLIC_API_BASE_URL = 'http://api.archon.example';
    expect(() => getPublicEnv()).toThrow(PublicEnvValidationError);

    delete process.env.NEXT_PUBLIC_API_BASE_URL;
    expect(() => getPublicEnv()).toThrow(PublicEnvValidationError);

    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://api.archon.example/v1';
    expect(() => getPublicEnv()).toThrow(PublicEnvValidationError);
  });
});
