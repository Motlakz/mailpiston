import { NextResponse } from 'next/server';

import { withApi } from '@/server/core/http';
import { sendEmailSchema, type SendEmailInput } from '@/server/core/validation';
import { servicesFor } from '@/server/mail/services';

/**
 * Fail-closed on the limiter (plan §9.5): this spends the provider's send
 * quota, and a limiter outage must not become an open relay.
 */
export const POST = withApi<SendEmailInput>(
  async ({ body, tenantId }) => {
    const email = await servicesFor(tenantId).outbound().send(body);
    return NextResponse.json({ data: email }, { status: 201 });
  },
  {
    endpoint: '/v1/emails/send',
    schema: sendEmailSchema,
    // 18 MB of files is 24 MB of base64, plus the text and HTML.
    maxBodyBytes: 26_500_000,
    idempotency: true,
  },
);
