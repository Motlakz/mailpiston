import { NextResponse } from 'next/server';

import { withApi } from '@/server/core/http';
import { bindEndpointSchema } from '@/server/core/validation';
import { servicesFor } from '@/server/mail/services';

/** Connects every address on the domain to one endpoint. Safe to repeat. */
export const POST = withApi(
  async ({ params, body, tenantId }) => {
    const services = servicesFor(tenantId);
    const domain = await services.domains().get(params.id);
    const result = await services
      .endpoints()
      .bindDomain(domain.id, body.endpointId);
    return NextResponse.json({ data: result }, { status: 201 });
  },
  {
    endpoint: '/v1/domains',
    schema: bindEndpointSchema,
    audit: { action: 'domain.endpoints.bind', resourceType: 'domain' },
  },
);
