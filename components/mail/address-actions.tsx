'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Icon } from '@/components/icon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { keepWithin } from '@/lib/select-value';
import { apiRequest, messageFor } from '@/lib/api-client';

const SUGGESTIONS = ['hello', 'support', 'no-reply', 'billing'];

export interface EndpointOption {
  id: string;
  name: string;
  type: 'webhook' | 'email' | 'email_group';
}

export function AddAddressForm({
  domains,
  endpoints,
  defaultDomainId,
}: {
  domains: Array<{ id: string; name: string }>;
  endpoints: EndpointOption[];
  /** The domain currently being viewed, when one is. */
  defaultDomainId?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [chosenDomain, setChosenDomain] = useState('');
  const [localPart, setLocalPart] = useState('');
  const [endpointIds, setEndpointIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, startTransition] = useTransition();

  if (domains.length === 0) return null;

  const domainId = keepWithin(chosenDomain || defaultDomainId || '', domains);
  const domainName = domains.find((domain) => domain.id === domainId)?.name;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);

    try {
      await apiRequest('/api/v1/addresses', {
        method: 'POST',
        body: JSON.stringify({ domainId, localPart, endpointIds }),
      });

      setLocalPart('');
      setEndpointIds([]);
      setOpen(false);
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Icon name="add" size={13} />
        New address
      </Button>

      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="New address"
        description="It can receive and send as soon as you create it."
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          <Field>
            <FieldLabel htmlFor="address-local-part">Address</FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                id="address-local-part"
                value={localPart}
                onChange={(event) => setLocalPart(event.target.value)}
                placeholder="support"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className="min-w-0 flex-1 font-mono"
              />
              <span className="text-sm text-muted-foreground">@</span>
              <SearchableSelect
                options={domains.map((domain) => ({
                  value: domain.id,
                  label: domain.name,
                }))}
                value={domainId}
                onValueChange={setChosenDomain}
                label="Domain"
                className="min-w-0 flex-1"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {SUGGESTIONS.map((suggestion) => (
                <Button
                  key={suggestion}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setLocalPart(suggestion)}
                >
                  {suggestion}
                </Button>
              ))}
            </div>
          </Field>

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-xs font-medium">
              When mail arrives, send it to
            </legend>
            {endpoints.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                You have no endpoints yet. Mail will wait in MailPiston until you
                add an app webhook or an inbox under Endpoints.
              </p>
            ) : (
              <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                {endpoints.map((endpoint) => (
                  <label
                    key={endpoint.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border px-3 py-2 text-xs hover:bg-muted/40"
                  >
                    <Checkbox
                      checked={endpointIds.includes(endpoint.id)}
                      onCheckedChange={(checked) =>
                        setEndpointIds((current) =>
                          checked === true
                            ? [...current, endpoint.id]
                            : current.filter((id) => id !== endpoint.id),
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {endpoint.name}
                    </span>
                    <span className="text-muted-foreground">
                      {endpoint.type === 'webhook' ? 'App webhook' : 'Inbox'}
                    </span>
                  </label>
                ))}
              </div>
            )}
            <FieldDescription>
              Every message is also kept in MailPiston. Choose none to read it
              only there.
            </FieldDescription>
          </fieldset>

          {error ? <p className="text-xs text-destructive">{error}</p> : null}

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !domainId}>
              {busy
                ? 'Creating…'
                : localPart && domainName && localPart.length < 20
                  ? `Create ${localPart.toLowerCase()}@${domainName}`
                  : 'Create address'}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
