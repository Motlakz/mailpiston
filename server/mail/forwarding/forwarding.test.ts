import { beforeEach, describe, expect, it } from 'vitest';

import { sha256Hex } from '@/server/core/crypto';
import { RateLimitError } from '@/server/core/errors';
import { OutboundService } from '@/server/mail/emails/outbound-service';
import { InboundService } from '@/server/mail/inbound/inbound-service';
import { DefaultThreadResolver } from '@/server/mail/threads/thread-resolver';
import { MockMailProvider } from '@/server/providers/mock/provider';
import type { NormalizedInboundEmail } from '@/server/providers/types';
import {
  InMemoryAddressRepository,
  InMemoryDeliveryRepository,
  InMemoryDomainRepository,
  InMemoryEmailRepository,
  InMemoryEndpointRepository,
  InMemoryEventRepository,
  InMemoryReplyRelayRepository,
  InMemoryStorage,
  InMemoryThreadRepository,
} from '@/server/test/in-memory-repositories';

import { ForwardingService } from './forwarding-service';
import { RelayService, stripQuotedReply } from './relay-service';

const DOMAIN = 'fixture-domain.test';
const RELAY_DOMAIN = DOMAIN;
const PERSONAL = 'operator@personal.example';
const CUSTOMER = 'customer@example.com';

let domains: InMemoryDomainRepository;
let addresses: InMemoryAddressRepository;
let emails: InMemoryEmailRepository;
let events: InMemoryEventRepository;
let threads: InMemoryThreadRepository;
let endpoints: InMemoryEndpointRepository;
let relays: InMemoryReplyRelayRepository;
let provider: MockMailProvider;
let inbound: InboundService;
let outbound: OutboundService;
let recipientId: string;
let relayAttempts: number;
let deliveries: InMemoryDeliveryRepository;
let scheduled: Array<{ deliveryId: string; attempt: number; delayMs: number }>;

function forwardingWith(sender: MockMailProvider): ForwardingService {
  return new ForwardingService({
    tenantId: 'ten_test',
    endpoints,
    relays,
    events,
    provider: sender,
    ttlDays: 30,
    domains,
    addresses,
    emails,
    deliveries,
    scheduler: {
      async scheduleRetry(input) {
        scheduled.push(input);
      },
    },
  });
}

function refusing(error: Error): MockMailProvider {
  return {
    send: async () => {
      throw error;
    },
  } as unknown as MockMailProvider;
}

beforeEach(async () => {
  domains = new InMemoryDomainRepository();
  addresses = new InMemoryAddressRepository(domains);
  threads = new InMemoryThreadRepository();
  emails = new InMemoryEmailRepository(threads);
  events = new InMemoryEventRepository();
  endpoints = new InMemoryEndpointRepository();
  relays = new InMemoryReplyRelayRepository();
  provider = new MockMailProvider();
  relayAttempts = 0;

  outbound = new OutboundService(emails, addresses, events, threads, provider);

  deliveries = new InMemoryDeliveryRepository();
  scheduled = [];
  const forwarding = forwardingWith(provider);

  const claimedRelayReplies = new Set<string>();
  const relay = new RelayService(
    relays,
    endpoints,
    emails,
    events,
    outbound,
    {
      async claim(key) {
        if (claimedRelayReplies.has(key)) return false;
        claimedRelayReplies.add(key);
        return true;
      },
    },
    {
      async assert() {
        relayAttempts += 1;
        if (relayAttempts > 1) throw new Error('relay reply limit reached');
      },
    },
  );

  inbound = new InboundService(
    emails,
    addresses,
    events,
    new DefaultThreadResolver(threads),
    new InMemoryStorage(),
    { storeRawMime: false },
    { relay, forwarding },
  );

  const domain = await domains.create({
    name: DOMAIN,
    providerDomainId: DOMAIN,
    status: 'verified',
    dnsRecords: [],
  });

  await domains.setRelayDomain(domain.id, true);

  const address = await addresses.create({
    domainId: domain.id,
    localPart: 'support',
    providerAliasId: 'alias_1',
    canSend: true,
    enabled: true,
  });

  const endpoint = await endpoints.create({
    name: 'My inbox',
    type: 'email',
    enabled: true,
  });

  const recipient = await endpoints.addRecipient(endpoint.id, PERSONAL);
  await endpoints.markRecipientVerified(recipient.id);
  recipientId = recipient.id;

  await endpoints.bindToAddress(address.id, endpoint.id);
});

function delivery(
  overrides: Partial<NormalizedInboundEmail> = {},
): NormalizedInboundEmail {
  return {
    provider: 'mock',
    providerMessageId: 'fe_1',
    messageId: '<customer-1@example.com>',
    recipient: `support@${DOMAIN}`,
    envelopeRecipients: [`support@${DOMAIN}`],
    envelopeSender: CUSTOMER,
    from: `"Ada Lovelace" <${CUSTOMER}>`,
    to: [`support@${DOMAIN}`],
    cc: [],
    subject: 'Help please',
    text: 'It broke.',
    html: null,
    inReplyTo: null,
    references: [],
    receivedAt: new Date('2026-09-06T10:00:00Z'),
    attachments: [],
    raw: null,
    headers: {},
    ...overrides,
  };
}

/** The relay address minted for the notification the operator just received. */
function relayAddressFromNotification(): string {
  const notification = provider.sentMessages.at(-1)!;
  return notification.replyTo!;
}

function relayReply(
  overrides: Partial<NormalizedInboundEmail> = {},
  relayAddress = relayAddressFromNotification(),
): NormalizedInboundEmail {
  return delivery({
    recipient: relayAddress,
    envelopeRecipients: [relayAddress],
    envelopeSender: PERSONAL,
    from: `"Operator" <${PERSONAL}>`,
    to: [relayAddress],
    messageId: '<personal-1@personal.example>',
    providerMessageId: 'fe_personal_1',
    subject: 'Re: Help please',
    text: 'Turning it off and on again.',
    ...overrides,
  });
}

describe('personal forwarding', () => {
  it('delivers a notification to the verified inbox without exposing the customer chain', async () => {
    await inbound.capture(delivery());

    expect(provider.sentMessages).toHaveLength(1);
    const notification = provider.sentMessages[0];

    expect(notification.to).toEqual([PERSONAL]);
    // From is the managed address; the customer's name survives as a label.
    expect(notification.from).toContain(`<support@${DOMAIN}>`);
    expect(notification.from).toContain('Ada Lovelace via');
    expect(notification.replyTo).toMatch(
      new RegExp(`^reply\\+.+@${RELAY_DOMAIN}$`),
    );
    expect(notification.replyTo).not.toBe(notification.to[0]);
    expect(notification.text).toContain(`Received by MailPiston at: support@${DOMAIN}`);
    expect(notification.text).toContain(`sends it to "Ada Lovelace" <${CUSTOMER}> as support@${DOMAIN}`);
    expect(notification.text).not.toContain(`\nTo: support@${DOMAIN}`);
    // Loop prevention, so an autoresponder does not answer this forever.
    expect(notification.headers?.['Auto-Submitted']).toBe('auto-generated');

    expect(events.rows.map((row) => row.type)).toContain(
      'personal_forward.delivered',
    );
  });

  it('explains relay routing in the visible HTML alternative without injecting header markup', async () => {
    await inbound.capture(delivery({
      from: 'Customer <customer@example.com><script>alert(1)</script>',
      html: '<p>It broke.</p>',
    }));

    const notification = provider.sentMessages[0];
    expect(notification.to).toEqual([PERSONAL]);
    expect(notification.html).toContain('Received by MailPiston at:');
    expect(notification.html).toContain('send your response to Customer &lt;customer@example.com&gt;');
    expect(notification.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(notification.html).toContain('<p>It broke.</p>');
  });

  it('stores only the hash of the relay token', async () => {
    await inbound.capture(delivery());

    const token = relayAddressFromNotification().split('+')[1].split('@')[0];
    const [relay] = [...relays.rows.values()];

    expect(relay.tokenHash).toBe(sha256Hex(token));
    expect(relay.tokenHash).not.toContain(token);
    expect(relay.relayDomain).toBe(RELAY_DOMAIN);
  });

  it('fails closed when the source domain has not enabled replies', async () => {
    const relayDomain = await domains.findByName(DOMAIN);
    await domains.setRelayDomain(relayDomain!.id, false);

    const result = await inbound.capture(delivery());

    expect(result.status).toBe('captured');
    expect(provider.sentMessages).toHaveLength(0);
    expect(events.rows.some((event) =>
      event.type === 'personal_forward.failed' &&
      String(event.metadata.error).includes('Domains page'),
    )).toBe(true);
  });

  it('uses each source domain for its own reply tokens', async () => {
    const otherDomain = await domains.create({
      name: 'other-domain.test',
      providerDomainId: 'other-domain.test',
      status: 'verified',
      dnsRecords: [],
    });
    await domains.setRelayDomain(otherDomain.id, true);
    const otherAddress = await addresses.create({
      domainId: otherDomain.id,
      localPart: 'admin',
      providerAliasId: 'alias_2',
      canSend: true,
      enabled: true,
    });
    const [endpoint] = await endpoints.list();
    await endpoints.bindToAddress(otherAddress.id, endpoint.id);

    await inbound.capture(delivery());
    await inbound.capture(delivery({
      providerMessageId: 'fe_2',
      messageId: '<customer-2@example.com>',
      recipient: 'admin@other-domain.test',
      envelopeRecipients: ['admin@other-domain.test'],
      to: ['admin@other-domain.test'],
    }));

    expect(provider.sentMessages).toHaveLength(2);
    expect(provider.sentMessages[0].replyTo).toMatch(/@fixture-domain\.test$/);
    expect(provider.sentMessages[1].replyTo).toMatch(/@other-domain\.test$/);
    expect(provider.sentMessages[1].from).toContain('<admin@other-domain.test>');
  });

  it('never forwards to an unverified recipient', async () => {
    const endpoint = await endpoints.create({
      name: 'Unproven',
      type: 'email',
      enabled: true,
    });
    await endpoints.addRecipient(endpoint.id, 'stranger@example.net');

    const [address] = await addresses.list();
    await endpoints.bindToAddress(address.id, endpoint.id);

    await inbound.capture(delivery());

    const notified = provider.sentMessages.flatMap((message) => message.to);
    expect(notified).toContain(PERSONAL);
    expect(notified).not.toContain('stranger@example.net');
  });

  describe('a destination that is itself a managed address', () => {
    async function company(localPart: string) {
      const domain =
        (await domains.findByName('company.test')) ??
        (await domains.create({
          name: 'company.test',
          providerDomainId: 'company.test',
          status: 'verified',
          dnsRecords: [],
        }));
      return addresses.create({
        domainId: domain.id,
        localPart,
        providerAliasId: `alias_${localPart}`,
        canSend: true,
        enabled: true,
      });
    }

    async function connect(addressId: string, email: string) {
      const endpoint = await endpoints.create({ name: email, type: 'email', enabled: true });
      const recipient = await endpoints.addRecipient(endpoint.id, email);
      await endpoints.markRecipientVerified(recipient.id);
      await endpoints.bindToAddress(addressId, endpoint.id);
      return recipient.id;
    }

    it('follows it to the real inbox and never mails the managed hop', async () => {
      const [support] = await addresses.list();
      const me = await company('me');
      await connect(support.id, 'me@company.test');
      const phone = await connect(me.id, 'phone@personal.example');

      await inbound.capture(delivery());

      const notified = provider.sentMessages.flatMap((message) => message.to);
      expect(notified.sort()).toEqual([PERSONAL, 'phone@personal.example'].sort());
      expect(
        [...relays.rows.values()].map((row) => row.endpointEmailRecipientId),
      ).toContain(phone);
    });

    it('relays a reply from the real inbox behind the hop to the customer', async () => {
      const [support] = await addresses.list();
      const [own] = await endpoints.list();
      await endpoints.unbindFromAddress(support.id, own.id);
      const me = await company('me');
      await connect(support.id, 'me@company.test');
      await connect(me.id, 'phone@personal.example');

      await inbound.capture(delivery());
      const result = await inbound.capture(
        relayReply({
          envelopeSender: 'phone@personal.example',
          from: 'phone@personal.example',
        }),
      );

      expect(result.status).toBe('relayed');
      expect(provider.sentMessages.at(-1)!.from).toBe(`support@${DOMAIN}`);
    });

    it('delivers once when two paths lead to one inbox', async () => {
      const [support] = await addresses.list();
      const a = await company('a');
      const b = await company('b');
      await connect(support.id, 'a@company.test');
      await connect(support.id, 'b@company.test');
      await connect(b.id, 'a@company.test');
      await connect(a.id, PERSONAL);

      await inbound.capture(delivery());

      expect(provider.sentMessages.flatMap((message) => message.to)).toEqual([PERSONAL]);
      expect(events.rows.some((event) => event.type === 'personal_forward.failed')).toBe(false);
    });

    it('stops at a circle instead of looping, and still reaches real inboxes', async () => {
      const [support] = await addresses.list();
      const me = await company('me');
      await connect(support.id, 'me@company.test');
      await connect(me.id, `support@${DOMAIN}`);

      await inbound.capture(delivery());

      expect(provider.sentMessages.flatMap((message) => message.to)).toEqual([PERSONAL]);
    });

    it('records a dead end where the operator will look for the missing mail', async () => {
      const [support] = await addresses.list();
      await company('me');
      await connect(support.id, 'me@company.test');

      await inbound.capture(delivery());

      expect(events.rows.some((event) =>
        event.type === 'personal_forward.failed' &&
        String(event.metadata.error).includes('no real inbox connected'),
      )).toBe(true);
    });
  });

  it('keeps the message even when forwarding fails outright', async () => {
    const failing = forwardingWith(refusing(new Error('mailbox unreachable')));

    const service = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      new InMemoryStorage(),
      { storeRawMime: false },
      { forwarding: failing },
    );

    const result = await service.capture(delivery());

    // Ingress must stay durable: a provider retry would deduplicate, and the
    // operator would end up with no mail at all.
    expect(result.status).toBe('captured');
    expect(events.rows.map((row) => row.type)).toContain(
      'personal_forward.failed',
    );
  });
});

describe('a personal copy that did not go out', () => {
  function inboundWith(forwarding?: ForwardingService) {
    return new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      new InMemoryStorage(),
      { storeRawMime: false },
      { forwarding },
    );
  }

  /** The received event lives on the email fake; a retry reads the event log. */
  async function captureThenFail(error: Error) {
    await inboundWith(forwardingWith(refusing(error))).capture(delivery());
    events.rows.push(...emails.events);
    return [...deliveries.rows.values()][0];
  }

  it('is scheduled again, and the retry delivers it once', async () => {
    const row = await captureThenFail(new Error('provider timed out'));

    expect(row).toMatchObject({ status: 'pending', attempt: 1, recipientId });
    expect(scheduled).toMatchObject([{ deliveryId: row.id, attempt: 2 }]);

    const healthy = forwardingWith(provider);
    expect(await healthy.attempt(row.id)).toMatchObject({ ok: true });
    expect(await healthy.attempt(row.id)).toMatchObject({ skipped: true });
    expect(provider.sentMessages.map((message) => message.to)).toEqual([[PERSONAL]]);
  });

  it('is finished by a re-delivery when the first run died early', async () => {
    // Captured, then the process ended before any forwarding ran.
    await inboundWith().capture(delivery());
    expect(provider.sentMessages).toHaveLength(0);

    const again = await inbound.capture(delivery());
    expect(again.status).toBe('duplicate');
    expect(provider.sentMessages).toHaveLength(1);

    await inbound.capture(delivery());
    expect(provider.sentMessages).toHaveLength(1);
  });

  it('is not retried into an inbox that has since been disconnected', async () => {
    const row = await captureThenFail(new Error('provider timed out'));

    await endpoints.removeRecipient(recipientId);
    await forwardingWith(provider).attempt(row.id);

    expect(provider.sentMessages).toHaveLength(0);
    expect(deliveries.rows.get(row.id)?.status).toBe('failed');
  });

  it('stops at once when only the operator can fix the cause', async () => {
    const domain = await domains.findByName(DOMAIN);
    await domains.setRelayDomain(domain!.id, false);

    await inbound.capture(delivery());

    expect([...deliveries.rows.values()][0].status).toBe('failed');
    expect(scheduled).toEqual([]);
  });

  it('waits for the sending limit to reset rather than spending its attempts', async () => {
    await captureThenFail(new RateLimitError(Date.now() + 60 * 60 * 1000));

    expect(scheduled[0].delayMs).toBeGreaterThan(59 * 60 * 1000);
  });
});

describe('relayed replies', () => {
  it('sends the reply to the customer as the managed address, in the same thread', async () => {
    const captured = await inbound.capture(delivery());
    const parent = await emails.findById(captured.emailId!);

    const result = await inbound.capture(relayReply());
    expect(result.status).toBe('relayed');

    const sent = provider.sentMessages.at(-1)!;
    // The customer keeps their display name; only the address has to match.
    expect(sent.to.join(' ')).toContain(CUSTOMER);
    expect(sent.from).toBe(`support@${DOMAIN}`);

    // Nothing personal in what the customer receives.
    const serialised = JSON.stringify(sent);
    expect(serialised).not.toContain(PERSONAL);
    expect(serialised).not.toContain('personal-1@personal.example');

    const relayed = await emails.findById(result.emailId!);
    expect(relayed!.threadId).toBe(parent!.threadId);
    expect(relayed!.direction).toBe('outbound');
    expect(events.rows.map((row) => row.type)).toContain('relay.reply_sent');
  });

  it('collapses a replayed provider delivery into one customer reply', async () => {
    await inbound.capture(delivery());
    const reply = relayReply();
    const before = provider.sentMessages.length;

    const [first, replay] = await Promise.all([
      inbound.capture(reply),
      inbound.capture(reply),
    ]);

    expect([first.status, replay.status].sort()).toEqual(['duplicate', 'relayed']);
    expect(provider.sentMessages).toHaveLength(before + 1);
    expect(relayAttempts).toBe(1);
  });

  it('stops fresh-message abuse after the relay token reaches its ceiling', async () => {
    await inbound.capture(delivery());
    const relayAddress = relayAddressFromNotification();
    await inbound.capture(relayReply());
    const before = provider.sentMessages.length;

    await expect(inbound.capture(relayReply({
      messageId: '<personal-2@personal.example>',
      providerMessageId: 'fe_personal_2',
      text: 'A second distinct reply.',
    }, relayAddress))).rejects.toThrow('relay reply limit reached');

    expect(provider.sentMessages).toHaveLength(before);
  });

  it('sends nothing when the sender is not the verified recipient', async () => {
    await inbound.capture(delivery());
    const before = provider.sentMessages.length;

    const result = await inbound.capture(
      relayReply({ envelopeSender: 'impostor@example.net' }),
    );

    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('sender_mismatch');
    expect(provider.sentMessages).toHaveLength(before);
  });

  it('sends nothing once the relay is revoked', async () => {
    await inbound.capture(delivery());
    const before = provider.sentMessages.length;

    const [relay] = [...relays.rows.values()];
    await relays.revoke(relay.id);

    const result = await inbound.capture(relayReply());

    expect(result.reason).toBe('revoked_token');
    expect(provider.sentMessages).toHaveLength(before);
  });

  it('keeps an issued reply address valid after its domain is disabled', async () => {
    await inbound.capture(delivery());
    const originalReply = relayReply();

    const replyDomain = await domains.findByName(DOMAIN);
    await domains.setRelayDomain(replyDomain!.id, false);

    const result = await inbound.capture(originalReply);

    expect(result.status).toBe('relayed');
  });

  it('rejects a valid token delivered through a different hostname', async () => {
    await inbound.capture(delivery());
    const original = relayAddressFromNotification();
    const wrongHost = original.replace(`@${RELAY_DOMAIN}`, '@wrong.example');
    const before = provider.sentMessages.length;

    const result = await inbound.capture(
      relayReply({ recipient: wrongHost, to: [wrongHost] }),
    );

    expect(result.reason).toBe('relay_domain_mismatch');
    expect(provider.sentMessages).toHaveLength(before);
  });

  it('sends nothing for an unknown token, and records the attempt by hash', async () => {
    await inbound.capture(delivery());
    const before = provider.sentMessages.length;

    const result = await inbound.capture(
      relayReply({
        recipient: `reply+not-a-real-token@${RELAY_DOMAIN}`,
        to: [`reply+not-a-real-token@${RELAY_DOMAIN}`],
      }),
    );

    expect(result.reason).toBe('unknown_token');
    expect(provider.sentMessages).toHaveLength(before);

    const rejection = events.rows.at(-1)!;
    expect(rejection.type).toBe('relay.reply_rejected');
    // The token itself is never written to the log.
    expect(JSON.stringify(rejection.metadata)).not.toContain('not-a-real-token');
  });

  it('does not relay an out-of-office autoresponse', async () => {
    await inbound.capture(delivery());
    const before = provider.sentMessages.length;

    const result = await inbound.capture(
      relayReply({ headers: { 'Auto-Submitted': 'auto-replied' } }),
    );

    expect(result.reason).toBe('auto_response');
    expect(provider.sentMessages).toHaveLength(before);
  });

  it('does not store the relay message as inbound customer mail', async () => {
    await inbound.capture(delivery());
    const inboundRows = [...emails.rows.values()].filter(
      (row) => row.direction === 'inbound',
    );

    await inbound.capture(relayReply());

    const after = [...emails.rows.values()].filter(
      (row) => row.direction === 'inbound',
    );
    expect(after).toHaveLength(inboundRows.length);
  });

  it('recipient verification requires the code that was mailed', async () => {
    const wrong = await endpoints.verifyRecipientWithToken(
      recipientId,
      sha256Hex('guessed'),
      new Date(),
    );

    expect(wrong).toBeNull();
  });
});

describe('stripQuotedReply', () => {
  it('drops the quoted original and the signature', () => {
    const body = [
      'Turning it off and on again.',
      '',
      'On Fri, 4 Sep 2026, Ada Lovelace wrote:',
      '> It broke.',
      '',
      '-- ',
      'Sent from my personal address',
    ].join('\n');

    expect(stripQuotedReply(body)).toBe('Turning it off and on again.');
  });

  it('keeps the body when there is nothing mechanical to strip', () => {
    expect(stripQuotedReply('Just this.')).toBe('Just this.');
  });
});
