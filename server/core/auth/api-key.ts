import 'server-only';

import { and, eq, isNull, or, gt } from 'drizzle-orm';

import { AuthError } from '@/server/core/errors';
import { randomToken, sha256Hex } from '@/server/core/crypto';
import { db } from '@/server/db/client';
import { apiKeys } from '@/server/db/schema';

const KEY_PREFIX = 'mp_live_';
const DISPLAY_PREFIX_LENGTH = KEY_PREFIX.length + 6;

/** What `generateApiKey` can produce. Anything else is refused unread. */
const KEY_SHAPE = /^mp_live_[A-Za-z0-9_-]{32}$/;

/**
 * Keys recently looked up and not found.
 *
 * Rate limiting is per caller, and a bad key has no caller yet, so each attempt
 * used to cost a query: a product left running with a revoked key would keep
 * the database awake all day. A key that failed once will fail again, and a new
 * key can never collide with one of these.
 */
const REJECTED_TTL_MS = 60_000;
const REJECTED_MAX = 1_000;
const rejected = new Map<string, number>();

function recentlyRejected(hash: string): boolean {
  const until = rejected.get(hash);
  if (until === undefined) return false;
  if (until > Date.now()) return true;

  rejected.delete(hash);
  return false;
}

function rememberRejected(hash: string): void {
  // Oldest out first, so a flood of invented keys cannot grow this.
  if (rejected.size >= REJECTED_MAX) {
    rejected.delete(rejected.keys().next().value!);
  }
  rejected.set(hash, Date.now() + REJECTED_TTL_MS);
}

export interface ApiKeyIdentity {
  id: string;
  name: string;
  /** Which workspace this key acts inside. Every scoped read derives from it. */
  tenantId: string;
}

export interface IssuedApiKey {
  id: string;
  name: string;
  /** Shown exactly once. Never stored, never recoverable. */
  plaintext: string;
  keyPrefix: string;
}

export function generateApiKey(): { plaintext: string; hash: string; prefix: string } {
  const plaintext = `${KEY_PREFIX}${randomToken(24)}`;

  return {
    plaintext,
    // SHA-256 rather than a password hash on purpose: the key is 24 bytes of
    // CSPRNG output, so there is no low-entropy guess to slow down, and this
    // lookup runs on every API request.
    hash: sha256Hex(plaintext),
    prefix: plaintext.slice(0, DISPLAY_PREFIX_LENGTH),
  };
}

/**
 * Resolves a bearer token to an API key identity, or throws `AuthError`.
 *
 * The lookup is by hash, so a stolen database gives an attacker nothing usable.
 */
export async function resolveApiKey(
  authorizationHeader: string | null,
): Promise<ApiKeyIdentity> {
  const token = parseBearer(authorizationHeader);
  if (!token) throw new AuthError('Missing API key');

  const hash = sha256Hex(token);
  if (!KEY_SHAPE.test(token) || recentlyRejected(hash)) {
    throw new AuthError('Invalid API key');
  }

  const now = new Date();

  const [row] = await db
    .select({ id: apiKeys.id, name: apiKeys.name, tenantId: apiKeys.tenantId })
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.keyHash, hash),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
      ),
    )
    .limit(1);

  if (!row) {
    rememberRejected(hash);
    throw new AuthError('Invalid API key');
  }

  // Fire-and-forget: last-used tracking must never fail or slow a request.
  void db
    .update(apiKeys)
    .set({ lastUsedAt: now })
    .where(eq(apiKeys.id, row.id))
    .catch((error: unknown) => {
      console.error('Failed to record API key usage', error);
    });

  return row;
}

function parseBearer(header: string | null): string | null {
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!value || scheme.toLowerCase() !== 'bearer') return null;
  return value.trim() || null;
}
