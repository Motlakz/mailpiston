import 'server-only';

import { messageUrl } from '@/server/core/config';
import { randomToken, sha256Hex } from '@/server/core/crypto';
import { mapWithConcurrency } from '@/server/core/concurrency';
import { ConflictError, NotFoundError, RateLimitError } from '@/server/core/errors';
import { newId } from '@/server/core/ids';
import type {
  AddressWithDomain,
  Email,
  EndpointDelivery,
  MailEvent,
} from '@/server/core/types';
import type { LoadedAttachments } from '@/server/mail/attachments/attachment-store';
import type { EgressBudget } from '@/server/mail/emails/egress-budget';
import type { MailProvider } from '@/server/providers/types';
import { retryDelayMs } from '@/server/mail/webhooks/retry-schedule';
import type { RetryScheduler } from '@/server/mail/webhooks/retry-scheduler';
import type { AttemptResult } from '@/server/mail/webhooks/webhook-service';
import type {
  AddressRepository,
  DeliveryRepository,
  DomainRepository,
  EmailRepository,
  EndpointRepository,
  EventRepository,
  ReplyRelayRepository,
} from '@/server/repositories/types';

import { resolveMailboxes, type ForwardTarget } from './resolve-mailboxes';

/**
 * Personal-inbox forwarding (plan §19).
 *
 * The operator should not have to live in the dashboard, so a verified personal
 * mailbox can be the human interface while MailPiston stays the only public
 * mail identity. Three rules make that safe, and all three are easy to get
 * wrong:
 *
 * **A constructed notification, never a redirect.** Re-sending the customer's
 * raw MIME to a personal address would carry their `Message-ID`, `Received`
 * chain, and authentication results into a mailbox that has nothing to do with
 * the managed domain — and a reply to it would go straight from the operator's
 * personal address to the customer. We build a fresh message instead.
 *
 * **The `Reply-To` is an opaque relay address**, so the reply comes back
 * through MailPiston and leaves as the managed address. Only the hash of the
 * token is stored: the relay address is public the moment it is delivered, and
 * a leaked table must not hand anyone a usable one.
 *
 * **A forwarding failure never fails ingress.** The message is already durable
 * by the time this runs, so an unreachable mailbox is ours to retry, not the
 * provider's.
 *
 * **Every copy is a delivery row**, claimed and retried on the same schedule as
 * a webhook. Without one, a provider timeout or a crash between capture and
 * send lost the personal copy for good, and nothing said so.
 *
 * Delivery is therefore at least once. A crash after the provider accepted the
 * copy but before we recorded it sends a second one, which is the right way
 * round: this goes to the operator's own inbox, where a repeat is a nuisance
 * and a gap is a customer nobody answered.
 *
 * Notifications are internal deliveries, not customer-facing mail: they get
 * their own `personal_forward.*` events and are deliberately not persisted as
 * outbound messages in the thread. They do still cost a provider send, which is
 * why they are counted separately rather than not at all.
 */
export interface ForwardingDependencies {
  /** Travels with a scheduled retry, which runs with no request behind it. */
  tenantId: string;
  endpoints: EndpointRepository;
  relays: ReplyRelayRepository;
  events: EventRepository;
  provider: MailProvider;
  ttlDays: number;
  domains: DomainRepository;
  addresses: AddressRepository;
  emails: Pick<EmailRepository, 'findById'>;
  deliveries: DeliveryRepository;
  scheduler: RetryScheduler;
  egressBudget?: EgressBudget;
  /** The message's stored files, so a forward carries what the original did. */
  files?: { loadForSending(email: Email): Promise<LoadedAttachments> };
}

/** Longer than a provider call with 18 MB of files; shorter than a retry gap. */
const LEASE_MS = 2 * 60 * 1000;

interface ForwardContext {
  email: Email;
  address: AddressWithDomain;
  target: ForwardTarget;
  files: () => Promise<LoadedAttachments>;
}

export class ForwardingService {
  constructor(private readonly deps: ForwardingDependencies) {}

  async forward(input: {
    email: Email;
    address: AddressWithDomain;
    /** The `email.received` event. One delivery per inbox hangs off it. */
    event: MailEvent;
    /** Finishing an earlier run, so findings it already recorded are not news. */
    resumed?: boolean;
  }): Promise<{ delivered: number; failed: number; skipped: number }> {
    const { targets, deadEnds } = await resolveMailboxes(
      this.deps,
      input.address.id,
    );

    for (const deadEnd of input.resumed ? [] : deadEnds) {
      await this.deps.events.create({
        emailId: input.email.id,
        type: 'personal_forward.failed',
        metadata: {
          endpointId: deadEnd.endpointId,
          recipientId: deadEnd.recipientId,
          error: `${deadEnd.email} is a MailPiston address with no real inbox connected, so there was nowhere to deliver.`,
          final: true,
        },
      });
    }

    // Read once, and only if somebody is actually owed a copy.
    let loading: Promise<LoadedAttachments> | undefined;
    const files = () => (loading ??= this.loadFiles(input.email));

    const outcomes = await mapWithConcurrency(targets, 5, async (target) => {
      const { delivery, created } = await this.deps.deliveries.enqueue({
        endpointId: target.endpointId,
        eventId: input.event.id,
        recipientId: target.recipientId,
      });

      if (!created) return 'skipped' as const;

      const result = await this.attemptDelivery(delivery.id, {
        email: input.email,
        address: input.address,
        target,
        files,
      });

      if (result.skipped) return 'skipped' as const;
      return result.ok ? ('delivered' as const) : ('failed' as const);
    });

    const count = (kind: (typeof outcomes)[number]) =>
      outcomes.filter((outcome) => outcome === kind).length;

    return {
      delivered: count('delivered'),
      failed: count('failed') + deadEnds.length,
      skipped: count('skipped'),
    };
  }

  /** A scheduled, recovered, or manual attempt. Claims before doing anything. */
  attempt(deliveryId: string): Promise<AttemptResult> {
    return this.attemptDelivery(deliveryId);
  }

  private async attemptDelivery(
    deliveryId: string,
    preloaded?: ForwardContext,
  ): Promise<AttemptResult> {
    const claimed = await this.deps.deliveries.claim(
      deliveryId,
      newId('run'),
      LEASE_MS,
    );

    if (!claimed) return { skipped: true, reason: 'already-claimed-or-complete' };

    let context = preloaded;

    try {
      context ??= await this.loadContext(claimed);
      await this.notify(context);
    } catch (error) {
      return this.recordFailure(claimed, context?.email.id ?? null, error as Error);
    }

    await this.deps.deliveries.markDelivered(claimed.id, null);
    await this.deps.events.create({
      emailId: context.email.id,
      type: 'personal_forward.delivered',
      metadata: {
        endpointId: context.target.endpointId,
        recipientId: context.target.recipientId,
        deliveryId: claimed.id,
        attempt: claimed.attempt + 1,
        hasRelay: true,
      },
    });

    return {
      skipped: false,
      deliveryId: claimed.id,
      ok: true,
      responseCode: null,
      error: null,
    };
  }

  /**
   * Everything a retry needs, read fresh.
   *
   * The recipient is re-checked rather than trusted from the first attempt: an
   * inbox disconnected an hour ago must not receive mail because a retry was
   * already on its way.
   */
  private async loadContext(delivery: EndpointDelivery): Promise<ForwardContext> {
    const event = await this.deps.events.findById(delivery.eventId);
    const email = event?.emailId
      ? await this.deps.emails.findById(event.emailId)
      : null;
    const address = email?.addressId
      ? await this.deps.addresses.findByIdWithDomain(email.addressId)
      : null;

    if (!email || email.deletedAt || !address) {
      throw new NotFoundError('The message this copy was for no longer exists');
    }

    const [endpoint, recipient] = await Promise.all([
      this.deps.endpoints.findById(delivery.endpointId),
      delivery.recipientId
        ? this.deps.endpoints.findRecipient(delivery.recipientId)
        : null,
    ]);

    if (!endpoint?.enabled || !recipient?.verifiedAt || !recipient.enabled) {
      throw new NotFoundError('That inbox is no longer connected');
    }

    return {
      email,
      address,
      target: {
        endpointId: endpoint.id,
        recipientId: recipient.id,
        email: recipient.email,
      },
      files: () => this.loadFiles(email),
    };
  }

  private async recordFailure(
    delivery: EndpointDelivery,
    emailId: string | null,
    error: Error,
  ): Promise<AttemptResult> {
    const nextAttempt = delivery.attempt + 2;
    const delayMs = retryDelay(error, nextAttempt);

    // State first, schedule second, as for webhooks: a lost schedule leaves a
    // due row that the recovery sweep finds.
    await this.deps.deliveries.markFailed(
      delivery.id,
      null,
      error.message,
      delayMs === null ? null : new Date(Date.now() + delayMs),
    );

    await this.deps.events.create({
      emailId,
      type: 'personal_forward.failed',
      metadata: {
        endpointId: delivery.endpointId,
        recipientId: delivery.recipientId,
        deliveryId: delivery.id,
        error: error.message,
        attempt: delivery.attempt + 1,
        final: delayMs === null,
      },
    });

    if (delayMs !== null) {
      try {
        await this.deps.scheduler.scheduleRetry({
          tenantId: this.deps.tenantId,
          deliveryId: delivery.id,
          attempt: nextAttempt,
          delayMs,
        });
      } catch (scheduleError) {
        console.error('Could not schedule a forward retry', delivery.id, scheduleError);
      }
    }

    return {
      skipped: false,
      deliveryId: delivery.id,
      ok: false,
      responseCode: null,
      error: error.message,
    };
  }

  /** A copy without its files still beats no copy, so this never throws. */
  private async loadFiles(email: Email): Promise<LoadedAttachments> {
    try {
      return (
        (await this.deps.files?.loadForSending(email)) ?? {
          attachments: [],
          omitted: [],
        }
      );
    } catch (error) {
      console.error('Could not load attachments to forward', email.id, error);
      return { attachments: [], omitted: ['Attachments'] };
    }
  }

  private async notify({
    email,
    address,
    target,
    files: loadFiles,
  }: ForwardContext): Promise<void> {
    // The reply address must stay on the same domain as the managed address.
    // A workspace-wide relay made support@one.example appear to reply through
    // reply+token@another.example when both domains belonged to one operator.
    const domain = await this.deps.domains.findByName(address.domainName);
    const relayDomain =
      domain?.relayEnabled && domain.status === 'verified' ? domain.name : null;

    if (!relayDomain) {
      throw new ConflictError(
        `Personal forwarding for ${address.email} is disabled until ${address.domainName} is verified and enabled for replies on the Domains page.`,
      );
    }
    if (!email.threadId) {
      throw new ConflictError('Personal forwarding needs a thread for safe reply routing');
    }

    await this.deps.egressBudget?.reserve({
      kind: 'personal_forward',
      recipient: target.email,
    });

    await this.deps.events.create({
      emailId: email.id,
      type: 'personal_forward.queued',
      metadata: { endpointId: target.endpointId, recipientId: target.recipientId },
    });

    const files = await loadFiles();
    const replyTo = await this.mintRelayAddress({
      addressId: address.id,
      threadId: email.threadId,
      recipientId: target.recipientId,
      relayDomain,
    });

    await this.deps.provider.send({
      // The managed address does the sending; the customer's name survives as
      // a display name so the notification reads like the original.
      from: `${quoteDisplayName(`${displayNameOf(email.from)} via ${address.email}`)} <${address.email}>`,
      to: [target.email],
      replyTo,
      subject: email.subject ?? '(no subject)',
      text: notificationBody(email, address.email, files.omitted),
      ...(email.html
        ? { html: notificationHtml(email, address.email, files.omitted) }
        : {}),
      ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
      headers: {
        // Loop prevention: our own ingress drops anything wearing these, and
        // well-behaved autoresponders stay quiet for `auto-generated`.
        'Auto-Submitted': 'auto-generated',
        'X-Mailpiston-Forward': email.id,
      },
    });

  }

  private async mintRelayAddress(input: {
    addressId: string;
    threadId: string;
    recipientId: string;
    relayDomain: string;
  }): Promise<string> {
    const token = randomToken(24);
    const relayAddress = `reply+${token}@${input.relayDomain}`;

    await this.deps.relays.create({
      tokenHash: sha256Hex(token),
      relayDomain: input.relayDomain,
      addressId: input.addressId,
      threadId: input.threadId,
      endpointEmailRecipientId: input.recipientId,
      expiresAt: new Date(Date.now() + this.deps.ttlDays * 24 * 60 * 60 * 1000),
    });

    return relayAddress;
  }
}

/**
 * When to try again, or null for never.
 *
 * A missing inbox or a domain not set up for replies will not fix itself, so
 * those stop at once and wait for the operator's Retry. Running into our own
 * sending limit will, but not before the window rolls over; retrying sooner
 * would only use up the schedule.
 */
function retryDelay(error: Error, nextAttempt: number): number | null {
  if (error instanceof ConflictError || error instanceof NotFoundError) return null;

  const delayMs = retryDelayMs(nextAttempt);
  if (delayMs === null || !(error instanceof RateLimitError)) return delayMs;

  return Math.max(delayMs, error.resetAt - Date.now() + 1_000);
}

function notificationBody(
  email: Email,
  managedAddress: string,
  omitted: string[],
): string {
  const header = [
    'MailPiston delivery',
    `Original sender: ${email.from}`,
    `Received by MailPiston at: ${managedAddress}`,
    `Reply to this message and MailPiston sends it to ${email.from} as ${managedAddress}.`,
    ...(omitted.length > 0
      ? [`Not included here: ${omitted.join(', ')}. Open it at ${messageUrl(email.id)}`]
      : []),
  ]
    .join('\n');

  return `${header}\n\n---\n\n${email.text ?? '(no plain-text body)'}`;
}

/**
 * HTML messages previously hid the explanatory text-part entirely in most mail
 * clients, making the managed address in `From` and the relay-domain
 * `Reply-To` look like an accidental loop. Keep the original HTML intact, but
 * put an escaped routing explanation in the visible HTML alternative too.
 */
function notificationHtml(
  email: Email,
  managedAddress: string,
  omitted: string[],
): string {
  const sender = escapeHtml(email.from);
  const receivedAt = escapeHtml(managedAddress);

  const banner = [
    '<div style="border:1px solid #d4d4d4;padding:12px;margin:0 0 16px;font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">',
    '<strong>MailPiston delivery</strong><br>',
    `Original sender: ${sender}<br>`,
    `Received by MailPiston at: ${receivedAt}<br>`,
    `Reply to this message and MailPiston will send your response to ${sender} as ${receivedAt}.`,
    ...(omitted.length > 0
      ? [
          `<br>Not included here: ${escapeHtml(omitted.join(', '))}. <a href="${escapeHtml(messageUrl(email.id))}">Open it in MailPiston</a>.`,
        ]
      : []),
    '</div>',
  ].join('');

  // Inside the original's own <body>. In front of it, the document's <head>
  // lands mid-page, and clients then drop its styles.
  const html = email.html ?? '';
  const open = html.match(/<body\b[^>]*>/i);
  if (open?.index === undefined) return banner + html;

  const at = open.index + open[0].length;
  return html.slice(0, at) + banner + html.slice(at);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!);
}

/** `"Ada Lovelace" <ada@example.com>` → `Ada Lovelace`; a bare address → itself. */
function displayNameOf(from: string): string {
  const match = from.match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/);
  const name = match?.[1]?.trim();
  return name || from.replace(/[<>]/g, '').trim();
}

/** Quotes a display name so a comma or quote in a customer's name cannot restructure the header. */
function quoteDisplayName(name: string): string {
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
