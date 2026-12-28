import { IntentLink as Link } from '@/components/layout/intent-link';

import { Icon } from '@/components/icon';
import { ListSearch } from '@/components/layout/list-search';
import { EmptyState, PageHeader } from '@/components/layout/page-shell';
import {
  numberedPageLinks,
  pageNumber,
  TablePagination,
} from '@/components/layout/pagination';
import { Accordion } from '@/components/ui/accordion';
import { StatusDot } from '@/components/ui/status-badge';
import {
  AddEndpointForm,
  DeliveryLog,
  EndpointBindings,
  RecipientList,
  WebhookPanel,
} from '@/components/mail/endpoint-actions';
import { EndpointMenu } from '@/components/mail/endpoint-menu';
import { matchesQuery, singleParam } from '@/lib/list-params';
import { loadDestinations } from '@/server/mail/routing/connections';
import { repositoriesFor } from '@/server/repositories';
import { requireOperatorPage } from '@/server/core/auth';

export const metadata = { title: 'Endpoints · MailPiston' };

/** Enough of the log to see a pattern, not so much that it needs paging. */
const DELIVERY_LOG_LIMIT = 25;
const PAGE_SIZE = 10;

export default async function EndpointsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId } = await requireOperatorPage();
  const params = await searchParams;
  const repositories = repositoriesFor(tenantId);
  const query = singleParam(params.q);
  const type = singleParam(params.type);
  const state = singleParam(params.state);
  const [endpoints, addresses, domains, bindings, destinations] =
    await Promise.all([
      repositories.endpoints.list(),
      repositories.addresses.list(),
      repositories.domains.list(),
      repositories.endpoints.listBindings(),
      loadDestinations(repositories),
    ]);
  const emailById = new Map(addresses.map((address) => [address.id, address.email]));
  const readyDomains = domains.filter((domain) => domain.relayEnabled && domain.status === 'verified');
  const pausedDomains = domains.filter((domain) => !domain.relayEnabled || domain.status !== 'verified');

  const addressOptions = addresses.map((address) => ({
    id: address.id,
    email: address.email,
  }));

  const sendable = addresses
    .filter((address) => address.enabled)
    .map((address) => ({ id: address.id, email: address.email }));

  const boundTo = new Map<string, string[]>();
  for (const { addressId, endpointId } of bindings) {
    boundTo.set(endpointId, [...(boundTo.get(endpointId) ?? []), addressId]);
  }

  const detail = await Promise.all(
    endpoints.map(async (endpoint) => ({
      endpoint,
      problem: destinations.get(endpoint.id)?.problem ?? null,
      state: stateOf(
        endpoint.enabled,
        destinations.get(endpoint.id)?.problem ?? null,
        boundTo.get(endpoint.id)?.length ?? 0,
      ),
      // The URL only. The signing secret was shown once, at creation, and there
      // is deliberately no path that reads it back.
      webhookUrl:
        endpoint.type === 'webhook'
          ? ((await repositories.endpoints.getWebhookConfig(endpoint.id))?.url ??
            null)
          : null,
      deliveries:
        endpoint.type === 'webhook'
          ? await repositories.deliveries.listForEndpoint(
              endpoint.id,
              DELIVERY_LOG_LIMIT,
            )
          : [],
      recipients: (await repositories.endpoints.listRecipients(endpoint.id)).map(
        (recipient) => ({
          id: recipient.id,
          email: recipient.email,
          verified: Boolean(recipient.verifiedAt),
          enabled: recipient.enabled,
        }),
      ),
      bound: boundTo.get(endpoint.id) ?? [],
    })),
  );

  const matching = detail.filter(
    (item) =>
      (!type || (type === 'webhook') === (item.endpoint.type === 'webhook')) &&
      (!state || item.state === state) &&
      matchesQuery(
        query,
        item.endpoint.name,
        item.webhookUrl,
        ...item.recipients.map((recipient) => recipient.email),
        ...item.bound.map((id) => emailById.get(id)),
      ),
  );
  const live = detail.filter((item) => item.state === 'live').length;
  const routes = detail.reduce((count, item) => count + item.bound.length, 0);
  const totalPages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const currentPage = Math.min(pageNumber(params.page), totalPages);
  const visibleDetail = matching.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );
  const pagination = numberedPageLinks({
    pathname: '/endpoints',
    params,
    page: currentPage,
    totalPages,
  });

  return (
    <>
      <PageHeader
        title="Endpoints"
        description="An endpoint is where a message goes after MailPiston stores it — your application over a signed webhook, or a mailbox you already read."
        actions={<AddEndpointForm />}
        toolbar={
          <ListSearch
            placeholder="Search names, webhook URLs, inboxes, or addresses"
            filters={[
              {
                param: 'type',
                label: 'Type',
                all: 'All types',
                options: [
                  { value: 'webhook', label: 'App webhooks' },
                  { value: 'inbox', label: 'Inboxes' },
                ],
              },
              {
                param: 'state',
                label: 'State',
                all: 'Any state',
                options: [
                  { value: 'live', label: 'Live' },
                  { value: 'attention', label: 'Needs attention' },
                  { value: 'off', label: 'Turned off' },
                ],
              },
            ]}
          />
        }
      />

      <section className="endpoint-summary" aria-label="Endpoint readiness">
        <div>
          <span>Destinations</span>
          <strong>{detail.length}</strong>
          <small>{live} ready to deliver</small>
        </div>
        <div>
          <span>Address routes</span>
          <strong>{routes}</strong>
          <small>managed address connections</small>
        </div>
        <div data-warning={pausedDomains.length > 0 ? '' : undefined}>
          <span>Inbox replies</span>
          <strong>{readyDomains.length} of {domains.length} ready</strong>
          <small>configured per source domain</small>
        </div>
      </section>

      {/* One foldable explainer rather than four blocks competing with the
          endpoints themselves. Closed by default: it answers a question you
          have once, and the cards below are what you came for. */}
      <Accordion title="How endpoints work" className="endpoint-guide">
        <div className="endpoint-guide__body">
          <div className="endpoint-guide__steps">
            <section>
              <span>01</span>
              <div>
                <strong>Choose a destination</strong>
                <p>A signed webhook for an app, or a mailbox you already read.</p>
              </div>
            </section>
            <section>
              <span>02</span>
              <div>
                <strong>Prove the mailbox</strong>
                <p>Each personal recipient verifies once. Webhooks skip this step.</p>
              </div>
            </section>
            <section>
              <span>03</span>
              <div>
                <strong>Connect source addresses</strong>
                <p>Nothing is delivered until at least one managed address is bound.</p>
              </div>
            </section>
          </div>

          <div className="endpoint-guide__notes">
            <p>
              Mailbox notifications leave from the managed address. Delivery
              attempts appear in Logs as <code>personal_forward.*</code> events.
            </p>

            {pausedDomains.length > 0 ? (
              <p className="endpoint-guide__warn">
                <b>Some inbox forwarding is paused.</b> Verify and enable replies
                for each source domain on <Link href="/domains">Domains</Link>.
              </p>
            ) : (
              <p className="endpoint-guide__ready">
                <b>Reply routes ready.</b> New inbox notifications use the same
                domain as their source address.
              </p>
            )}
          </div>
        </div>
      </Accordion>

      <div className="mt-4">
        {detail.length === 0 ? (
          <EmptyState
            icon="endpoints"
            title="No endpoints yet"
            description="Nothing is being delivered anywhere. Create one above — a webhook if your application should receive the mail, a mailbox if you should."
          >
            <AddEndpointForm />
          </EmptyState>
        ) : matching.length === 0 ? (
          <EmptyState
            icon="endpoints"
            title="Nothing matches"
            description="Try another search, or clear the filters."
          />
        ) : (
          <div className="flex flex-col gap-4">
            {visibleDetail.map(({ endpoint, recipients, bound, webhookUrl, deliveries, problem, state: current }) => (
              <section
                key={endpoint.id}
                className="endpoint-card"
              >
                <header className="endpoint-card__head">
                  <div className="endpoint-card__identity">
                    <span className="endpoint-card__icon" aria-hidden>
                      <Icon
                        name={endpoint.type === 'webhook' ? 'endpoints' : 'inbox'}
                        size={17}
                      />
                    </span>
                    <div>
                      <h2>{endpoint.name}</h2>
                      <p>{readinessOf(problem, bound.length)}</p>
                    </div>
                  </div>

                  <div className="endpoint-card__tags">
                    <StatusDot
                      status={current === 'live' ? 'verified' : current === 'off' ? 'disabled' : 'pending'}
                      label={current === 'live' ? 'Live' : current === 'off' ? 'Turned off' : 'Needs attention'}
                    />
                    <span className="endpoint-tag">{TYPE_LABEL[endpoint.type]}</span>
                    <EndpointMenu
                      endpointId={endpoint.id}
                      name={endpoint.name}
                      enabled={endpoint.enabled}
                      connected={bound.length}
                    />
                  </div>
                </header>

                <div className="endpoint-card__routes">
                  <section className="endpoint-card__route">
                    <p className="endpoint-card__label">01 · Destination</p>
                    {endpoint.type === 'webhook' ? (
                      <WebhookPanel endpointId={endpoint.id} url={webhookUrl} />
                    ) : (
                      <RecipientList
                        endpointId={endpoint.id}
                        type={endpoint.type}
                        recipients={recipients}
                        addresses={sendable}
                      />
                    )}
                  </section>

                  <section className="endpoint-card__route">
                    <p className="endpoint-card__label">02 · Source addresses</p>
                    <EndpointBindings
                      endpointId={endpoint.id}
                      bound={bound}
                      addresses={addressOptions}
                    />
                  </section>
                </div>

                {endpoint.type === 'webhook' ? (
                  <details className="endpoint-card__log">
                    <summary>
                      Recent deliveries
                      {deliveries.length > 0 ? ` (${deliveries.length})` : ''}
                    </summary>
                    <DeliveryLog deliveries={deliveries} />
                    <Link
                      href={`/logs?endpointId=${endpoint.id}`}
                      className="mt-2 inline-flex text-xs text-primary hover:underline"
                    >
                      View all endpoint events
                    </Link>
                  </details>
                ) : null}
              </section>
            ))}
            <TablePagination
              page={currentPage}
              itemCount={visibleDetail.length}
              noun="endpoint"
              previousHref={pagination.previousHref}
              nextHref={pagination.nextHref}
            />
          </div>
        )}
      </div>
    </>
  );
}

const TYPE_LABEL: Record<string, string> = {
  webhook: 'App webhook',
  email: 'Inbox',
  email_group: 'Group of inboxes',
};

function stateOf(enabled: boolean, problem: string | null, bound: number) {
  if (!enabled) return 'off';
  return problem === null && bound > 0 ? 'live' : 'attention';
}

const PROBLEM_HELP: Record<string, string> = {
  'Turned off': 'Turned off. Nothing is delivered here.',
  'No URL set': 'Add the URL your app listens on.',
  'Last delivery failed': 'Your app did not accept the last delivery. See recent deliveries below.',
  'No inbox added': 'Add the inbox you want this mail sent to.',
  'Inbox not verified': 'Waiting for an inbox to be verified.',
  'Leads to no real inbox':
    'The inbox here is one of your MailPiston addresses, and it has no real inbox connected. Connect that address to the inbox you read.',
};

function readinessOf(problem: string | null, bound: number): string {
  if (problem) return PROBLEM_HELP[problem] ?? problem;
  if (bound === 0) return 'Not connected to an address yet, so nothing reaches it.';
  return `Delivering mail from ${bound} address${bound === 1 ? '' : 'es'}.`;
}
