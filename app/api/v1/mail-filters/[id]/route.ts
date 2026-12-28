import { NextResponse } from 'next/server';

import { withApi } from '@/server/core/http';
import { updateMailFilterSchema } from '@/server/core/validation';
import { repositoriesFor } from '@/server/repositories';

export const PATCH = withApi(
  async ({ params, body, tenantId }) => {
    const entry = await repositoriesFor(tenantId).mailFilters.update(params.id, body);
    return NextResponse.json({ data: entry });
  },
  {
    endpoint: '/v1/mail-filters',
    schema: updateMailFilterSchema,
    audit: { action: 'mail_filter.update', resourceType: 'mail_filter' },
  },
);

export const DELETE = withApi(
  async ({ params, tenantId }) => {
    const repositories = repositoriesFor(tenantId);
    await repositories.mailFilters.remove(params.id);
    return NextResponse.json({ data: { id: params.id, deleted: true } });
  },
  {
    endpoint: '/v1/mail-filters',
    audit: { action: 'mail_filter.delete', resourceType: 'mail_filter' },
  },
);
