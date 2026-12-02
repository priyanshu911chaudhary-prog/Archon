'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactElement, type ReactNode } from 'react';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export interface QueryProviderProps {
  readonly children: ReactNode;
}

/**
 * Client-side TanStack Query provider mounted once in `RootLayout` above route Suspense
 * boundaries (`loading.tsx`). Creates a fresh `QueryClient` per server render/request
 * (never a shared server singleton) and retains a stable instance across browser rerenders.
 */
export function QueryProvider({ children }: QueryProviderProps): ReactElement {
  const [queryClient] = useState(createQueryClient);

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
