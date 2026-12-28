import { NextResponse } from 'next/server';

import { withApi } from '@/server/core/http';
import { createAddressSchema } from '@/server/core/validation';
import { servicesFor } from '@/server/mail/services';

export const GET = withApi(
  async ({ request, tenantId }) => {
    const domainId = new URL(request.url).searchParams.get('domainId') ?? undefined;
    const addresses = await servicesFor(tenantId).addresses().list({ domainId });
    return NextResponse.json({ data: addresses });
  },
  { endpoint: '/v1/addresses' },
);

export const POST = withApi(
  async ({ body, tenantId }) => {
    const { endpointIds, ...input } = body;
    const services = servicesFor(tenantId);

    await services.endpoints().requireAll(endpointIds);
    const address = await services.addresses().create(input);

    for (const endpointId of endpointIds) {
      await services.endpoints().bind(address.id, endpointId);
    }

    return NextResponse.json({ data: address }, { status: 201 });
  },
  {
    endpoint: '/v1/addresses',
    schema: createAddressSchema,
    audit: { action: 'address.create', resourceType: 'address' },
  },
);
