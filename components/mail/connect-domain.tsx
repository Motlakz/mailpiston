'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Button } from '@/components/ui/button';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { apiRequest, messageFor } from '@/lib/api-client';

export function ConnectDomain({
  domainId,
  domainName,
  endpoints,
}: {
  domainId: string;
  domainName: string;
  endpoints: Array<{ id: string; name: string }>;
}) {
  const router = useRouter();
  const [endpointId, setEndpointId] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  async function connect() {
    setBusy(true);
    setNote(null);
    setError(null);

    try {
      const { connected } = await apiRequest<{ connected: number }>(
        `/api/v1/domains/${domainId}/endpoints`,
        { method: 'POST', body: JSON.stringify({ endpointId }) },
      );
      setNote(`${connected} connected.`);
      setEndpointId('');
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <SearchableSelect
        options={endpoints.map((endpoint) => ({
          value: endpoint.id,
          label: endpoint.name,
        }))}
        value={endpointId}
        onValueChange={(value) => {
          setNote(null);
          setEndpointId(value);
        }}
        label={`Destination for every ${domainName} address`}
        placeholder="Send all addresses to…"
        searchPlaceholder="Search endpoints…"
        className="min-w-48"
      />
      <Button size="sm" onClick={connect} disabled={busy || !endpointId}>
        {busy ? 'Connecting…' : 'Connect all'}
      </Button>
      <span role="status" className="text-xs text-muted-foreground empty:hidden">
        {note}
      </span>
      {error ? <p className="w-full text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
