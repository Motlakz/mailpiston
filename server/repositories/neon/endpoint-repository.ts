import 'server-only';

import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';

import { ConflictError, NotFoundError } from '@/server/core/errors';
import { newId } from '@/server/core/ids';
import type {
  Endpoint,
  EndpointEmailRecipient,
  EndpointWebhookConfig,
} from '@/server/core/types';
import { db } from '@/server/db/client';
import {
  addressEndpoints,
  addresses,
  endpointDeliveries,
  endpointEmailRecipients,
  endpointWebhookConfigs,
  endpoints,
} from '@/server/db/schema';
import type { EndpointRepository } from '@/server/repositories/types';

import { isUniqueViolation } from './domain-repository';

type EndpointRow = typeof endpoints.$inferSelect;
type RecipientRow = typeof endpointEmailRecipients.$inferSelect;

export class NeonEndpointRepository implements EndpointRepository {
  /**
   * Scoped to one tenant. Child tables — webhook configs, recipients, the
   * address binding — carry no tenant column of their own, so every statement
   * on one filters through `ownEndpoints()`. Relying on callers to have
   * checked the parent first is not enough: a recipient id taken from a URL
   * reaches these methods with no endpoint lookup in between.
   */
  constructor(private readonly tenantId: string) {}

  /** The ids of this tenant's endpoints, as a subquery. */
  private ownEndpoints() {
    return db
      .select({ id: endpoints.id })
      .from(endpoints)
      .where(eq(endpoints.tenantId, this.tenantId));
  }

  async create(data: {
    name: string;
    type: Endpoint['type'];
    enabled: boolean;
  }): Promise<Endpoint> {
    const [row] = await db
      .insert(endpoints)
      .values({ id: newId('endpoint'), tenantId: this.tenantId, ...data })
      .returning();

    return toEndpoint(row);
  }

  async findById(id: string): Promise<Endpoint | null> {
    const [row] = await db
      .select()
      .from(endpoints)
      .where(and(eq(endpoints.tenantId, this.tenantId), eq(endpoints.id, id)))
      .limit(1);

    return row ? toEndpoint(row) : null;
  }

  async list(): Promise<Endpoint[]> {
    const rows = await db
      .select()
      .from(endpoints)
      .where(eq(endpoints.tenantId, this.tenantId))
      .orderBy(asc(endpoints.name));
    return rows.map(toEndpoint);
  }

  async update(
    id: string,
    data: { name?: string; enabled?: boolean; type?: 'email' | 'email_group' },
  ): Promise<Endpoint> {
    const [row] = await db
      .update(endpoints)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(endpoints.tenantId, this.tenantId), eq(endpoints.id, id)))
      .returning();

    if (!row) throw new NotFoundError(`Endpoint ${id} not found`);
    return toEndpoint(row);
  }

  /** The delivery log goes first; see `removeRecipient` for why. */
  async delete(id: string): Promise<void> {
    await db.transaction(async (tx) => {
      await tx
        .delete(endpointDeliveries)
        .where(
          and(
            eq(endpointDeliveries.tenantId, this.tenantId),
            eq(endpointDeliveries.endpointId, id),
          ),
        );

      const deleted = await tx
        .delete(endpoints)
        .where(and(eq(endpoints.tenantId, this.tenantId), eq(endpoints.id, id)))
        .returning({ id: endpoints.id });

      if (deleted.length === 0) throw new NotFoundError(`Endpoint ${id} not found`);
    });
  }

  /**
   * Fan-out lookup. Disabled endpoints are filtered here rather than at the
   * call site: "enabled" is the whole point of the flag, and a caller that
   * forgets the check delivers mail the operator switched off.
   */
  async listForAddress(addressId: string): Promise<Endpoint[]> {
    const rows = await db
      .select({ endpoint: endpoints })
      .from(addressEndpoints)
      .innerJoin(endpoints, eq(addressEndpoints.endpointId, endpoints.id))
      .where(
        and(
          eq(endpoints.tenantId, this.tenantId),
          eq(addressEndpoints.addressId, addressId),
          eq(endpoints.enabled, true),
        ),
      )
      .orderBy(asc(endpoints.name));

    return rows.map((row) => toEndpoint(row.endpoint));
  }

  async listBindings(): Promise<Array<{ addressId: string; endpointId: string }>> {
    return db
      .select({
        addressId: addressEndpoints.addressId,
        endpointId: addressEndpoints.endpointId,
      })
      .from(addressEndpoints)
      .innerJoin(endpoints, eq(addressEndpoints.endpointId, endpoints.id))
      .where(eq(endpoints.tenantId, this.tenantId));
  }

  async bindToAddress(addressId: string, endpointId: string): Promise<void> {
    const [owned] = await db
      .select({ id: endpoints.id })
      .from(endpoints)
      .innerJoin(addresses, eq(addresses.tenantId, endpoints.tenantId))
      .where(
        and(
          eq(endpoints.tenantId, this.tenantId),
          eq(endpoints.id, endpointId),
          eq(addresses.id, addressId),
        ),
      )
      .limit(1);
    if (!owned) throw new NotFoundError(`Endpoint ${endpointId} not found`);

    await db
      .insert(addressEndpoints)
      .values({ addressId, endpointId })
      // Binding twice is the same fact, not an error.
      .onConflictDoNothing();
  }

  async unbindFromAddress(addressId: string, endpointId: string): Promise<void> {
    await db
      .delete(addressEndpoints)
      .where(
        and(
          eq(addressEndpoints.addressId, addressId),
          eq(addressEndpoints.endpointId, endpointId),
          inArray(addressEndpoints.endpointId, this.ownEndpoints()),
        ),
      );
  }

  async getWebhookConfig(
    endpointId: string,
  ): Promise<EndpointWebhookConfig | null> {
    const [row] = await db
      .select()
      .from(endpointWebhookConfigs)
      .where(
        and(
          eq(endpointWebhookConfigs.endpointId, endpointId),
          inArray(endpointWebhookConfigs.endpointId, this.ownEndpoints()),
        ),
      )
      .limit(1);

    return row ?? null;
  }

  async setWebhookConfig(config: EndpointWebhookConfig): Promise<void> {
    if (!(await this.findById(config.endpointId))) {
      throw new NotFoundError(`Endpoint ${config.endpointId} not found`);
    }

    await db
      .insert(endpointWebhookConfigs)
      .values(config)
      .onConflictDoUpdate({
        target: endpointWebhookConfigs.endpointId,
        set: { url: config.url, secretCiphertext: config.secretCiphertext },
      });
  }

  async listRecipients(endpointId: string): Promise<EndpointEmailRecipient[]> {
    const rows = await db
      .select()
      .from(endpointEmailRecipients)
      .where(
        and(
          eq(endpointEmailRecipients.endpointId, endpointId),
          inArray(endpointEmailRecipients.endpointId, this.ownEndpoints()),
        ),
      )
      .orderBy(asc(endpointEmailRecipients.createdAt));

    return rows.map(toRecipient);
  }

  async findRecipient(id: string): Promise<EndpointEmailRecipient | null> {
    const [row] = await db
      .select()
      .from(endpointEmailRecipients)
      .where(this.ownRecipient(id))
      .limit(1);

    return row ? toRecipient(row) : null;
  }

  /**
   * Counted and inserted under a lock on the endpoint row, so two additions at
   * the same moment cannot both read "24 of 25" and leave 26.
   */
  async addRecipient(
    endpointId: string,
    email: string,
    limit?: number,
  ): Promise<EndpointEmailRecipient> {
    try {
      return await db.transaction(async (tx) => {
        const [endpoint] = await tx
          .select({ id: endpoints.id })
          .from(endpoints)
          .where(
            and(eq(endpoints.tenantId, this.tenantId), eq(endpoints.id, endpointId)),
          )
          .for('update');
        if (!endpoint) throw new NotFoundError(`Endpoint ${endpointId} not found`);

        const [existing] = await tx
          .select({ total: count() })
          .from(endpointEmailRecipients)
          .where(eq(endpointEmailRecipients.endpointId, endpoint.id));

        if (limit !== undefined && existing.total >= limit) {
          throw new ConflictError(
            `This endpoint can hold at most ${limit} ${limit === 1 ? 'mailbox' : 'mailboxes'}.`,
          );
        }

        const [row] = await tx
          .insert(endpointEmailRecipients)
          .values({
            id: newId('recipient'),
            endpointId: endpoint.id,
            email: email.toLowerCase(),
          })
          .returning();

        return toRecipient(row);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(`${email} is already a recipient of this endpoint`);
      }
      throw error;
    }
  }

  /** Issues a challenge: the token is hashed here and never stored in clear. */
  async setRecipientChallenge(
    recipientId: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<void> {
    await db
      .update(endpointEmailRecipients)
      .set({ verificationTokenHash: tokenHash, verificationExpiresAt: expiresAt })
      .where(this.ownRecipient(recipientId));
  }

  /**
   * Consumes the challenge and marks the recipient verified.
   *
   * The token hash and expiry are part of the `WHERE`, so a stale or wrong
   * token updates nothing and the caller sees a plain "no" — there is no branch
   * that could verify a recipient on a failed comparison.
   */
  async verifyRecipientWithToken(
    recipientId: string,
    tokenHash: string,
    now: Date,
  ): Promise<EndpointEmailRecipient | null> {
    const [row] = await db
      .update(endpointEmailRecipients)
      .set({
        verifiedAt: now,
        verificationTokenHash: null,
        verificationExpiresAt: null,
      })
      .where(
        and(
          this.ownRecipient(recipientId),
          eq(endpointEmailRecipients.verificationTokenHash, tokenHash),
          sql`${endpointEmailRecipients.verificationExpiresAt} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning();

    return row ? toRecipient(row) : null;
  }

  async markRecipientVerified(
    recipientId: string,
  ): Promise<EndpointEmailRecipient> {
    const [row] = await db
      .update(endpointEmailRecipients)
      .set({
        verifiedAt: new Date(),
        verificationTokenHash: null,
        verificationExpiresAt: null,
      })
      .where(this.ownRecipient(recipientId))
      .returning();

    if (!row) throw new NotFoundError(`Recipient ${recipientId} not found`);
    return toRecipient(row);
  }

  /**
   * The recipient's deliveries are removed with it, explicitly.
   *
   * The foreign key would set their `recipient_id` to null instead, and the
   * unique index reads null as one shared value: once two inboxes had received
   * the same message, removing the second would violate it and fail.
   */
  async removeRecipient(recipientId: string): Promise<void> {
    await db.transaction(async (tx) => {
      await tx
        .delete(endpointDeliveries)
        .where(
          and(
            eq(endpointDeliveries.tenantId, this.tenantId),
            eq(endpointDeliveries.recipientId, recipientId),
          ),
        );

      const deleted = await tx
        .delete(endpointEmailRecipients)
        .where(this.ownRecipient(recipientId))
        .returning({ id: endpointEmailRecipients.id });

      if (deleted.length === 0) {
        throw new NotFoundError(`Recipient ${recipientId} not found`);
      }
    });
  }

  private ownRecipient(recipientId: string) {
    return and(
      eq(endpointEmailRecipients.id, recipientId),
      inArray(endpointEmailRecipients.endpointId, this.ownEndpoints()),
    );
  }
}

function toEndpoint(row: EndpointRow): Endpoint {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRecipient(row: RecipientRow): EndpointEmailRecipient {
  return {
    id: row.id,
    endpointId: row.endpointId,
    email: row.email,
    verifiedAt: row.verifiedAt,
    verificationExpiresAt: row.verificationExpiresAt,
    enabled: row.enabled,
  };
}
