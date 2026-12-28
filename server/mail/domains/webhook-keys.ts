import 'server-only';

import { eq } from 'drizzle-orm';

import type { ProviderKeyScope } from '@/server/providers/types';

import { env } from '@/server/core/config';
import { decryptSecret, encryptSecret } from '@/server/core/crypto';
import { db } from '@/server/db/client';
import { domainWebhookKeys, domains } from '@/server/db/schema';

/**
 * Per-domain inbound webhook keys.
 *
 * Forward Email issues one webhook key per domain, so a deployment serving
 * several domains holds several keys and the single `FORWARD_EMAIL_WEBHOOK_KEY`
 * environment variable cannot verify all of them.
 *
 * That variable is kept as a fallback rather than removed. A single-domain
 * setup — which is every setup on its first day — keeps working untouched, and
 * an operator who has not yet stored a key per domain is not locked out of
 * their own ingress by an upgrade.
 */
const CACHE_TTL_MS = 60_000;

let cache: {
  keys: ReadonlyArray<{ tenantId: string; key: string }>;
  expiresAt: number;
} | null = null;

/**
 * Every key an inbound request may have been signed with.
 *
 * Cached for a minute because this runs *before* authentication: without a
 * cache, an unauthenticated caller could drive one database query per request
 * simply by POSTing garbage at the ingress. A minute is short enough that a
 * rotated key takes effect on its own, and `invalidateWebhookKeyCache` makes it
 * immediate for the operator who just changed it.
 *
 * With a `tenantId`, only that workspace's keys. A key is text its owner
 * chose, so matching *some* stored key proves the sender is *a* customer, not
 * that the mail is for the workspace it names. See `ProviderKeyScope`.
 */
export async function resolveInboundWebhookKeys(
  scope: ProviderKeyScope = {},
): Promise<readonly string[]> {
  const stored = await storedKeys();
  const fallback = env.FORWARD_EMAIL_WEBHOOK_KEY;

  return Array.from(
    new Set([
      ...stored
        .filter((row) => !scope.tenantId || row.tenantId === scope.tenantId)
        .map((row) => row.key),
      // Set by whoever runs the deployment, never by a workspace.
      ...(fallback ? [fallback] : []),
    ]),
  );
}

async function storedKeys() {
  const now = Date.now();
  if (cache && cache.expiresAt > now) return cache.keys;

  const rows = await db
    .select({
      tenantId: domains.tenantId,
      keyCiphertext: domainWebhookKeys.keyCiphertext,
    })
    .from(domainWebhookKeys)
    .innerJoin(domains, eq(domainWebhookKeys.domainId, domains.id));

  const keys = rows.flatMap((row) => {
    try {
      return [{ tenantId: row.tenantId, key: decryptSecret(row.keyCiphertext) }];
    } catch (error) {
      // A key that will not decrypt means SECRET_ENCRYPTION_KEY changed under
      // it. Skip it loudly rather than throwing: one unreadable key must not
      // take down ingress for every other domain.
      console.error('[webhook-keys] stored key failed to decrypt', error);
      return [];
    }
  });

  cache = { keys, expiresAt: now + CACHE_TTL_MS };
  return keys;
}

export function invalidateWebhookKeyCache(): void {
  cache = null;
}

/** Stores (or replaces) the webhook key for one domain. */
export async function setDomainWebhookKey(
  domainId: string,
  webhookKey: string,
): Promise<void> {
  const keyCiphertext = encryptSecret(webhookKey);

  await db
    .insert(domainWebhookKeys)
    .values({ domainId, keyCiphertext })
    .onConflictDoUpdate({
      target: domainWebhookKeys.domainId,
      set: { keyCiphertext, updatedAt: new Date() },
    });

  invalidateWebhookKeyCache();
}

export async function deleteDomainWebhookKey(domainId: string): Promise<void> {
  await db
    .delete(domainWebhookKeys)
    .where(eq(domainWebhookKeys.domainId, domainId));

  invalidateWebhookKeyCache();
}

/**
 * Which domains have a key stored, and whether it can still be read — never
 * the keys themselves.
 *
 * `readable` is the reason this decrypts at all. A stored key that no longer
 * decrypts is skipped by the resolver so that one bad key cannot take ingress
 * down for every other domain, which is correct — but it means the failure is
 * otherwise completely silent: the row still exists, the page would still say
 * "stored", and the only symptom is that mail for that domain stops arriving
 * with a 401 the operator never sees.
 *
 * That is exactly what an encryption-key rotation produces if the re-encryption
 * pass is skipped, so the one screen an operator checks after rotating has to
 * be able to say so.
 *
 * The plaintext is discarded immediately. Nothing in the UI ever needs it back;
 * a getter that returned it would exist only to be misused.
 */
export async function listDomainsWithWebhookKeys(tenantId: string): Promise<
  Array<{
    domainId: string;
    domainName: string;
    updatedAt: Date;
    readable: boolean;
  }>
> {
  const rows = await db
    .select({
      domainId: domainWebhookKeys.domainId,
      domainName: domains.name,
      updatedAt: domainWebhookKeys.updatedAt,
      keyCiphertext: domainWebhookKeys.keyCiphertext,
    })
    .from(domainWebhookKeys)
    .innerJoin(domains, eq(domainWebhookKeys.domainId, domains.id))
    .where(eq(domains.tenantId, tenantId));

  return rows.map(({ keyCiphertext, ...row }) => ({
    ...row,
    readable: isReadable(keyCiphertext),
  }));
}

function isReadable(ciphertext: string): boolean {
  try {
    decryptSecret(ciphertext);
    return true;
  } catch {
    return false;
  }
}
