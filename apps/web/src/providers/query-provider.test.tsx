import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QueryProvider, createQueryClient } from '@/providers/query-provider';

interface ClientProbeProps {
  readonly label: string;
  readonly onClient: (client: QueryClient) => void;
}

function ClientProbe({ label, onClient }: ClientProbeProps): ReactElement {
  const client = useQueryClient();
  onClient(client);
  return <div>{label}</div>;
}

describe('apps/web QueryProvider', () => {
  it('configures conservative default options with retry disabled and zero queries on mount', () => {
    const client = createQueryClient();
    const defaults = client.getDefaultOptions();

    expect(defaults.queries?.retry).toBe(false);
    expect(defaults.queries?.refetchOnWindowFocus).toBe(false);
    expect(defaults.queries?.refetchOnReconnect).toBe(false);
    expect(defaults.mutations?.retry).toBe(false);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });

  it('preserves the same QueryClient instance across rerenders without triggering network requests', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network requests are forbidden in QueryProvider tests.'));
    const observed: QueryClient[] = [];

    try {
      const { rerender } = render(
        <QueryProvider>
          <ClientProbe
            label="initial"
            onClient={(client) => {
              observed.push(client);
            }}
          />
        </QueryProvider>,
      );

      expect(screen.getByText('initial')).toBeInTheDocument();

      rerender(
        <QueryProvider>
          <ClientProbe
            label="updated"
            onClient={(client) => {
              observed.push(client);
            }}
          />
        </QueryProvider>,
      );

      expect(screen.getByText('updated')).toBeInTheDocument();
      expect(observed.length).toBeGreaterThanOrEqual(2);

      const firstClient = observed[0];
      expect(firstClient).toBeDefined();
      for (const client of observed) {
        expect(client).toBe(firstClient);
      }

      if (firstClient !== undefined) {
        expect(firstClient.getDefaultOptions().queries?.retry).toBe(false);
        expect(firstClient.getDefaultOptions().mutations?.retry).toBe(false);
        expect(firstClient.getQueryCache().getAll()).toHaveLength(0);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('creates independent QueryClient instances across separate server renders', () => {
    const serverClients: QueryClient[] = [];

    const firstMarkup = renderToStaticMarkup(
      <QueryProvider>
        <ClientProbe
          label="request-1"
          onClient={(client) => {
            serverClients.push(client);
          }}
        />
      </QueryProvider>,
    );
    const secondMarkup = renderToStaticMarkup(
      <QueryProvider>
        <ClientProbe
          label="request-2"
          onClient={(client) => {
            serverClients.push(client);
          }}
        />
      </QueryProvider>,
    );

    expect(firstMarkup).toContain('request-1');
    expect(secondMarkup).toContain('request-2');
    expect(serverClients).toHaveLength(2);
    expect(serverClients[0]).toBeDefined();
    expect(serverClients[1]).toBeDefined();
    expect(serverClients[0]).not.toBe(serverClients[1]);
  });
});
