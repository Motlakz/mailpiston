import { beforeEach, describe, expect, it } from 'vitest';

import type { NormalizedInboundEmail } from '@/server/providers/types';
import type { MailFilterRepository } from '@/server/repositories/types';
import {
  InMemoryAddressRepository,
  InMemoryDomainRepository,
  InMemoryEmailRepository,
  InMemoryEventRepository,
  InMemoryStorage,
  InMemoryThreadRepository,
} from '@/server/test/in-memory-repositories';
import { DefaultThreadResolver } from '@/server/mail/threads/thread-resolver';

import { InboundService } from './inbound-service';

let domains: InMemoryDomainRepository;
let addresses: InMemoryAddressRepository;
let emails: InMemoryEmailRepository;
let events: InMemoryEventRepository;
let threads: InMemoryThreadRepository;
let storage: InMemoryStorage;
let inbound: InboundService;

const DOMAIN = 'fixture-domain.test';

beforeEach(async () => {
  domains = new InMemoryDomainRepository();
  addresses = new InMemoryAddressRepository(domains);
  threads = new InMemoryThreadRepository();
  emails = new InMemoryEmailRepository(threads);
  events = new InMemoryEventRepository();
  storage = new InMemoryStorage();
  inbound = new InboundService(
    emails,
    addresses,
    events,
    new DefaultThreadResolver(threads),
    storage,
    { storeRawMime: false },
  );

  const domain = await domains.create({
    name: DOMAIN,
    providerDomainId: DOMAIN,
    status: 'verified',
    dnsRecords: [],
  });

  await addresses.create({
    domainId: domain.id,
    localPart: 'support',
    providerAliasId: 'alias_1',
    canSend: true,
    enabled: true,
  });
});

function delivery(
  overrides: Partial<NormalizedInboundEmail> = {},
): NormalizedInboundEmail {
  return {
    provider: 'forward-email',
    providerMessageId: 'fe_1',
    messageId: '<abc@example.com>',
    recipient: `support@${DOMAIN}`,
    envelopeRecipients: [`support@${DOMAIN}`],
    envelopeSender: 'customer@example.com',
    from: 'customer@example.com',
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

describe('InboundService', () => {
  it('captures a delivery as one durable record plus one event', async () => {
    const result = await inbound.capture(delivery());

    expect(result.status).toBe('captured');
    expect(emails.rows.size).toBe(1);

    const [email] = [...emails.rows.values()];
    expect(email.direction).toBe('inbound');
    expect(email.status).toBe('received');
    expect(email.subject).toBe('Help please');
    expect(emails.events).toHaveLength(1);
    expect(emails.events[0].type).toBe('email.received');
  });

  it('does not require object storage for a message with no stored bytes', async () => {
    const withoutStorage = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      () => {
        throw new Error('No object storage configured');
      },
      { storeRawMime: false },
    );

    const result = await withoutStorage.capture(delivery());

    expect(result.status).toBe('captured');
    expect(emails.rows.size).toBe(1);
  });

  it('still requires object storage when a message has an attachment', async () => {
    const withoutStorage = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      () => {
        throw new Error('No object storage configured');
      },
      { storeRawMime: false },
    );

    await expect(
      withoutStorage.capture(
        delivery({
          attachments: [
            {
              filename: 'invoice.pdf',
              contentType: 'application/pdf',
              sizeBytes: 1,
              content: Buffer.from('x').toString('base64'),
              contentId: null,
            },
          ],
        }),
      ),
    ).rejects.toThrow('No object storage configured');
  });

  it('treats a replayed provider POST as a duplicate, not a second row', async () => {
    const payload = delivery();

    const first = await inbound.capture(payload);
    const second = await inbound.capture(payload);

    expect(first.status).toBe('captured');
    expect(second.status).toBe('duplicate');
    expect(second.emailId).toBeNull();
    expect(emails.rows.size).toBe(1);
  });

  it('rejects a MailPiston forward marker before storage or fan-out', async () => {
    const result = await inbound.capture(
      delivery({ headers: { 'X-MailPiston-Forward': 'email_original' } }),
    );

    expect(result).toMatchObject({
      status: 'rejected',
      reason: 'mailpiston_forward_loop',
      emailId: null,
    });
    expect(emails.rows.size).toBe(0);
    expect(events.rows[0].metadata.reason).toBe('mailpiston_forward_loop');
  });

  it('keeps both copies when one message is fanned out to two addresses', async () => {
    const domain = await domains.findByName(DOMAIN);
    await addresses.create({
      domainId: domain!.id,
      localPart: 'billing',
      providerAliasId: 'alias_2',
      canSend: true,
      enabled: true,
    });

    // Same Message-ID, two envelope recipients, two provider deliveries. The
    // address is in the fingerprint precisely so these do not collapse.
    await inbound.capture(delivery({ recipient: `support@${DOMAIN}` }));
    await inbound.capture(delivery({ recipient: `billing@${DOMAIN}` }));

    expect(emails.rows.size).toBe(2);
  });

  it('does not deduplicate distinct messages that carry no id at all', async () => {
    const anonymous = { providerMessageId: null, messageId: null };

    await inbound.capture(delivery({ ...anonymous, subject: 'First' }));
    await inbound.capture(delivery({ ...anonymous, subject: 'Second' }));

    // Without the content fallback in the fingerprint, both of these would key
    // to `forward-email:::support@…:addr_1` and the second would be discarded.
    expect(emails.rows.size).toBe(2);
  });

  it('still deduplicates a replay of an id-less message', async () => {
    const payload = delivery({ providerMessageId: null, messageId: null });

    await inbound.capture(payload);
    const second = await inbound.capture(payload);

    expect(second.status).toBe('duplicate');
    expect(emails.rows.size).toBe(1);
  });

  it('records mail for an unknown local part as rejected and stores nothing', async () => {
    const result = await inbound.capture(
      delivery({ recipient: `nobody@${DOMAIN}` }),
    );

    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('unknown_recipient');
    expect(emails.rows.size).toBe(0);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].type).toBe('email.rejected');
    expect(events.rows[0].metadata.recipient).toBe(`nobody@${DOMAIN}`);
  });

  it('rejects mail for a disabled address rather than silently storing it', async () => {
    const [address] = [...addresses.rows.values()];
    await addresses.update(address.id, { enabled: false });

    const result = await inbound.capture(delivery());

    expect(result.status).toBe('rejected');
    expect(result.reason).toBe('address_disabled');
    expect(emails.rows.size).toBe(0);
  });

  it('puts attachment bytes in storage and only metadata in the database', async () => {
    const content = Buffer.from('%PDF-1.4 fake invoice').toString('base64');

    await inbound.capture(
      delivery({
        attachments: [
          {
            filename: 'invoice.pdf',
            contentType: 'application/pdf',
            sizeBytes: 999,
            content,
            contentId: null,
          },
        ],
      }),
    );

    const [attachment] = [...emails.attachments.values()];
    expect(attachment.filename).toBe('invoice.pdf');
    expect(attachment.storageKey).toMatch(/^attachments\/em_/);

    // The provider's declared size disagreed with the bytes on purpose. What
    // we record has to match what a download will actually produce.
    expect(attachment.sizeBytes).toBe(21);
    expect(storage.objects.get(attachment.storageKey)?.toString()).toBe(
      '%PDF-1.4 fake invoice',
    );
  });

  it('stores raw MIME only when the flag is on', async () => {
    const raw = 'From: customer@example.com\r\n\r\nIt broke.';

    await inbound.capture(delivery({ raw }));
    expect([...storage.objects.keys()]).toHaveLength(0);

    const withRaw = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: true },
    );
    await withRaw.capture(delivery({ messageId: '<second@example.com>', raw }));

    const key = [...storage.objects.keys()].find((k) => k.startsWith('raw/'));
    expect(key).toBeDefined();
    expect(storage.objects.get(key!)?.toString()).toBe(raw);
  });

  it('routes on the envelope recipient, not the To: header', async () => {
    // A BCC'd message names nobody relevant in To:. Routing on headers would
    // drop it; routing on the envelope is the whole point.
    const result = await inbound.capture(
      delivery({
        recipient: `support@${DOMAIN}`,
        to: ['someone-else@elsewhere.test'],
      }),
    );

    expect(result.status).toBe('captured');
  });
});

describe('InboundService thread resolution', () => {
  it('keeps a reply in the thread of the message it answers', async () => {
    await inbound.capture(delivery({ messageId: '<first@example.com>' }));

    await inbound.capture(
      delivery({
        messageId: '<second@example.com>',
        inReplyTo: '<first@example.com>',
        subject: 'Re: Help please',
      }),
    );

    const [first, second] = [...emails.rows.values()];
    expect(second.threadId).toBe(first.threadId);
    expect(threads.rows.size).toBe(1);
    // The thread keeps the subject it opened with, not the "Re:" of the reply.
    expect([...threads.rows.values()][0].subject).toBe('Help please');
  });

  it('follows the References chain when In-Reply-To is missing', async () => {
    await inbound.capture(delivery({ messageId: '<root@example.com>' }));

    await inbound.capture(
      delivery({
        messageId: '<descendant@example.com>',
        inReplyTo: null,
        references: ['<root@example.com>', '<lost-in-transit@example.com>'],
      }),
    );

    const [root, descendant] = [...emails.rows.values()];
    expect(descendant.threadId).toBe(root.threadId);
    expect(threads.rows.size).toBe(1);
  });

  it('does not merge two unrelated messages that share a subject', async () => {
    // The plan's step 4 — a subject-and-participant fallback — is deliberately
    // not implemented: merging two customers is a data-leak-shaped bug.
    await inbound.capture(
      delivery({ messageId: '<one@example.com>', subject: 'Invoice' }),
    );

    await inbound.capture(
      delivery({
        messageId: '<two@elsewhere.test>',
        from: 'other-customer@elsewhere.test',
        subject: 'Invoice',
      }),
    );

    const [one, two] = [...emails.rows.values()];
    expect(two.threadId).not.toBe(one.threadId);
    expect(threads.rows.size).toBe(2);
  });

  it('threads a reply that quotes the provider id we sent under', async () => {
    // Our outbound copy carries the provider's id; the customer's client
    // replies to whichever id their copy showed.
    await inbound.capture(
      delivery({ messageId: null, providerMessageId: 'fe_outbound_1' }),
    );

    await inbound.capture(
      delivery({
        messageId: '<reply@example.com>',
        providerMessageId: 'fe_2',
        inReplyTo: 'fe_outbound_1',
      }),
    );

    const [parent, reply] = [...emails.rows.values()];
    expect(reply.threadId).toBe(parent.threadId);
  });

  it('leaves no thread behind when the delivery turns out to be a duplicate', async () => {
    await inbound.capture(delivery());
    const afterFirst = threads.rows.size;

    const replay = await inbound.capture(delivery());

    expect(replay.status).toBe('duplicate');
    expect(threads.rows.size).toBe(afterFirst);
  });
});

/**
 * Quarantine at the pipeline level (roadmap Phase 12).
 *
 * The rules themselves are covered exhaustively in
 * `server/mail/filtering/classifier.test.ts`. What matters here is the
 * consequence: what quarantine does and, more importantly, what it does not do.
 */
describe('InboundService quarantine', () => {
  /** A pitch dense enough that the classifier is unambiguous about it. */
  function pitch(overrides: Partial<NormalizedInboundEmail> = {}) {
    return delivery({
      from: 'Marcus <marcus@growth-agency.test>',
      subject: 'Quick question about your site',
      text:
        'Hope this email finds you well. I came across your website and we ' +
        'help companies like yours with link building to boost your rankings. ' +
        'Would love to connect — do you have 15 minutes?',
      ...overrides,
    });
  }

  it('still stores a quarantined message', async () => {
    // The whole design rests on this: filtering decides whether to act, never
    // whether to keep. A spam filter that drops mail is how mail is lost.
    const result = await inbound.capture(pitch());

    expect(result.status).toBe('quarantined');
    expect(result.emailId).toBeTruthy();
    expect(emails.rows.size).toBe(1);

    const [email] = [...emails.rows.values()];
    expect(email.spamVerdict).toBe('spam');
    expect(email.spamCategory).toBe('cold_outreach');
    expect(email.deletedAt).toBeNull();
  });

  it('keeps the reasons on the message', async () => {
    await inbound.capture(pitch());

    const [email] = [...emails.rows.values()];
    expect(email.spamSignals.map((signal) => signal.rule)).toContain(
      'cold_outreach_template',
    );
    expect(email.spamScore).toBeGreaterThanOrEqual(60);
  });

  it('records an email.quarantined event', async () => {
    const result = await inbound.capture(pitch());

    const quarantined = events.rows.filter(
      (event) => event.type === 'email.quarantined',
    );

    expect(quarantined).toHaveLength(1);
    expect(quarantined[0].emailId).toBe(result.emailId);
  });

  it('hides it from the ordinary list but not from the spam view', async () => {
    await inbound.capture(pitch());

    expect((await emails.list({})).items).toHaveLength(0);
    expect(
      (await emails.list({ spamVerdicts: ['spam'] })).items,
    ).toHaveLength(1);
  });

  it('leaves an ordinary support message alone', async () => {
    const result = await inbound.capture(delivery());

    expect(result.status).toBe('captured');
    expect([...emails.rows.values()][0].spamVerdict).toBe('clean');
  });

  it('refuses a blocked sender before storing anything', async () => {
    const filtered = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      { filters: listsOf({ deny: ['example.com'] }) },
    );

    const result = await filtered.capture(delivery());

    expect(result).toMatchObject({ status: 'rejected', reason: 'sender_blocked' });
    expect(emails.rows.size).toBe(0);
    expect(events.rows.at(-1)?.metadata).toMatchObject({
      reason: 'sender_blocked',
      pattern: 'example.com',
    });
  });

  it('refuses a blocked envelope sender behind a rotated From address', async () => {
    const filtered = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      { filters: listsOf({ deny: ['bulk@sender.test'] }) },
    );

    const result = await filtered.capture(
      delivery({ from: 'New Name <fresh@other.test>', envelopeSender: 'bulk@sender.test' }),
    );

    expect(result.status).toBe('rejected');
  });

  it('lets an allowed address through a blocked domain', async () => {
    const filtered = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      {
        filters: listsOf({
          deny: ['example.com'],
          allow: ['customer@example.com'],
        }),
      },
    );

    expect((await filtered.capture(delivery())).status).toBe('captured');
  });

  it('honours an allow-list entry over the rules', async () => {
    const filtered = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      { filters: listsOf({ allow: ['growth-agency.test'] }) },
    );

    expect((await filtered.capture(pitch())).status).toBe('captured');
  });

  it('captures the message even if the lists cannot be read', async () => {
    // Classification is a convenience. Capture is the product, and a filter
    // table that is unreachable must not cost the operator their mail.
    const broken = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      {
        filters: {
          lists: () => Promise.reject(new Error('database is down')),
          list: () => Promise.reject(new Error('database is down')),
          add: () => Promise.reject(new Error('database is down')),
          update: () => Promise.reject(new Error('database is down')),
          remove: () => Promise.reject(new Error('database is down')),
          removePattern: () => Promise.reject(new Error('database is down')),
        },
      },
    );

    expect((await broken.capture(delivery())).status).toBe('captured');
  });

  it('does not quarantine a reply to a message we already hold', async () => {
    await inbound.capture(delivery({ messageId: '<first@example.com>' }));

    const result = await inbound.capture(
      pitch({
        messageId: '<second@example.com>',
        inReplyTo: '<first@example.com>',
        references: ['<first@example.com>'],
      }),
    );

    expect(result.status).toBe('captured');
  });
});

/** A filter repository standing in for one row per pattern. */
function listsOf(seed: { allow?: string[]; deny?: string[] }): MailFilterRepository {
  return {
    lists: async () => ({ allow: seed.allow ?? [], deny: seed.deny ?? [] }),
    list: async () => [],
    add: () => {
      throw new Error('not needed in this test');
    },
    update: () => {
      throw new Error('not needed in this test');
    },
    remove: async () => {},
    removePattern: async () => {},
  };
}

describe('InboundService persistent senders', () => {
  it('refuses a sender whose flagged mail went unreviewed past the window', async () => {
    let asked: string | null = null;
    const guarded = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      {
        filters: listsOf({}),
        senders: {
          blockIfPersistent: async (from) => {
            asked = from;
            return 'customer@example.com';
          },
        },
      },
    );

    const result = await guarded.capture(delivery());

    expect(asked).toBe('customer@example.com');
    expect(result).toMatchObject({ status: 'rejected', reason: 'sender_blocked' });
    expect(emails.rows.size).toBe(0);
    expect(events.rows.at(-1)?.metadata).toMatchObject({ automatic: true });
  });

  it('captures the message if the persistence check itself fails', async () => {
    const guarded = new InboundService(
      emails,
      addresses,
      events,
      new DefaultThreadResolver(threads),
      storage,
      { storeRawMime: false },
      {
        senders: {
          blockIfPersistent: () => Promise.reject(new Error('database is down')),
        },
      },
    );

    expect((await guarded.capture(delivery())).status).toBe('captured');
  });
});
