'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { CircleHelp, X } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '@/components/ui/button';

export function GraphGuide(): ReactElement {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button variant="secondary" className="min-h-8 px-2 py-1 text-xs">
          <CircleHelp aria-hidden="true" className="size-4" /> Graph help
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="archon-guide fixed top-1/2 left-1/2 z-50 max-h-[85dvh] w-11/12 max-w-lg -translate-x-1/2 -translate-y-1/2 space-y-3 overflow-auto rounded-xl border border-slate-300 bg-white p-5 text-slate-900 shadow-xl">
          <div className="flex items-center justify-between gap-2">
            <Dialog.Title className="text-lg font-semibold">Explore the architecture</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="secondary" aria-label="Close graph help" className="min-h-9 px-2">
                <X aria-hidden="true" className="size-4" />
              </Button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="text-sm text-slate-600">
            The graph represents the confirmed analyzed snapshot, not a live GitHub branch.
          </Dialog.Description>
          <ul className="list-disc space-y-2 pl-5 text-sm">
            <li>Use folder, file and function projections to change the semantic scope.</li>
            <li>
              Explore a node to drill into its scope; Select a node to inspect its dependencies.
            </li>
            <li>Pan, zoom or fit the canvas without changing the graph projection.</li>
            <li>Browse graph nodes locally or explicitly search the entire analyzed repository.</li>
            <li>
              Change impact is structural evidence. AI reports are optional advisory analysis.
            </li>
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
