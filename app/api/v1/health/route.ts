import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';

import { dbRead } from '@/server/db/client';
import { pendingMigrationCount } from '@/server/db/migration-state';

/**
 * Liveness, a real database round trip, and whether the schema matches the code.
 *
 * Unauthenticated on purpose — a health check that needs a credential cannot
 * tell you the deployment is broken when the credential is what broke. It
 * reports no version, no configuration, and no error detail; `schema` is a
 * one-word verdict for the same reason.
 *
 * The schema check exists because deploying code and migrating a database are
 * two separate acts, and nothing enforces their order. A deployment running
 * ahead of its database half-works — queries that name a new column fail while
 * everything else carries on — so the symptom is one broken page and a stack
 * trace stripped by the production build. That is worth one query per health
 * check to make legible.
 *
 * The answer is reused for ten seconds. It is the one route that queries the
 * database for anybody who asks, and that must not be a way to keep it busy.
 */
const REUSE_MS = 10_000;
let latest: { at: number; report: Promise<HealthReport> } | null = null;

interface HealthReport {
  body: Record<string, string | number>;
  status: number;
}

export async function GET() {
  if (!latest || Date.now() - latest.at > REUSE_MS) {
    latest = { at: Date.now(), report: probe() };
  }

  const { body, status } = await latest.report;
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function probe(): Promise<HealthReport> {
  const startedAt = Date.now();

  try {
    await dbRead.execute(sql`SELECT 1`);
  } catch (error) {
    console.error('Health check failed to reach the database', error);

    return {
      body: { status: 'degraded', database: 'unreachable' },
      status: 503,
    };
  }

  const pending = await pendingMigrationCount();

  if (pending === null) {
    // We reached the database but could not read its migration state. Say so
    // rather than reporting `ok`: "we could not tell" is not "fine".
    return report('ok', 'unknown', 200);
  }

  return pending > 0 ? report('degraded', 'behind', 503) : report('ok', 'ok', 200);

  function report(status: string, schema: string, code: number): HealthReport {
    return {
      body: { status, database: 'ok', schema, latencyMs: Date.now() - startedAt },
      status: code,
    };
  }
}
