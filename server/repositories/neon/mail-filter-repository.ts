import 'server-only';

import { and, asc, eq } from 'drizzle-orm';

import { ConflictError, NotFoundError } from '@/server/core/errors';
import { newId } from '@/server/core/ids';
import type { MailFilterEntry } from '@/server/core/types';
import { db } from '@/server/db/client';
import { mailFilterEntries } from '@/server/db/schema';
import type { MailFilterRepository } from '@/server/repositories/types';

import { isUniqueViolation } from './domain-repository';

export class NeonMailFilterRepository implements MailFilterRepository {
  constructor(private readonly tenantId: string) {}

  async list(): Promise<MailFilterEntry[]> {
    const rows = await db
      .select()
      .from(mailFilterEntries)
      .where(eq(mailFilterEntries.tenantId, this.tenantId))
      .orderBy(asc(mailFilterEntries.kind), asc(mailFilterEntries.pattern));

    return rows.map(toEntry);
  }

  /**
   * Both lists in one round trip, in the shape the classifier takes.
   *
   * Read on every inbound delivery, which is why it is one query returning two
   * arrays of strings rather than the full rows: the classifier only ever
   * compares patterns, and the notes and timestamps are for the settings screen.
   */
  async lists(): Promise<{ allow: string[]; deny: string[] }> {
    const rows = await db
      .select({
        kind: mailFilterEntries.kind,
        pattern: mailFilterEntries.pattern,
      })
      .from(mailFilterEntries)
      .where(eq(mailFilterEntries.tenantId, this.tenantId));

    return {
      allow: rows.filter((row) => row.kind === 'allow').map((row) => row.pattern),
      deny: rows.filter((row) => row.kind === 'deny').map((row) => row.pattern),
    };
  }

  async add(data: {
    kind: MailFilterEntry['kind'];
    pattern: string;
    note: string | null;
    source?: MailFilterEntry['source'];
  }): Promise<MailFilterEntry> {
    try {
      const [row] = await db
        .insert(mailFilterEntries)
        .values({
          id: newId('filter'),
          tenantId: this.tenantId,
          kind: data.kind,
          // Lower-cased on the way in so the unique index and the classifier's
          // comparison agree without either having to remember.
          pattern: data.pattern.trim().toLowerCase(),
          note: data.note,
          source: data.source ?? 'operator',
        })
        .returning();

      return toEntry(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          `${data.pattern} is already on the ${data.kind} list`,
        );
      }
      throw error;
    }
  }

  async update(
    id: string,
    data: { pattern?: string; note?: string | null },
  ): Promise<MailFilterEntry> {
    try {
      const [row] = await db
        .update(mailFilterEntries)
        // An edited entry is somebody's decision now, whoever first made it.
        .set({ ...data, source: 'operator' })
        .where(
          and(
            eq(mailFilterEntries.tenantId, this.tenantId),
            eq(mailFilterEntries.id, id),
          ),
        )
        .returning();

      if (!row) throw new NotFoundError(`Filter ${id} not found`);
      return toEntry(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(`${data.pattern} is already on that list`);
      }
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    await db
      .delete(mailFilterEntries)
      .where(
        and(
          eq(mailFilterEntries.tenantId, this.tenantId),
          eq(mailFilterEntries.id, id),
        ),
      );
  }

  async removePattern(
    kind: MailFilterEntry['kind'],
    pattern: string,
  ): Promise<void> {
    await db
      .delete(mailFilterEntries)
      .where(
        and(
          eq(mailFilterEntries.tenantId, this.tenantId),
          eq(mailFilterEntries.kind, kind),
          eq(mailFilterEntries.pattern, pattern.trim().toLowerCase()),
        ),
      );
  }
}

function toEntry(row: typeof mailFilterEntries.$inferSelect): MailFilterEntry {
  return {
    id: row.id,
    kind: row.kind,
    pattern: row.pattern,
    note: row.note,
    source: row.source,
    createdAt: row.createdAt,
  };
}
