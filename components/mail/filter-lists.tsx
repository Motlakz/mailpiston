'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Icon } from '@/components/icon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { apiRequest, messageFor } from '@/lib/api-client';
import { matchesQuery } from '@/lib/list-params';

const PAGE_SIZE = 10;
import type { MailFilterEntry } from '@/server/core/types';

/**
 * The operator's standing decisions about senders (roadmap Phase 12).
 *
 * These are the escape hatch that makes an opinionated filter safe to ship. The
 * rule engine is deterministic and will be wrong about somebody eventually, and
 * when it is, the fix should be one line typed here rather than a code change.
 *
 * Both lists are global rather than per domain, because the person running
 * three apps has one opinion about an agency, not three.
 *
 * Automatic blocks are listed with everything else, badged, rather than in a
 * separate place: the operator should be able to see in one list everything
 * that is refused, whoever decided it.
 */
export function FilterLists({ entries }: { entries: MailFilterEntry[] }) {
  const [query, setQuery] = useState('');
  const matching = entries.filter((entry) =>
    matchesQuery(query.trim(), entry.pattern, entry.note),
  );
  const allow = matching.filter((entry) => entry.kind === 'allow');
  const deny = matching.filter((entry) => entry.kind === 'deny');

  return (
    <div className="grid gap-4 md:grid-cols-2">
      {entries.length > 0 ? (
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search trusted and blocked senders"
          aria-label="Search trusted and blocked senders"
          className="md:col-span-2"
        />
      ) : null}
      <FilterList
        kind="allow"
        title="Trusted senders"
        caption="Always reach your inbox, whatever the rules say, and are never blocked automatically. A trusted address gets through even if its domain is blocked."
        entries={allow}
        searching={query.trim() !== ''}
      />
      <FilterList
        kind="deny"
        title="Blocked senders"
        caption="Refused on arrival: nothing is stored or delivered, and the attempt is logged as rejected. Remove an entry to let them back in."
        entries={deny}
        searching={query.trim() !== ''}
      />
    </div>
  );
}

function FilterList({
  kind,
  title,
  caption,
  entries,
  searching,
}: {
  kind: MailFilterEntry['kind'];
  title: string;
  caption: string;
  entries: MailFilterEntry[];
  searching: boolean;
}) {
  const router = useRouter();
  const [pattern, setPattern] = useState('');
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState<MailFilterEntry | null>(null);
  const [requestedPage, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
  // Clamped rather than reset: a search or a removal can shorten the list
  // underneath the page being looked at.
  const page = Math.min(requestedPage, totalPages);
  const visible = entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function add(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    try {
      await apiRequest('/api/v1/mail-filters', {
        method: 'POST',
        body: JSON.stringify({
          kind,
          pattern,
          note: note.trim() || null,
        }),
      });

      setPattern('');
      setNote('');
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    }
  }

  async function remove(id: string) {
    setError(null);

    try {
      await apiRequest(`/api/v1/mail-filters/${id}`, { method: 'DELETE' });
      startTransition(() => router.refresh());
    } catch (caught) {
      setError(messageFor(caught));
    }
  }

  return (
    <Card className="gap-0 py-0">
      <CardHeader className="border-b px-5 py-3.5">
        <h3 className="text-sm font-medium">
          {title}{' '}
          <span className="font-normal text-muted-foreground tabular-nums">
            {entries.length}
          </span>
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{caption}</p>
      </CardHeader>

      <form onSubmit={add} className="flex flex-wrap gap-2 border-b border-border px-5 py-3.5">
        <Input
          value={pattern}
          onChange={(event) => setPattern(event.target.value)}
          placeholder="name@example.com or example.com"
          aria-label="Address or domain"
          required
          className="min-w-0 flex-1 font-mono"
        />
        <Input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="why (optional)"
          aria-label="Note"
          className="w-32"
        />
        <Button type="submit" disabled={pending}>
          <Icon name="add" size={13} />
          Add
        </Button>
      </form>

      {error ? (
        <p className="px-5 pt-2 text-xs text-destructive">{error}</p>
      ) : null}

      {entries.length === 0 ? (
        <p className="px-5 py-4 text-xs text-muted-foreground">
          {searching
            ? 'Nothing matches.'
            : 'Nothing here yet. Add one here, or use Trust and Block on any message. A bare domain covers its subdomains.'}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {visible.map((entry) => (
            <li
              key={entry.id}
              className="flex items-center gap-3 px-5 py-2"
            >
              <code className="min-w-0 flex-1 truncate font-mono text-xs">
                {entry.pattern}
              </code>
              {entry.source === 'auto' ? (
                <Badge variant="muted" className="shrink-0">Auto</Badge>
              ) : null}
              {entry.note ? (
                <span
                  className="max-w-[45%] shrink truncate text-xs text-muted-foreground"
                  title={entry.note}
                >
                  {entry.note.replace(/^Auto: /, '')}
                </span>
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Edit ${entry.pattern}`}
                onClick={() => setEditing(entry)}
              >
                <Icon name="edit" size={12} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${entry.pattern}`}
                disabled={pending}
                onClick={() => remove(entry.id)}
              >
                <Icon name="delete" size={12} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {totalPages > 1 ? (
        <nav
          aria-label={`${title} pages`}
          className="flex items-center justify-between gap-3 border-t border-border px-5 py-2.5"
        >
          <span className="text-xs text-muted-foreground tabular-nums">
            {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, entries.length)} of {entries.length}
          </span>
          <span className="flex gap-1.5">
            <Button variant="outline" size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <Button variant="outline" size="sm" disabled={page === totalPages} onClick={() => setPage(page + 1)}>
              Next
            </Button>
          </span>
        </nav>
      ) : null}

      {editing ? (
        <EditEntry entry={editing} onClose={() => setEditing(null)} />
      ) : null}
    </Card>
  );
}

function EditEntry({
  entry,
  onClose,
}: {
  entry: MailFilterEntry;
  onClose: () => void;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);

    try {
      await apiRequest(`/api/v1/mail-filters/${entry.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          pattern: String(form.get('pattern')),
          note: String(form.get('note')).trim() || null,
        }),
      });
      onClose();
      router.refresh();
    } catch (caught) {
      setError(messageFor(caught));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? null : onClose())}
      title={entry.kind === 'allow' ? 'Edit trusted sender' : 'Edit blocked sender'}
    >
      <form onSubmit={save} className="flex flex-col gap-3.5">
        <Field>
          <FieldLabel htmlFor="filter-pattern">Address or domain</FieldLabel>
          <Input
            id="filter-pattern"
            name="pattern"
            defaultValue={entry.pattern}
            required
            className="font-mono"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="filter-note">Note (optional)</FieldLabel>
          <Input id="filter-note" name="note" defaultValue={entry.note ?? ''} maxLength={200} />
        </Field>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

