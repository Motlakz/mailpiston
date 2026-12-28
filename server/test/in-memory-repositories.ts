import { ConflictError, NotFoundError } from '@/server/core/errors';
import type {
  Address,
  AddressWithDomain,
  Domain,
  Email,
  EmailAttachment,
  EmailListItem,
  MailEvent,
  Endpoint,
  EndpointDelivery,
  EndpointEmailRecipient,
  EndpointWebhookConfig,
  MailEventType,
  MailFilterEntry,
  Paginated,
  ReconciliationItem,
  ReconciliationItemStatus,
  ReconciliationRun,
  ReplyRelay,
  Thread,
  ThreadListItem,
} from '@/server/core/types';
import type {
  AddressRepository,
  CreateAttachmentData,
  CreateEmailData,
  DeliveryRepository,
  EmailFilter,
  EmailRepository,
  EnqueueResult,
  EventFilter,
  EventRepository,
  FlaggedMessage,
  InboundCaptureResult,
  MailFilterRepository,
  InboundThreadTarget,
  EndpointRepository,
  ReconciliationRepository,
  ReplyRelayRepository,
  ThreadRepository,
  CreateAddressData,
  CreateDomainData,
  DomainRepository,
  UpdateAddressData,
  UpdateDomainData,
} from '@/server/repositories/types';
import { addressOf, matchesList } from '@/server/mail/filtering/classifier';
import type { Storage } from '@/server/storage/types';

/**
 * In-memory repositories for service tests.
 *
 * They reproduce the two constraints the Neon implementations rely on the
 * database for — case-insensitive uniqueness on the domain name and on
 * (domain, local part) — because those are exactly what the services are
 * expected to turn into a `ConflictError` rather than a 500.
 */
let counter = 0;
const nextId = (prefix: string) => `${prefix}_${(counter += 1)}`;

export class InMemoryDomainRepository implements DomainRepository {
  readonly rows = new Map<string, Domain>();

  async create(data: CreateDomainData): Promise<Domain> {
    if (await this.findByName(data.name)) {
      throw new ConflictError(`Domain ${data.name} already exists`);
    }

    const now = new Date();
    const domain: Domain = {
      id: nextId('dom'),
      name: data.name.toLowerCase(),
      providerDomainId: data.providerDomainId,
      status: data.status,
      catchAllAliasId: null,
      relayEnabled: false,
      dnsRecords: data.dnsRecords,
      verificationErrors: [],
      lastVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(domain.id, domain);
    return domain;
  }

  async findById(id: string): Promise<Domain | null> {
    return this.rows.get(id) ?? null;
  }

  async findByName(name: string): Promise<Domain | null> {
    return (
      [...this.rows.values()].find(
        (domain) => domain.name === name.toLowerCase(),
      ) ?? null
    );
  }

  async list(): Promise<Domain[]> {
    return [...this.rows.values()];
  }

  async setRelayDomain(id: string, enabled: boolean): Promise<Domain> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Domain ${id} not found`);

    const updated = { ...existing, relayEnabled: enabled, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async update(id: string, data: UpdateDomainData): Promise<Domain> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Domain ${id} not found`);

    const updated: Domain = { ...existing, ...data, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void> {
    if (!this.rows.delete(id)) throw new NotFoundError(`Domain ${id} not found`);
  }
}

export class InMemoryAddressRepository implements AddressRepository {
  readonly rows = new Map<string, Address>();

  constructor(private readonly domains: InMemoryDomainRepository) {}

  async create(data: CreateAddressData): Promise<Address> {
    const duplicate = await this.findByDomainAndLocalPart(
      data.domainId,
      data.localPart,
    );

    if (duplicate) {
      throw new ConflictError(
        `Address ${data.localPart} already exists on that domain`,
      );
    }

    const now = new Date();
    const address: Address = {
      id: nextId('addr'),
      domainId: data.domainId,
      localPart: data.localPart.toLowerCase(),
      providerAliasId: data.providerAliasId,
      canSend: data.canSend,
      enabled: data.enabled,
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(address.id, address);
    return address;
  }

  async findById(id: string): Promise<Address | null> {
    return this.rows.get(id) ?? null;
  }

  async findByIdWithDomain(id: string): Promise<AddressWithDomain | null> {
    const address = this.rows.get(id);
    if (!address) return null;

    const domain = await this.domains.findById(address.domainId);
    return domain ? this.withDomain(address, domain.name) : null;
  }

  async findByEmail(email: string): Promise<AddressWithDomain | null> {
    const at = email.lastIndexOf('@');
    if (at <= 0) return null;

    const localPart = email.slice(0, at).toLowerCase();
    const domainName = email.slice(at + 1).toLowerCase();

    const domain = await this.domains.findByName(domainName);
    if (!domain) return null;

    const address = [...this.rows.values()].find(
      (row) => row.domainId === domain.id && row.localPart === localPart,
    );

    return address ? this.withDomain(address, domain.name) : null;
  }

  async findByDomainAndLocalPart(
    domainId: string,
    localPart: string,
  ): Promise<Address | null> {
    return (
      [...this.rows.values()].find(
        (row) =>
          row.domainId === domainId &&
          row.localPart === localPart.toLowerCase(),
      ) ?? null
    );
  }

  async list(filter: { domainId?: string } = {}): Promise<AddressWithDomain[]> {
    const result: AddressWithDomain[] = [];

    for (const address of this.rows.values()) {
      if (filter.domainId && address.domainId !== filter.domainId) continue;

      const domain = await this.domains.findById(address.domainId);
      if (domain) result.push(this.withDomain(address, domain.name));
    }

    return result;
  }

  async update(id: string, data: UpdateAddressData): Promise<Address> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Address ${id} not found`);

    const updated: Address = { ...existing, ...data, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void> {
    if (!this.rows.delete(id)) throw new NotFoundError(`Address ${id} not found`);
  }

  private withDomain(address: Address, domainName: string): AddressWithDomain {
    return {
      ...address,
      domainName,
      email: `${address.localPart}@${domainName}`,
    };
  }
}

/**
 * Email and event repositories for the Phase 4 pipeline tests.
 *
 * `createInbound` reproduces the one constraint the real implementation leans
 * on the database for — the unique index on `fingerprint` — because that index
 * *is* the idempotency mechanism, and a fake that quietly allowed duplicates
 * would make the tests pass for the wrong reason.
 */
export class InMemoryEmailRepository implements EmailRepository {
  async countOutboundSince(since: Date): Promise<number> {
    return [...this.rows.values()].filter(
      (row) => row.direction === 'outbound' && row.createdAt >= since,
    ).length;
  }

  readonly rows = new Map<string, Email>();
  readonly attachments = new Map<string, EmailAttachment>();
  readonly events: MailEvent[] = [];

  /**
   * Threads are written through the email repository, exactly as the Neon one
   * does inside the capture transaction, so a test sees the same rollback
   * behaviour: a duplicate leaves no thread behind.
   *
   * `eventStore` mirrors the other half of that transaction. In Neon the
   * capture event is a `mail_events` row like any other, so anything reading
   * events finds it; passing the event repository here reproduces that, and a
   * test that looks an event up by id sees the one capture wrote.
   */
  constructor(
    readonly threads = new InMemoryThreadRepository(),
    private readonly eventStore?: InMemoryEventRepository,
  ) {}

  async create(data: CreateEmailData): Promise<Email> {
    const now = new Date();
    const email: Email = {
      spamVerdict: 'clean' as const, spamScore: 0, spamCategory: null, spamSignals: [], deletedAt: null, 
      ...data,
      id: nextId('em'),
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(email.id, email);
    return email;
  }

  async createInbound(input: {
    email: CreateEmailData & { id: string; fingerprint: string };
    attachments: CreateAttachmentData[];
    eventMetadata: Record<string, unknown>;
    thread: InboundThreadTarget;
  }): Promise<InboundCaptureResult> {
    const taken = [...this.rows.values()].some(
      (row) => row.fingerprint === input.email.fingerprint,
    );

    if (taken) return { duplicate: true, email: null, event: null };

    const now = new Date();
    const lastMessageAt = input.email.receivedAt ?? now;

    const threadId =
      input.thread.existingId !== undefined
        ? input.thread.existingId
        : (await this.threads.create({ subject: input.thread.subject, lastMessageAt })).id;

    await this.threads.touch(threadId, lastMessageAt);

    const email: Email = {
      spamVerdict: 'clean' as const, spamScore: 0, spamCategory: null, spamSignals: [], deletedAt: null, 
      ...input.email,
      threadId,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(email.id, email);
    // Stands in for the Neon join the resolver runs against `emails`.
    this.threads.index([email.messageId, email.providerMessageId], threadId);
    this.threads.recordMessage(threadId, email.from);

    for (const attachment of input.attachments) {
      this.attachments.set(attachment.id, {
        ...attachment,
        emailId: email.id,
        prunedAt: null,
        createdAt: now,
      });
    }

    const event: MailEvent = {
      id: nextId('evt'),
      emailId: email.id,
      type: 'email.received',
      metadata: input.eventMetadata,
      occurredAt: now,
    };
    this.events.push(event);
    this.eventStore?.rows.push(event);

    return { duplicate: false, email, event };
  }

  async findById(id: string): Promise<Email | null> {
    return this.rows.get(id) ?? null;
  }

  async findCaptured(
    fingerprint: string,
  ): Promise<{ email: Email; event: MailEvent } | null> {
    const email = [...this.rows.values()].find((row) => row.fingerprint === fingerprint);
    const event = this.events.find(
      (row) => row.emailId === email?.id && row.type === 'email.received',
    );
    return email && event ? { email, event } : null;
  }

  async findByMessageId(messageId: string): Promise<Email | null> {
    return [...this.rows.values()].find((row) => row.messageId === messageId) ?? null;
  }

  async findByProviderMessageId(providerMessageId: string): Promise<Email | null> {
    return (
      [...this.rows.values()].find(
        (row) => row.providerMessageId === providerMessageId,
      ) ?? null
    );
  }

  async list(filter: EmailFilter): Promise<Paginated<EmailListItem>> {
    const items = [...this.rows.values()]
      .filter((row) => !filter.direction || row.direction === filter.direction)
      .filter(
        (row) => !filter.statuses?.length || filter.statuses.includes(row.status),
      )
      .filter((row) => !filter.addressId || row.addressId === filter.addressId)
      .filter((row) => !filter.threadId || row.threadId === filter.threadId)
      .filter((row) =>
        (filter.spamVerdicts ?? ['clean', 'suspicious']).includes(row.spamVerdict),
      )
      .filter((row) => (filter.deleted ? row.deletedAt : !row.deletedAt))
      .filter(
        (row) => !filter.sender || matchesList(addressOf(row.from), [filter.sender]),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, filter.limit ?? 50)
      .map((row) => ({
        ...row,
        addressEmail: null,
        attachmentCount: [...this.attachments.values()].filter(
          (attachment) => attachment.emailId === row.id,
        ).length,
      }));

    return { items, nextCursor: null };
  }

  async updateStatus(id: string, status: Email['status']): Promise<Email> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Email ${id} not found`);

    const updated = { ...existing, status, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async recordSent(
    id: string,
    data: {
      status: Email['status'];
      providerMessageId: string | null;
      messageId: string | null;
      sentAt: Date | null;
    },
  ): Promise<Email> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Email ${id} not found`);

    const updated = { ...existing, ...data, updatedAt: new Date() };
    this.rows.set(id, updated);
    if (existing.threadId) {
      this.threads.index([updated.messageId, updated.providerMessageId], existing.threadId);
    }
    return updated;
  }

  async addAttachment(
    data: Omit<EmailAttachment, 'id' | 'createdAt'> & { id?: string },
  ): Promise<EmailAttachment> {
    const attachment: EmailAttachment = {
      ...data,
      id: data.id ?? nextId('att'),
      createdAt: new Date(),
    };
    this.attachments.set(attachment.id, attachment);
    return attachment;
  }

  async listAttachments(emailId: string): Promise<EmailAttachment[]> {
    return [...this.attachments.values()].filter((row) => row.emailId === emailId);
  }

  async findAttachment(id: string): Promise<EmailAttachment | null> {
    return this.attachments.get(id) ?? null;
  }

  // --- Retention ------------------------------------------------------------

  async listPrunableRawMime(
    before: Date,
    limit: number,
  ): Promise<Array<{ id: string; rawStorageKey: string }>> {
    return [...this.rows.values()]
      .filter((row) => row.rawStorageKey && row.createdAt < before)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit)
      .map((row) => ({ id: row.id, rawStorageKey: row.rawStorageKey! }));
  }

  async clearRawStorageKey(id: string): Promise<void> {
    const existing = this.rows.get(id);
    if (existing) {
      this.rows.set(id, { ...existing, rawStorageKey: null, updatedAt: new Date() });
    }
  }

  async listPrunableAttachments(
    before: Date,
    limit: number,
  ): Promise<EmailAttachment[]> {
    return [...this.attachments.values()]
      .filter((row) => !row.prunedAt && row.createdAt < before)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }

  async markAttachmentPruned(id: string): Promise<void> {
    const existing = this.attachments.get(id);
    if (existing) {
      this.attachments.set(id, { ...existing, prunedAt: new Date() });
    }
  }
  // --- Classification and the bin (Phase 12) --------------------------------

  async setSpamVerdict(
    id: string,
    verdict: Email['spamVerdict'],
    signals: Email['spamSignals'],
  ): Promise<Email> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Email ${id} not found`);

    const updated: Email = {
      ...existing,
      spamVerdict: verdict,
      spamSignals: signals,
      spamScore: signals.reduce((total, signal) => total + signal.score, 0),
      spamCategory: signals[0]?.category ?? null,
      updatedAt: new Date(),
    };

    this.rows.set(id, updated);
    return updated;
  }

  async listFlaggedBefore(
    sender: string,
    before: Date,
    limit: number,
  ): Promise<FlaggedMessage[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.direction === 'inbound' &&
          row.spamVerdict !== 'clean' &&
          row.createdAt < before &&
          matchesList(addressOf(row.from), [sender]),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((row) => ({
        from: row.from,
        spamVerdict: row.spamVerdict as FlaggedMessage['spamVerdict'],
        createdAt: row.createdAt,
      }));
  }

  async findVouched(sender: string): Promise<string[]> {
    const sent = [...this.rows.values()]
      .filter((row) => row.direction === 'outbound')
      .flatMap((row) => row.to);
    const released = (this.eventStore?.rows ?? [])
      .filter((event) => event.type === 'email.released')
      .map((event) => event.metadata.from)
      .filter((from): from is string => typeof from === 'string');

    return [...sent, ...released].filter((address) =>
      matchesList(addressOf(address), [sender]),
    );
  }

  async countFlagged(): Promise<{ suspicious: number; spam: number }> {
    const live = [...this.rows.values()].filter(
      (row) => row.direction === 'inbound' && !row.deletedAt,
    );
    return {
      suspicious: live.filter((row) => row.spamVerdict === 'suspicious').length,
      spam: live.filter((row) => row.spamVerdict === 'spam').length,
    };
  }

  async softDelete(id: string): Promise<Email> {
    return this.setDeletedAt(id, new Date());
  }

  async restore(id: string): Promise<Email> {
    return this.setDeletedAt(id, null);
  }

  private setDeletedAt(id: string, deletedAt: Date | null): Email {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Email ${id} not found`);

    const updated: Email = { ...existing, deletedAt, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async purgeDeleted(
    before?: Date,
  ): Promise<{ count: number; storageKeys: string[] }> {
    const doomed = [...this.rows.values()].filter(
      (row) => row.deletedAt && (!before || row.deletedAt < before),
    );

    const storageKeys: string[] = [];

    for (const row of doomed) {
      storageKeys.push(...this.removeWithAttachments(row));
    }

    return { count: doomed.length, storageKeys };
  }

  async purgeOne(id: string): Promise<{ storageKeys: string[] }> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Email ${id} not found`);

    return { storageKeys: this.removeWithAttachments(existing) };
  }

  /** Stands in for the `email_attachments` cascade the real schema declares. */
  private removeWithAttachments(row: Email): string[] {
    const keys = row.rawStorageKey ? [row.rawStorageKey] : [];

    for (const [id, attachment] of this.attachments) {
      if (attachment.emailId === row.id) {
        keys.push(attachment.storageKey);
        this.attachments.delete(id);
      }
    }

    this.rows.delete(row.id);
    return keys;
  }
}


/** The allow and deny lists, with the database's lower-cased uniqueness. */
export class InMemoryMailFilterRepository implements MailFilterRepository {
  readonly rows: MailFilterEntry[] = [];

  async list(): Promise<MailFilterEntry[]> {
    return [...this.rows];
  }

  async lists(): Promise<{ allow: string[]; deny: string[] }> {
    return {
      allow: this.rows.filter((row) => row.kind === 'allow').map((row) => row.pattern),
      deny: this.rows.filter((row) => row.kind === 'deny').map((row) => row.pattern),
    };
  }

  async add(data: {
    kind: MailFilterEntry['kind'];
    pattern: string;
    note: string | null;
    source?: MailFilterEntry['source'];
  }): Promise<MailFilterEntry> {
    const pattern = data.pattern.trim().toLowerCase();

    if (this.rows.some((row) => row.kind === data.kind && row.pattern === pattern)) {
      throw new ConflictError(`${data.pattern} is already on the ${data.kind} list`);
    }

    const entry: MailFilterEntry = {
      id: nextId('filter'),
      kind: data.kind,
      pattern,
      note: data.note,
      source: data.source ?? 'operator',
      createdAt: new Date(),
    };
    this.rows.push(entry);
    return entry;
  }

  async update(
    id: string,
    data: { pattern?: string; note?: string | null },
  ): Promise<MailFilterEntry> {
    const entry = this.rows.find((row) => row.id === id);
    if (!entry) throw new NotFoundError(`Filter ${id} not found`);
    return Object.assign(entry, data, { source: 'operator' as const });
  }

  async remove(id: string): Promise<void> {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index !== -1) this.rows.splice(index, 1);
  }

  async removePattern(kind: MailFilterEntry['kind'], pattern: string): Promise<void> {
    const value = pattern.trim().toLowerCase();
    const index = this.rows.findIndex((row) => row.kind === kind && row.pattern === value);
    if (index !== -1) this.rows.splice(index, 1);
  }
}

export class InMemoryThreadRepository implements ThreadRepository {
  readonly rows = new Map<string, Thread>();
  /** message id (ours or the provider's) → thread id */
  private readonly byMessageId = new Map<string, string>();

  async create(data: { subject: string | null; lastMessageAt: Date }): Promise<Thread> {
    const now = new Date();
    const thread: Thread = {
      ...data,
      id: nextId('thr'),
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(thread.id, thread);
    return thread;
  }

  async findById(id: string): Promise<Thread | null> {
    return this.rows.get(id) ?? null;
  }

  async findByMessageIds(messageIds: string[]): Promise<Thread | null> {
    for (const messageId of messageIds) {
      const threadId = this.byMessageId.get(messageId);
      if (threadId) return this.rows.get(threadId) ?? null;
    }
    return null;
  }

  /**
   * Mirrors the Neon query, which counts rows in `emails` grouped by thread.
   * The fake has no emails table to join, so the counts are recorded as
   * messages are written — see `recordMessage`.
   */
  async list(filter: {
    limit?: number;
    minMessages?: number;
  }): Promise<Paginated<ThreadListItem>> {
    const minMessages = filter.minMessages ?? 1;

    const items = [...this.rows.values()]
      .map((thread) => ({
        ...thread,
        messageCount: this.senders.get(thread.id)?.length ?? 0,
        participants: [...new Set(this.senders.get(thread.id) ?? [])],
      }))
      .filter((thread) => thread.messageCount >= minMessages)
      .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime())
      .slice(0, filter.limit ?? 50);

    return { items, nextCursor: null };
  }

  /** One entry per message written into this thread, in arrival order. */
  recordMessage(threadId: string, from: string): void {
    this.senders.set(threadId, [...(this.senders.get(threadId) ?? []), from]);
  }

  async touch(id: string, lastMessageAt: Date): Promise<void> {
    const existing = this.rows.get(id);
    if (!existing) return;

    this.rows.set(id, {
      ...existing,
      lastMessageAt: new Date(
        Math.max(existing.lastMessageAt.getTime(), lastMessageAt.getTime()),
      ),
      updatedAt: new Date(),
    });
  }

  private readonly senders = new Map<string, string[]>();

  /** Test-side stand-in for the Neon join from emails to threads. */
  index(messageIds: (string | null)[], threadId: string): void {
    for (const messageId of messageIds) {
      if (messageId) this.byMessageId.set(messageId, threadId);
    }
  }
}

export class InMemoryEventRepository implements EventRepository {
  readonly rows: MailEvent[] = [];

  async create(data: {
    emailId: string | null;
    type: MailEventType;
    metadata: Record<string, unknown>;
  }): Promise<MailEvent> {
    const event: MailEvent = { ...data, id: nextId('evt'), occurredAt: new Date() };
    this.rows.push(event);
    return event;
  }

  async findById(id: string): Promise<MailEvent | null> {
    return this.rows.find((row) => row.id === id) ?? null;
  }

  async list(filter: EventFilter): Promise<Paginated<MailEvent>> {
    const items = this.rows
      .filter((row) => !filter.emailId || row.emailId === filter.emailId)
      .filter((row) => !filter.types?.length || filter.types.includes(row.type))
      .filter(
        (row) =>
          !filter.endpointId || row.metadata.endpointId === filter.endpointId,
      )
      .filter((row) => !filter.since || row.occurredAt >= filter.since)
      .filter((row) => !filter.until || row.occurredAt <= filter.until)
      .slice(0, filter.limit ?? 50);

    return { items, nextCursor: null };
  }
}

/**
 * Endpoints, their recipients, and the address bindings between them.
 *
 * The verification challenge is reproduced faithfully — hash and expiry are
 * both part of the match — because "verified" is what stands between a typo and
 * a stranger receiving a customer's mail.
 */
export class InMemoryEndpointRepository implements EndpointRepository {
  readonly rows = new Map<string, Endpoint>();
  readonly recipients = new Map<string, EndpointEmailRecipient>();
  readonly bindings = new Set<string>();

  private readonly challenges = new Map<string, { hash: string; expiresAt: Date }>();
  private readonly webhookConfigs = new Map<string, EndpointWebhookConfig>();

  async create(data: {
    name: string;
    type: Endpoint['type'];
    enabled: boolean;
  }): Promise<Endpoint> {
    const now = new Date();
    const endpoint: Endpoint = {
      ...data,
      id: nextId('ep'),
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(endpoint.id, endpoint);
    return endpoint;
  }

  async findById(id: string): Promise<Endpoint | null> {
    return this.rows.get(id) ?? null;
  }

  async list(): Promise<Endpoint[]> {
    return [...this.rows.values()];
  }

  async update(
    id: string,
    data: { name?: string; enabled?: boolean; type?: 'email' | 'email_group' },
  ): Promise<Endpoint> {
    const existing = this.rows.get(id);
    if (!existing) throw new NotFoundError(`Endpoint ${id} not found`);

    const updated = { ...existing, ...data, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void> {
    if (!this.rows.delete(id)) throw new NotFoundError(`Endpoint ${id} not found`);
  }

  async listForAddress(addressId: string): Promise<Endpoint[]> {
    return [...this.bindings]
      .filter((key) => key.startsWith(`${addressId}:`))
      .map((key) => this.rows.get(key.split(':')[1]))
      .filter((endpoint): endpoint is Endpoint => Boolean(endpoint?.enabled));
  }

  async listBindings(): Promise<Array<{ addressId: string; endpointId: string }>> {
    return [...this.bindings].map((key) => {
      const [addressId, endpointId] = key.split(':');
      return { addressId, endpointId };
    });
  }

  async bindToAddress(addressId: string, endpointId: string): Promise<void> {
    this.bindings.add(`${addressId}:${endpointId}`);
  }

  async unbindFromAddress(addressId: string, endpointId: string): Promise<void> {
    this.bindings.delete(`${addressId}:${endpointId}`);
  }

  async getWebhookConfig(
    endpointId: string,
  ): Promise<EndpointWebhookConfig | null> {
    return this.webhookConfigs.get(endpointId) ?? null;
  }

  async setWebhookConfig(config: EndpointWebhookConfig): Promise<void> {
    this.webhookConfigs.set(config.endpointId, config);
  }

  async listRecipients(endpointId: string): Promise<EndpointEmailRecipient[]> {
    return [...this.recipients.values()].filter(
      (recipient) => recipient.endpointId === endpointId,
    );
  }

  async findRecipient(id: string): Promise<EndpointEmailRecipient | null> {
    return this.recipients.get(id) ?? null;
  }

  async addRecipient(
    endpointId: string,
    email: string,
  ): Promise<EndpointEmailRecipient> {
    const duplicate = (await this.listRecipients(endpointId)).some(
      (recipient) => recipient.email === email.toLowerCase(),
    );

    if (duplicate) {
      throw new ConflictError(`${email} is already a recipient of this endpoint`);
    }

    const recipient: EndpointEmailRecipient = {
      id: nextId('rcpt'),
      endpointId,
      email: email.toLowerCase(),
      verifiedAt: null,
      verificationExpiresAt: null,
      enabled: true,
    };

    this.recipients.set(recipient.id, recipient);
    return recipient;
  }

  async setRecipientChallenge(
    recipientId: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<void> {
    this.challenges.set(recipientId, { hash: tokenHash, expiresAt });

    const existing = this.recipients.get(recipientId);
    if (existing) {
      this.recipients.set(recipientId, {
        ...existing,
        verificationExpiresAt: expiresAt,
      });
    }
  }

  async verifyRecipientWithToken(
    recipientId: string,
    tokenHash: string,
    now: Date,
  ): Promise<EndpointEmailRecipient | null> {
    const challenge = this.challenges.get(recipientId);
    const recipient = this.recipients.get(recipientId);

    if (!challenge || !recipient) return null;
    if (challenge.hash !== tokenHash) return null;
    if (challenge.expiresAt.getTime() <= now.getTime()) return null;

    const verified = {
      ...recipient,
      verifiedAt: now,
      verificationExpiresAt: null,
    };

    this.recipients.set(recipientId, verified);
    this.challenges.delete(recipientId);
    return verified;
  }

  async markRecipientVerified(
    recipientId: string,
  ): Promise<EndpointEmailRecipient> {
    const recipient = this.recipients.get(recipientId);
    if (!recipient) throw new NotFoundError(`Recipient ${recipientId} not found`);

    const verified = {
      ...recipient,
      verifiedAt: new Date(),
      verificationExpiresAt: null,
    };
    this.recipients.set(recipientId, verified);
    return verified;
  }

  async removeRecipient(recipientId: string): Promise<void> {
    if (!this.recipients.delete(recipientId)) {
      throw new NotFoundError(`Recipient ${recipientId} not found`);
    }
  }
}

/**
 * Endpoint deliveries.
 *
 * Reproduces the one constraint the Neon implementation leans on the database
 * for — the unique index on (event, endpoint, recipient) — because that index
 * *is* how a single deliverer gets elected. A fake that let both callers insert
 * would make a concurrency test pass while the real thing double-delivers.
 */
export class InMemoryDeliveryRepository implements DeliveryRepository {
  readonly rows = new Map<string, EndpointDelivery>();

  async enqueue(data: {
    endpointId: string;
    eventId: string;
    recipientId: string | null;
  }): Promise<EnqueueResult> {
    const existing = [...this.rows.values()].find(
      (row) =>
        row.eventId === data.eventId &&
        row.endpointId === data.endpointId &&
        (row.recipientId ?? '') === (data.recipientId ?? ''),
    );

    if (existing) return { delivery: existing, created: false };

    const now = new Date();
    const delivery: EndpointDelivery = {
      ...data,
      id: nextId('dlv'),
      status: 'pending',
      attempt: 0,
      responseCode: null,
      lastError: null,
      nextAttemptAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      deliveredAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(delivery.id, delivery);
    return { delivery, created: true };
  }

  async findById(id: string): Promise<EndpointDelivery | null> {
    return this.rows.get(id) ?? null;
  }

  async listDue(now: Date, limit: number): Promise<EndpointDelivery[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          (row.status === 'pending' && row.nextAttemptAt.getTime() <= now.getTime()) ||
          (row.status === 'delivering' &&
            row.leaseExpiresAt !== null &&
            row.leaseExpiresAt.getTime() < now.getTime()),
      )
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
      .slice(0, limit);
  }

  /**
   * The same transition the Neon `UPDATE … WHERE status IN (…) RETURNING *`
   * makes, reproduced exactly: `pending`, or `delivering` with an expired
   * lease, and never `failed`. A fake that let anything be claimed would make
   * the double-delivery tests pass for the wrong reason.
   */
  async claim(
    id: string,
    leaseOwner: string,
    leaseMs: number,
  ): Promise<EndpointDelivery | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;

    const now = new Date();
    const leaseExpired =
      existing.status === 'delivering' &&
      existing.leaseExpiresAt !== null &&
      existing.leaseExpiresAt.getTime() < now.getTime();

    if (existing.status !== 'pending' && !leaseExpired) return null;

    const claimed: EndpointDelivery = {
      ...existing,
      status: 'delivering',
      leaseOwner,
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      updatedAt: now,
    };

    this.rows.set(id, claimed);
    return claimed;
  }

  async requeue(id: string): Promise<EndpointDelivery | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;
    if (existing.status !== 'failed' && existing.status !== 'pending') return null;

    const now = new Date();
    const requeued: EndpointDelivery = {
      ...existing,
      status: 'pending',
      nextAttemptAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: now,
    };

    this.rows.set(id, requeued);
    return requeued;
  }

  async markDelivered(id: string, responseCode: number | null): Promise<void> {
    const existing = this.rows.get(id);
    if (!existing) return;

    this.rows.set(id, {
      ...existing,
      status: 'delivered',
      attempt: existing.attempt + 1,
      responseCode,
      lastError: null,
      deliveredAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    });
  }

  async markFailed(
    id: string,
    responseCode: number | null,
    error: string,
    nextAttemptAt: Date | null,
  ): Promise<void> {
    const existing = this.rows.get(id);
    if (!existing) return;

    this.rows.set(id, {
      ...existing,
      status: nextAttemptAt ? 'pending' : 'failed',
      attempt: existing.attempt + 1,
      responseCode,
      lastError: error.slice(0, 2000),
      // Left untouched on a final failure; `status` is what says there is no
      // next attempt.
      nextAttemptAt: nextAttemptAt ?? existing.nextAttemptAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    });
  }

  async countFailedSince(since: Date): Promise<{ inboxes: number; webhooks: number }> {
    const failed = [...this.rows.values()].filter(
      (row) => row.status === 'failed' && row.updatedAt >= since,
    );
    const inboxes = failed.filter((row) => row.recipientId !== null).length;
    return { inboxes, webhooks: failed.length - inboxes };
  }

  async listForEvent(eventId: string): Promise<EndpointDelivery[]> {
    return [...this.rows.values()].filter((row) => row.eventId === eventId);
  }

  async listForEndpoint(
    endpointId: string,
    limit = 50,
  ): Promise<EndpointDelivery[]> {
    return [...this.rows.values()]
      .filter((row) => row.endpointId === endpointId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }
}

export class InMemoryReplyRelayRepository implements ReplyRelayRepository {
  readonly rows = new Map<string, ReplyRelay>();

  async create(
    data: Omit<ReplyRelay, 'id' | 'createdAt' | 'revokedAt'>,
  ): Promise<ReplyRelay> {
    const relay: ReplyRelay = {
      ...data,
      id: nextId('rr'),
      revokedAt: null,
      createdAt: new Date(),
    };
    this.rows.set(relay.id, relay);
    return relay;
  }

  async findByTokenHash(tokenHash: string): Promise<ReplyRelay | null> {
    return (
      [...this.rows.values()].find((relay) => relay.tokenHash === tokenHash) ?? null
    );
  }

  async revoke(id: string): Promise<void> {
    const relay = this.rows.get(id);
    if (relay) this.rows.set(id, { ...relay, revokedAt: new Date() });
  }
}

export class InMemoryReconciliationRepository
  implements ReconciliationRepository
{
  readonly runs: ReconciliationRun[] = [];
  readonly items: ReconciliationItem[] = [];

  async startRun(provider: string): Promise<ReconciliationRun> {
    const run: ReconciliationRun = {
      id: nextId('run'),
      provider,
      status: 'running',
      startedAt: new Date(),
      finishedAt: null,
      error: null,
    };

    this.runs.push(run);
    return run;
  }

  async finishRun(
    id: string,
    status: 'completed' | 'failed',
    error: string | null = null,
  ): Promise<ReconciliationRun> {
    const index = this.runs.findIndex((run) => run.id === id);
    if (index < 0) throw new NotFoundError(`Reconciliation run ${id} not found`);

    const finished: ReconciliationRun = {
      ...this.runs[index],
      status,
      error,
      finishedAt: new Date(),
    };

    this.runs[index] = finished;
    return finished;
  }

  async addItem(data: {
    runId: string;
    resourceType: string;
    resourceId: string;
    status: ReconciliationItemStatus;
    detail: Record<string, unknown>;
  }): Promise<ReconciliationItem> {
    const item: ReconciliationItem = {
      ...data,
      id: nextId('item'),
      createdAt: new Date(),
    };

    this.items.push(item);
    return item;
  }

  async latestRun(): Promise<ReconciliationRun | null> {
    return this.runs.at(-1) ?? null;
  }

  async listRuns(limit = 20): Promise<ReconciliationRun[]> {
    return [...this.runs].reverse().slice(0, limit);
  }

  async listItems(runId: string): Promise<ReconciliationItem[]> {
    return this.items.filter((item) => item.runId === runId);
  }
}

/** Storage that keeps bytes in a Map, so a test can assert on what was stored. */
export class InMemoryStorage implements Storage {
  readonly id = 'local' as const;
  readonly objects = new Map<string, Buffer>();

  async put(key: string, body: Buffer): Promise<{ key: string; sizeBytes: number }> {
    this.objects.set(key, body);
    return { key, sizeBytes: body.byteLength };
  }

  async get(key: string): Promise<Buffer> {
    const value = this.objects.get(key);
    if (!value) throw new NotFoundError(`No stored object at ${key}`);
    return value;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async presignedUrl(): Promise<null> {
    return null;
  }
}
