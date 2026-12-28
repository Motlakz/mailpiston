'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Icon } from '@/components/icon';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, useConfirm } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { RenameDialog } from '@/components/ui/rename-dialog';
import { apiRequest, messageFor } from '@/lib/api-client';

export function EndpointMenu({
  endpointId,
  name,
  enabled,
  connected,
}: {
  endpointId: string;
  name: string;
  enabled: boolean;
  /** How many addresses would lose this destination. */
  connected: number;
}) {
  const router = useRouter();
  const { confirmProps, ask } = useConfirm();
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const path = `/api/v1/endpoints/${endpointId}`;

  async function patch(body: Record<string, unknown>) {
    await apiRequest(path, { method: 'PATCH', body: JSON.stringify(body) });
    startTransition(() => router.refresh());
  }

  return (
    <>
      {error ? <span className="text-xs text-destructive">{error}</span> : null}

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${name}`} />
          }
        >
          <Icon name="more" size={14} />
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={() => setRenaming(true)}>
            <Icon name="edit" size={13} />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              setError(null);
              patch({ enabled: !enabled }).catch((caught) => setError(messageFor(caught)));
            }}
          >
            <Icon name={enabled ? 'close' : 'verified'} size={13} />
            {enabled ? 'Turn off' : 'Turn on'}
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            variant="destructive"
            onClick={() =>
              ask({
                title: `Delete ${name}?`,
                description:
                  connected > 0
                    ? `${connected} ${connected === 1 ? 'address stops' : 'addresses stop'} delivering here, and its delivery history is removed. Mail is still kept in MailPiston. Turning it off instead is reversible.`
                    : 'Its settings and delivery history are removed. This cannot be undone.',
                confirmLabel: 'Delete endpoint',
                destructive: true,
                onConfirm: async () => {
                  await apiRequest(path, { method: 'DELETE' });
                  startTransition(() => router.refresh());
                },
              })
            }
          >
            <Icon name="delete" size={13} />
            Delete endpoint
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <RenameDialog
        open={renaming}
        onOpenChange={setRenaming}
        title="Rename endpoint"
        name={name}
        onRename={(next) => patch({ name: next })}
      />
      <ConfirmDialog {...confirmProps} />
    </>
  );
}
