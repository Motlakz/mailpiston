import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '@/server/db/schema';

/**
 * The real repositories against a real Postgres, in process.
 *
 * Everything else in the suite runs on in-memory fakes, which cannot notice a
 * query that forgets its tenant, a constraint that fires on delete, or a
 * migration that does not apply. This builds the schema from the migrations we
 * ship and then acts as one workspace holding another's ids.
 */
const client = new PGlite();
const db = drizzle({ client, schema });

vi.mock('@/server/db/client', () => ({ db, dbRead: db, pool: client, schema }));

const { repositoriesFor } = await import('@/server/repositories');
const { tenantForDomain, tenantIdsWithDueDeliveries } = await import(
  '@/server/core/tenancy/resolve'
);
const { resolveInboundWebhookKeys, setDomainWebhookKey } = await import(
  '@/server/mail/domains/webhook-keys'
);

const { loadAttention } = await import('@/server/mail/alerts/attention');
const { env } = await import('@/server/core/config');

const mine = repositoriesFor('ten_mine');
const theirs = repositoriesFor('ten_theirs');

async function workspace(repositories: typeof mine, domainName: string) {
  const domain = await repositories.domains.create({
    name: domainName,
    providerDomainId: domainName,
    status: 'verified',
    dnsRecords: [],
  });
  const address = await repositories.addresses.create({
    domainId: domain.id,
    localPart: 'support',
    providerAliasId: null,
    canSend: false,
    enabled: true,
  });
  const endpoint = await repositories.endpoints.create({
    name: 'Inbox',
    type: 'email_group',
    enabled: true,
  });
  return { domain, address, endpoint };
}

let my: Awaited<ReturnType<typeof workspace>>;
let their: Awaited<ReturnType<typeof workspace>>;

beforeAll(async () => {
  await migrate(db, { migrationsFolder: './server/db/migrations' });
  await db.insert(schema.tenants).values([
    { id: 'ten_mine', name: 'Mine', slug: 'mine' },
    { id: 'ten_theirs', name: 'Theirs', slug: 'theirs' },
  ]);
  my = await workspace(mine, 'mine.test');
  their = await workspace(theirs, 'theirs.test');
}, 60_000);

afterAll(() => client.close());

async function received(repositories: typeof mine, addressId: string, id: string) {
  const captured = await repositories.emails.createInbound({
    email: {
      id: `em_${id}`,
      fingerprint: `fp_${id}`,
      threadId: null,
      addressId,
      providerMessageId: null,
      messageId: null,
      direction: 'inbound',
      status: 'received',
      from: 'customer@example.com',
      to: [],
      cc: [],
      subject: null,
      text: 'hello',
      html: null,
      inReplyTo: null,
      references: [],
      rawStorageKey: null,
      receivedAt: new Date(),
      sentAt: null,
    },
    attachments: [],
    thread: { subject: null },
    eventMetadata: {},
  });
  if (captured.duplicate) throw new Error('fixture was already stored');
  return captured;
}

describe('migrations', () => {
  it('all apply, in order, to an empty database', async () => {
    const journal = JSON.parse(
      readFileSync(join('server/db/migrations/meta/_journal.json'), 'utf8'),
    );
    const { rows } = await client.query<{ applied: number }>(
      'select count(*)::int as applied from drizzle.__drizzle_migrations',
    );
    expect(rows[0].applied).toBe(journal.entries.length);
  });
});

describe('one workspace holding another one’s ids', () => {
  it('cannot read, verify or remove their inboxes', async () => {
    const inbox = await theirs.endpoints.addRecipient(their.endpoint.id, 'boss@example.com');

    expect(await mine.endpoints.listRecipients(their.endpoint.id)).toEqual([]);
    expect(await mine.endpoints.findRecipient(inbox.id)).toBeNull();
    await expect(mine.endpoints.markRecipientVerified(inbox.id)).rejects.toThrow(/not found/);
    await expect(mine.endpoints.removeRecipient(inbox.id)).rejects.toThrow(/not found/);

    await mine.endpoints.setRecipientChallenge(inbox.id, 'hash', new Date(Date.now() + 60_000));
    expect(await theirs.endpoints.verifyRecipientWithToken(inbox.id, 'hash', new Date())).toBeNull();

    expect(await theirs.endpoints.findRecipient(inbox.id)).toMatchObject({ verifiedAt: null });
  });

  it('cannot add an inbox to their endpoint', async () => {
    await expect(
      mine.endpoints.addRecipient(their.endpoint.id, 'attacker@example.com'),
    ).rejects.toThrow(/not found/);
  });

  it('cannot connect or disconnect their addresses', async () => {
    await theirs.endpoints.bindToAddress(their.address.id, their.endpoint.id);
    await mine.endpoints.unbindFromAddress(their.address.id, their.endpoint.id);
    expect(await theirs.endpoints.listBindings()).toHaveLength(1);

    await expect(
      mine.endpoints.bindToAddress(their.address.id, my.endpoint.id),
    ).rejects.toThrow(/not found/);
  });

  it('cannot read or replace their webhook secret', async () => {
    const config = {
      endpointId: their.endpoint.id,
      url: 'https://theirs.test/hook',
      secretCiphertext: 'theirs',
    };
    await theirs.endpoints.setWebhookConfig(config);

    expect(await mine.endpoints.getWebhookConfig(their.endpoint.id)).toBeNull();
    await expect(
      mine.endpoints.setWebhookConfig({ ...config, secretCiphertext: 'mine' }),
    ).rejects.toThrow(/not found/);
    expect(await theirs.endpoints.getWebhookConfig(their.endpoint.id)).toEqual(config);
  });

  it('cannot vouch for mail sent to them', async () => {
    await setDomainWebhookKey(my.domain.id, 'a-key-i-chose');
    await setDomainWebhookKey(their.domain.id, 'a-key-they-chose');

    expect(await resolveInboundWebhookKeys({ tenantId: 'ten_theirs' })).toEqual([
      'a-key-they-chose',
    ]);
    expect(await resolveInboundWebhookKeys()).toHaveLength(2);
  });

  it('cannot take over a domain by adding its name', async () => {
    await mine.domains.create({
      name: 'later.test',
      providerDomainId: null,
      status: 'pending',
      dnsRecords: [],
    });
    await theirs.domains.create({
      name: 'later.test',
      providerDomainId: 'later.test',
      status: 'verified',
      dnsRecords: [],
    });

    expect(await tenantForDomain('Later.test')).toBe('ten_theirs');
  });
});

describe('deliveries to inboxes', () => {
  it('holds an endpoint to its recipient limit when additions race', async () => {
    const endpoint = await mine.endpoints.create({ name: 'One', type: 'email', enabled: true });
    const added = await Promise.allSettled(
      ['a@example.com', 'b@example.com', 'c@example.com'].map((email) =>
        mine.endpoints.addRecipient(endpoint.id, email, 1),
      ),
    );

    expect(added.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await mine.endpoints.listRecipients(endpoint.id)).toHaveLength(1);
  });

  it('can remove every inbox that received the same message', async () => {
    const { event } = await received(mine, my.address.id, 'shared');
    const inboxes = [
      await mine.endpoints.addRecipient(my.endpoint.id, 'one@example.com'),
      await mine.endpoints.addRecipient(my.endpoint.id, 'two@example.com'),
    ];
    for (const inbox of inboxes) {
      await mine.deliveries.enqueue({
        endpointId: my.endpoint.id,
        eventId: event.id,
        recipientId: inbox.id,
      });
    }

    for (const inbox of inboxes) await mine.endpoints.removeRecipient(inbox.id);
    expect(await mine.deliveries.listForEvent(event.id)).toEqual([]);
  });

  it('can delete an endpoint that has a delivery history', async () => {
    const { event } = await received(mine, my.address.id, 'history');
    const endpoint = await mine.endpoints.create({ name: 'Old', type: 'email_group', enabled: true });
    for (const email of ['one@example.com', 'two@example.com']) {
      const inbox = await mine.endpoints.addRecipient(endpoint.id, email);
      await mine.deliveries.enqueue({
        endpointId: endpoint.id,
        eventId: event.id,
        recipientId: inbox.id,
      });
    }

    await mine.endpoints.delete(endpoint.id);
    expect(await mine.endpoints.findById(endpoint.id)).toBeNull();
  });

  it('counts what gave up, and finds what is due', async () => {
    const { event } = await received(mine, my.address.id, 'counted');
    const inbox = await mine.endpoints.addRecipient(my.endpoint.id, 'counted@example.com');
    const to = { endpointId: my.endpoint.id, eventId: event.id };
    const copy = await mine.deliveries.enqueue({ ...to, recipientId: inbox.id });
    const hook = await mine.deliveries.enqueue({ ...to, recipientId: null });

    expect(await tenantIdsWithDueDeliveries(new Date(Date.now() + 1_000))).toEqual(['ten_mine']);

    await mine.deliveries.markFailed(copy.delivery.id, null, 'no', null);
    await mine.deliveries.markFailed(hook.delivery.id, 500, 'no', null);

    const hourAgo = new Date(Date.now() - 3_600_000);
    expect(await mine.deliveries.countFailedSince(hourAgo)).toEqual({ inboxes: 1, webhooks: 1 });
    expect(await theirs.deliveries.countFailedSince(hourAgo)).toEqual({ inboxes: 0, webhooks: 0 });
  });
});

describe('the attention list', () => {
  it('reads the live counters of its own workspace', async () => {
    await db.insert(schema.rateLimits).values({
      actorKey: 'provider:ten_mine',
      endpoint: '/egress/all',
      windowStartedAt: new Date(),
      requestCount: env.OUTBOUND_DAILY_SEND_LIMIT,
    });

    const ids = async (tenantId: string, repositories: typeof mine) =>
      (await loadAttention(tenantId, repositories)).map((item) => item.id);

    expect(await ids('ten_mine', mine)).toContain('sends-day');
    expect(await ids('ten_theirs', theirs)).not.toContain('sends-day');
  });
});

describe('a stored message', () => {
  it('is a duplicate the second time, not an error', async () => {
    await received(mine, my.address.id, 'twice');

    await expect(received(mine, my.address.id, 'twice')).rejects.toThrow(
      'fixture was already stored',
    );
  });

  it('is a conflict, not a crash, for an inbox added twice', async () => {
    await mine.endpoints.addRecipient(my.endpoint.id, 'twice@example.com');
    await expect(
      mine.endpoints.addRecipient(my.endpoint.id, 'Twice@example.com'),
    ).rejects.toThrow(/already a recipient/);
  });

  it('is found again by its fingerprint, only by its owner', async () => {
    const { email, event } = await received(mine, my.address.id, 'again');

    expect(await mine.emails.findCaptured('fp_again')).toMatchObject({
      email: { id: email.id },
      event: { id: event.id },
    });
    expect(await theirs.emails.findCaptured('fp_again')).toBeNull();
  });
});
