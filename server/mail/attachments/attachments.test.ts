import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_SEND_ATTACHMENT_BYTES, sendEmailSchema } from '@/server/core/validation';
import { OutboundService } from '@/server/mail/emails/outbound-service';
import { ForwardingService } from '@/server/mail/forwarding/forwarding-service';
import { RelayService } from '@/server/mail/forwarding/relay-service';
import { InboundService } from '@/server/mail/inbound/inbound-service';
import { DefaultThreadResolver } from '@/server/mail/threads/thread-resolver';
import { noRetryScheduler } from '@/server/mail/webhooks/retry-scheduler';
import { MockMailProvider } from '@/server/providers/mock/provider';
import type { NormalizedInboundEmail } from '@/server/providers/types';
import { attachmentDisposition } from '@/server/storage';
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

import { AttachmentStore } from './attachment-store';
import { displayBody } from './display-body';
import { identifyAttachments } from './inline-images';

const DOMAIN = 'fixture-domain.test';
const PERSONAL = 'operator@personal.example';
const base64 = (value: string) => Buffer.from(value).toString('base64');
const LOGO = { filename: 'logo.png', contentType: 'image/png', content: base64('logo-bytes'), contentId: 'logo@sender' };
const PDF = { filename: 'invoice.pdf', contentType: 'application/pdf', content: base64('pdf-bytes'), contentId: null };

describe('identifyAttachments', () => {
  it('points a cid image at the attachment it names, encoded or not', () => {
    const { html, attachments } = identifyAttachments(
      '<img src="cid:logo@sender"><img src="cid:logo%40sender"><img src="cid:gone@sender">',
      [{ ...LOGO, contentId: '<logo@sender>' }],
    );

    expect(html).toBe(
      `<img src="cid:${attachments[0].id}"><img src="cid:${attachments[0].id}"><img src="cid:gone@sender">`,
    );
  });

  it('matches an expanded data image to its attachment, and extracts one with none', () => {
    const { html, attachments } = identifyAttachments(
      `<img src="data:image/png;base64,${LOGO.content}"><img src="data:image/jpeg;base64,${base64('photo')}">`,
      [LOGO],
    );

    expect(attachments).toHaveLength(2);
    expect(attachments[1]).toMatchObject({ filename: 'image-1.jpg', contentType: 'image/jpeg' });
    expect(html).toBe(
      `<img src="cid:${attachments[0].id}"><img src="cid:${attachments[1].id}">`,
    );
  });
});

describe('attachments end to end', () => {
  let emails: InMemoryEmailRepository;
  let storage: InMemoryStorage;
  let provider: MockMailProvider;
  let inbound: InboundService;
  let outbound: OutboundService;

  beforeEach(async () => {
    const domains = new InMemoryDomainRepository();
    const addresses = new InMemoryAddressRepository(domains);
    const threads = new InMemoryThreadRepository();
    const events = new InMemoryEventRepository();
    const endpoints = new InMemoryEndpointRepository();
    const relays = new InMemoryReplyRelayRepository();
    emails = new InMemoryEmailRepository(threads);
    storage = new InMemoryStorage();
    provider = new MockMailProvider();

    const files = new AttachmentStore(emails, () => storage);
    outbound = new OutboundService(
      emails, addresses, events, threads, provider, undefined, undefined, undefined, files,
    );
    inbound = new InboundService(
      emails, addresses, events, new DefaultThreadResolver(threads), storage, { storeRawMime: false },
      {
        relay: new RelayService(relays, endpoints, emails, events, outbound),
        forwarding: new ForwardingService({
          tenantId: 'ten_test', endpoints, relays, events, provider, ttlDays: 30, domains,
          addresses, emails, deliveries: new InMemoryDeliveryRepository(),
          scheduler: noRetryScheduler, files,
        }),
      },
    );

    const domain = await domains.create({
      name: DOMAIN, providerDomainId: DOMAIN, status: 'verified', dnsRecords: [],
    });
    await domains.setRelayDomain(domain.id, true);
    const address = await addresses.create({
      domainId: domain.id, localPart: 'support', providerAliasId: 'alias_1', canSend: true, enabled: true,
    });
    const endpoint = await endpoints.create({ name: 'My inbox', type: 'email', enabled: true });
    const recipient = await endpoints.addRecipient(endpoint.id, PERSONAL);
    await endpoints.markRecipientVerified(recipient.id);
    await endpoints.bindToAddress(address.id, endpoint.id);
  });

  function delivery(overrides: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail {
    return {
      provider: 'mock',
      providerMessageId: 'fe_1',
      messageId: 'customer-1@example.com',
      recipient: `support@${DOMAIN}`,
      envelopeRecipients: [`support@${DOMAIN}`],
      envelopeSender: 'customer@example.com',
      from: 'customer@example.com',
      to: [`support@${DOMAIN}`],
      cc: [],
      subject: 'My order',
      text: 'See the picture.',
      html: '<html><head><style>p{color:red}</style></head><body class="x"><p>Hi <a href="https://shop.example/a?b=1&amp;c=2">link</a></p><img src="cid:logo@sender"></body></html>',
      inReplyTo: null,
      references: [],
      receivedAt: new Date('2026-12-28T10:00:00Z'),
      attachments: [
        { ...PDF, sizeBytes: 9 },
        { ...LOGO, sizeBytes: 10 },
      ],
      raw: null,
      headers: {},
      ...overrides,
    };
  }

  async function capture() {
    const result = await inbound.capture(delivery());
    const email = (await emails.findById(result.emailId!))!;
    const rows = await emails.listAttachments(email.id);
    return { email, rows, logo: rows.find((row) => row.filename === 'logo.png')! };
  }

  it('forwards the files, the inline picture and the links intact', async () => {
    const { logo } = await capture();
    const [sent] = provider.sentMessages;

    expect(sent.attachments).toHaveLength(2);
    expect(sent.attachments).toContainEqual({
      filename: 'logo.png', contentType: 'image/png', content: LOGO.content, contentId: logo.id,
    });
    expect(sent.attachments).toContainEqual({
      filename: 'invoice.pdf', contentType: 'application/pdf', content: PDF.content,
    });
    expect(sent.html).toContain(`<img src="cid:${logo.id}">`);
    expect(sent.html).toContain('href="https://shop.example/a?b=1&amp;c=2"');
    // The notice goes inside the body, so the sender's styles stay in the head.
    expect(sent.html).toMatch(/<\/head><body class="x"><div[^>]*><strong>MailPiston delivery/);
  });

  it('still forwards, and says what is missing, when a file cannot be read', async () => {
    storage.get = async () => {
      throw new Error('bucket down');
    };
    await capture();
    const [sent] = provider.sentMessages;

    expect(sent.attachments).toBeUndefined();
    expect(sent.text).toContain('Not included here:');
    expect(sent.text).toContain('invoice.pdf');
    expect(sent.text).toMatch(/https:\/\/\S+\/mail\/em_/);
  });

  it('leaves out files over the limit, keeping the pictures in the body', async () => {
    const { email, rows, logo } = await capture();
    const pdf = rows.find((row) => row.filename === 'invoice.pdf')!;
    emails.attachments.set(pdf.id, { ...pdf, sizeBytes: MAX_SEND_ATTACHMENT_BYTES });

    const loaded = await new AttachmentStore(emails, () => storage).loadForSending(email);

    expect(loaded.attachments.map((file) => file.contentId)).toEqual([logo.id]);
    expect(loaded.omitted).toEqual(['invoice.pdf']);
  });

  it('relays a photo-only reply without echoing the original pictures', async () => {
    const { logo } = await capture();
    const relay = provider.sentMessages[0].replyTo!;

    const result = await inbound.capture(delivery({
      recipient: relay,
      envelopeRecipients: [relay],
      envelopeSender: PERSONAL,
      from: PERSONAL,
      to: [relay],
      messageId: 'reply-1@personal.example',
      text: '> MailPiston delivery\n> See the picture.',
      html: null,
      attachments: [
        { filename: 'photo.jpg', contentType: 'image/jpeg', content: base64('photo'), contentId: null, sizeBytes: 5 },
        { ...LOGO, contentId: logo.id, sizeBytes: 10 },
      ],
    }));

    expect(result.status).toBe('relayed');
    const sent = provider.sentMessages.at(-1)!;
    expect(sent.to).toEqual(['customer@example.com']);
    expect(sent.text).toBe('See attached.');
    expect(sent.attachments?.map((file) => file.filename)).toEqual(['photo.jpg']);
    // Our own copy, so the thread shows what was sent.
    expect(await emails.listAttachments(result.emailId!)).toHaveLength(1);
  });

  it('sends an application its own cid while storing ours', async () => {
    const sent = await outbound.send({
      from: `support@${DOMAIN}`,
      to: ['friend@example.com'],
      subject: 'A gift',
      html: '<img src="cid:card">',
      attachments: [{ ...LOGO, contentId: 'card' }],
    });
    const [row] = await emails.listAttachments(sent.id);

    expect(provider.sentMessages.at(-1)!.html).toBe('<img src="cid:card">');
    expect((await emails.findById(sent.id))!.html).toBe(`<img src="cid:${row.id}">`);
  });

  it('shows body pictures through signed links and lists only real files', async () => {
    const { email, rows } = await capture();
    storage.presignedUrl = (async (key: string) =>
      `https://bucket.example/${key}?a=1&b=2`) as never;

    const body = await displayBody(email, rows, () => storage);

    expect(body.imageOrigin).toBe('https://bucket.example');
    expect(body.html).toMatch(/<img src="https:\/\/bucket\.example\/attachments\/[^"]+\?a=1&amp;b=2">/);
    expect(body.files.map((file) => file.filename)).toEqual(['invoice.pdf']);
  });

  it('keeps the message readable when the bucket is not reachable', async () => {
    const { email, rows } = await capture();
    const body = await displayBody(email, rows, () => {
      throw new Error('No object storage configured');
    });

    expect(body.html).toContain('<p>Hi');
    expect(body.files).toHaveLength(2);
  });
});

describe('request and header safety', () => {
  const message = { from: 'a@b.test', to: ['c@d.test'], subject: 'x', text: 'y' };
  const accepts = (content: string) =>
    sendEmailSchema.safeParse({ ...message, attachments: [{ filename: 'a.txt', content }] }).success;

  it('accepts base64 up to the limit and refuses anything else', () => {
    expect(accepts(base64('hello'))).toBe(true);
    expect(accepts('not base64!!')).toBe(false);
    expect(accepts('A'.repeat(24_000_000))).toBe(true);
    expect(accepts('A'.repeat(24_000_004))).toBe(false);
  });

  it('keeps an accented filename without letting it break the header', () => {
    expect(attachmentDisposition('résumé "final"\r\n.pdf')).toBe(
      `attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22%0D%0A.pdf`,
    );
  });
});
