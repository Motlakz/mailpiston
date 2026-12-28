import { NextResponse } from 'next/server';

import { withApi } from '@/server/core/http';
import { ConflictError } from '@/server/core/errors';
import { updateApiKeySchema } from '@/server/core/validation';
import { repositoriesFor } from '@/server/repositories';

export const PATCH = withApi(
  async ({ params, body, tenantId }) =>
    NextResponse.json({
      data: await repositoriesFor(tenantId).apiKeys.rename(params.id, body.name),
    }),
  {
    endpoint: '/v1/api-keys',
    schema: updateApiKeySchema,
    audit: { action: 'api_key.rename', resourceType: 'api_key' },
  },
);

/**
 * Revokes an active key, or removes it after revocation when `remove=true`.
 *
 * Revocation is effective immediately. Removal is a deliberate second step;
 * audit entries keep the historical actor id after the credential row is gone.
 */
export const DELETE = withApi(
  async ({ params, tenantId, request }) => {
    const repositories = repositoriesFor(tenantId);
    const remove = new URL(request.url).searchParams.get('remove') === 'true';

    if (remove) {
      const deleted = await repositories.apiKeys.deleteRevoked(params.id);
      if (!deleted) {
        throw new ConflictError('Only a revoked API key can be removed');
      }
      return new Response(null, { status: 204 });
    }

    await repositories.apiKeys.revoke(params.id);
    return new Response(null, { status: 204 });
  },
  {
    endpoint: '/v1/api-keys',
    audit: { action: 'api_key.revoke_or_remove', resourceType: 'api_key' },
  },
);
