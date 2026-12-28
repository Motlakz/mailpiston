import { NextResponse } from 'next/server';

import { NotFoundError } from '@/server/core/errors';
import { withApi } from '@/server/core/http';
import { servicesFor } from '@/server/mail/services';
import { repositoriesFor } from '@/server/repositories';

/** A thread with its messages, oldest first — the conversation as read. */
export const GET = withApi(
  async ({ params, tenantId }) => {
    const repositories = repositoriesFor(tenantId);
    const thread = await repositories.threads.findById(params.id);
    if (!thread) throw new NotFoundError(`Thread ${params.id} not found`);

    const { items } = await repositories.emails.list({
      threadId: thread.id,
      limit: 200,
    });

    return NextResponse.json({
      data: {
        ...thread,
        messages: [...items].reverse(),
      },
    });
  },
  { endpoint: '/v1/threads' },
);

/** Moves every message in the conversation to the bin, where each is restorable. */
export const DELETE = withApi(
  async ({ params, tenantId }) => {
    const thread = await repositoriesFor(tenantId).threads.findById(params.id);
    if (!thread) throw new NotFoundError(`Thread ${params.id} not found`);

    const { count } = await servicesFor(tenantId).mailbox().binThread(thread.id);
    return NextResponse.json({ data: { id: thread.id, binned: count } });
  },
  {
    endpoint: '/v1/threads',
    audit: { action: 'thread.bin', resourceType: 'thread' },
  },
);
