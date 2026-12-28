'use client';

import { IntentLink as Link } from '@/components/layout/intent-link';

import { Icon } from '@/components/icon';
import { SenderActions } from '@/components/mail/sender-actions';
import { Checkbox } from '@/components/ui/checkbox';
import { StatusBadge } from '@/components/ui/status-badge';
import { formatDay, previewOf } from '@/lib/format';
import { useEmailOverlay, useIsSelected, useOptimisticStore } from '@/lib/optimistic-store';
import { autoBlockLabel, reasonsFor } from '@/lib/spam-reasons';
import type { EmailListItem } from '@/server/core/types';

const NO_STANDING = {
  standing: null,
  domain: null,
  canTrustDomain: false,
  canBlockDomain: false,
} as const;

export function ConversationRow({
  email,
  href,
  selected,
  view,
}: {
  email: EmailListItem;
  href: string;
  selected: boolean;
  /** The active filter, which decides whether a sender decision removes the row. */
  view: string;
}) {
  /**
   * The row's own in-flight state, layered over what the server rendered.
   *
   * A row that was just binned or reclassified is leaving this list, so it goes
   * immediately rather than sitting there looking untouched until the server
   * re-render lands. `gone` collapses it; `pending` dims what is still on its
   * way.
   */
  const overlay = useEmailOverlay(email.id);
  const checked = useIsSelected(email.id);
  const toggleSelected = useOptimisticStore((state) => state.toggleSelected);

  if (overlay?.gone) return null;

  const outbound = email.direction === 'outbound';
  const flagged = email.spamVerdict !== 'clean';
  const when = outbound
    ? (email.sentAt ?? email.createdAt)
    : (email.receivedAt ?? email.createdAt);

  const counterparty = (outbound ? email.to.join(', ') : email.from) || '—';
  const preview = previewOf(email.text);
  const reasons = flagged ? reasonsFor(email.spamSignals) : '';
  const autoBlockAt = email.autoBlockAt ? new Date(email.autoBlockAt) : null;

  return (
    <div
      className="conversation-row"
      data-selected={selected ? '' : undefined}
      data-pending={overlay?.pending ? '' : undefined}
      data-checked={checked ? '' : undefined}
    >
      <span className="conversation-row__pick">
        <Checkbox
          checked={checked}
          aria-label={`Select ${email.subject || 'message'}`}
          onCheckedChange={() => toggleSelected(email.id)}
          className="conversation-row__checkbox"
        />
        <span className="conversation-row__avatar" aria-hidden>
          {initialsOf(counterparty)}
        </span>
      </span>

      <Link
        href={href}
        // The list is pinned; jumping to the top on every selection undoes that.
        scroll={false}
        aria-current={selected ? 'true' : undefined}
        className="conversation-row__body"
      >
        <span className="conversation-row__top">
          <strong title={addressOf(counterparty)}>
            {outbound ? 'To ' : ''}
            {displayNameOf(counterparty)}
          </strong>
          <time
            dateTime={when.toISOString()}
            title={`${when.toISOString().replace('T', ' ').slice(0, 19)} UTC`}
          >
            {formatDay(when)}
          </time>
        </span>

        <span className="conversation-row__subject">
          {email.subject || <em>(no subject)</em>}
        </span>

        {preview ? (
          <span className="conversation-row__preview">{preview}</span>
        ) : null}

        <span className="conversation-row__meta">
          <span className="conversation-row__tag" data-direction={email.direction}>
            <Icon name={email.direction} size={10} />
            {outbound ? 'Outbound from ' : 'Inbound to '}
            {email.addressEmail ?? (outbound ? addressOf(email.from) : 'a deleted address')}
          </span>

          {flagged ? (
            <StatusBadge
              status={email.spamVerdict}
              label={email.spamVerdict === 'spam' ? 'Quarantined' : 'Suspicious'}
            />
          ) : null}

          {reasons ? <span className="conversation-row__reason">{reasons}</span> : null}

          {autoBlockAt && !email.deletedAt ? (
            <span
              className="conversation-row__countdown"
              title="Unless you trust this sender, their next message after this is refused."
            >
              {autoBlockLabel(autoBlockAt)}
            </span>
          ) : null}

          {outbound ? <StatusBadge status={email.status} /> : null}

          {email.attachmentCount > 0 ? (
            <span className="conversation-row__clip">
              <Icon name="attachment" size={11} />
              {email.attachmentCount}
            </span>
          ) : null}
        </span>
      </Link>

      {!outbound && !email.deletedAt ? (
        <span className="conversation-row__quick">
          <SenderActions
            emailId={email.id}
            flagged={flagged}
            sender={NO_STANDING}
            compact
            leavesView={{
              trust: view === 'review' || view === 'spam',
              block: view !== 'spam',
            }}
          />
        </span>
      ) : null}
    </div>
  );
}

function initialsOf(value: string): string {
  const local = value.split('<').pop()?.split('@')[0] ?? value;
  const words = local.split(/[\s._-]+/).filter(Boolean);

  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }

  return local.slice(0, 2).toUpperCase() || '?';
}

/** The display name where the header carries one, the address where it does not. */
function displayNameOf(value: string): string {
  const match = value.match(/^\s*"?([^"<]+?)"?\s*</);
  return match ? match[1].trim() : value;
}

/** The bare address, for the hover title — the display name is the forgeable half. */
function addressOf(value: string): string {
  const groups = [...value.matchAll(/<([^<>]+)>/g)];
  return groups.at(-1)?.[1] ?? value;
}
