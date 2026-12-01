import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Test-only fixture: never depend on a developer's inherited public origin.
process.env.NEXT_PUBLIC_API_BASE_URL = 'http://localhost:4000';

afterEach(() => {
  cleanup();
});
