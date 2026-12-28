'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Icon } from '@/components/icon';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog, useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { RenameDialog } from '@/components/ui/rename-dialog';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { StatusBadge } from '@/components/ui/status-badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiRequest, messageFor } from '@/lib/api-client';

export interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  state: 'active' | 'expired' | 'revoked';
}

const EXPIRY_OPTIONS = [
  { value: 'never', label: 'Never expires' },
  { value: '30', label: 'Expires in 30 days' },
  { value: '90', label: 'Expires in 90 days' },
  { value: '365', label: 'Expires in 1 year' },
];

/**
 * Keys for the public `/v1` API.
 *
 * The plaintext appears in the create response and nowhere else. Unlike an
 * endpoint signing secret, nothing on the server ever needs it again —
 * authentication is a lookup by SHA-256 — so it is hashed rather than
 * encrypted, and a stolen database yields nothing usable.
 */
export function ApiKeyManager({ keys }: { keys: ApiKeyRow[] }) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('never');
  const [renaming, setRenaming] = useState<ApiKeyRow | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const { confirmProps, ask } = useConfirm();

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    try {
      const key = await apiRequest<{ key: string }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name,
          expiresAt:
            expiry === 'never'
              ? null
              : new Date(Date.now() + Number(expiry) * 86_400_000).toISOString(),
        }),
      });

      setName('');
      setCreated(key.key);
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    }
  }

  async function rename(id: string, next: string) {
    await apiRequest(`/api/v1/api-keys/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: next }),
    });
    startTransition(() => router.refresh());
  }

  async function revoke(id: string) {
    setError(null);

    try {
      await apiRequest(`/api/v1/api-keys/${id}`, { method: 'DELETE' });
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await apiRequest(`/api/v1/api-keys/${id}?remove=true`, { method: 'DELETE' });
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <form onSubmit={create} className="dashboard-inline-form flex flex-wrap items-center gap-2">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Deploy script"
          aria-label="Key name"
          required
          className="w-56"
        />
        <SearchableSelect
          label="Expiry"
          options={EXPIRY_OPTIONS}
          value={expiry}
          onValueChange={setExpiry}
          className="min-w-44"
        />
        <Button type="submit" disabled={pending}>
          <Icon name="add" size={13} />
          Create key
        </Button>
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </form>

      {created ? (
        <div className="flex max-w-xl flex-col gap-1.5 rounded-lg border border-warning/40 bg-card px-4 py-3">
          <p className="text-xs text-warning">
            Copy this key now — it is not shown again, and it cannot be
            recovered.
          </p>
          <code className="rounded bg-muted px-2 py-1 font-mono text-[11px] break-all">
            {created}
          </code>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => navigator.clipboard.writeText(created)}
            >
              Copy
            </Button>
            <button
              type="button"
              onClick={() => setCreated(null)}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}

      {keys.length === 0 ? null : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-10 px-4">Name</TableHead>
                <TableHead className="h-10 px-4">Key</TableHead>
                <TableHead className="h-10 px-4">Created</TableHead>
                <TableHead className="h-10 px-4">Last used</TableHead>
                <TableHead className="h-10 px-4">Expires</TableHead>
                <TableHead className="h-10 px-4 text-right">State</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((key) => (
                <TableRow key={key.id}>
                  <TableCell className="px-4 py-3.5 text-sm font-medium">
                    {key.name}
                  </TableCell>
                  <TableCell className="px-4 py-3.5 font-mono text-muted-foreground">
                    {key.keyPrefix}…
                  </TableCell>
                  <TableCell className="px-4 py-3.5 text-muted-foreground tabular-nums">
                    {new Date(key.createdAt).toLocaleDateString()}
                  </TableCell>
                  <TableCell className="px-4 py-3.5 text-muted-foreground tabular-nums">
                    {key.lastUsedAt
                      ? new Date(key.lastUsedAt).toLocaleString()
                      : 'never'}
                  </TableCell>
                  <TableCell className="px-4 py-3.5 text-muted-foreground tabular-nums">
                    {key.state === 'expired' ? (
                      <StatusBadge status="disabled" label="expired" />
                    ) : key.expiresAt ? (
                      new Date(key.expiresAt).toLocaleDateString()
                    ) : (
                      'never'
                    )}
                  </TableCell>
                  <TableCell className="px-4 py-3.5 text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRenaming(key)}
                    >
                      Rename
                    </Button>
                    {key.revokedAt ? (
                      <span className="inline-flex items-center gap-2">
                        <StatusBadge status="disabled" label="revoked" />
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={pending}
                          onClick={() =>
                            ask({
                              title: `Remove "${key.name}"?`,
                              description:
                                'This removes the revoked credential row. Existing audit entries keep the key id, but the name and prefix disappear.',
                              confirmLabel: 'Remove key',
                              destructive: true,
                              onConfirm: () => remove(key.id),
                            })
                          }
                        >
                          Remove
                        </Button>
                      </span>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          ask({
                            title: `Revoke "${key.name}"?`,
                            description:
                              'Anything still using this key stops working immediately. Revoking cannot be undone — issue a new key instead.',
                            confirmLabel: 'Revoke key',
                            destructive: true,
                            onConfirm: () => revoke(key.id),
                          })
                        }
                        disabled={pending}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <ConfirmDialog {...confirmProps} />
      {renaming ? (
        <RenameDialog
          open
          onOpenChange={(open) => (open ? null : setRenaming(null))}
          title="Rename key"
          name={renaming.name}
          onRename={(next) => rename(renaming.id, next)}
        />
      ) : null}
    </div>
  );
}
