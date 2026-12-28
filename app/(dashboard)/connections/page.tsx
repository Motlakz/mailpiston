import { IntentLink as Link } from '@/components/layout/intent-link';

import { Icon } from '@/components/icon';
import { ListSearch } from '@/components/layout/list-search';
import { EmptyState, PageHeader } from '@/components/layout/page-shell';
import { ConnectDomain } from '@/components/mail/connect-domain';
import { StatusBadge, StatusDot } from '@/components/ui/status-badge';
import { formatWhen } from '@/lib/format';
import { matchesQuery, singleParam } from '@/lib/list-params';
import { requireOperatorPage } from '@/server/core/auth';
import {
  connectDomains,
  loadDestinations,
  type Destination,
  type DomainConnections,
} from '@/server/mail/routing/connections';
import { repositoriesFor } from '@/server/repositories';

export const metadata = { title: 'Connections · MailPiston' };

export default async function ConnectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId } = await requireOperatorPage();
  const repositories = repositoriesFor(tenantId);
  const params = await searchParams;
  const query = singleParam(params.q);
  const show = singleParam(params.show);

  const [domains, addresses, destinations, bindings] = await Promise.all([
    repositories.domains.list(),
    repositories.addresses.list(),
    loadDestinations(repositories),
    repositories.endpoints.listBindings(),
  ]);

  const products = connectDomains({ domains, addresses, destinations, bindings });
  const visible = products.filter(
    (product) =>
      matchesShow(product, show) &&
      matchesQuery(
        query,
        product.domain.name,
        ...product.addresses.map((row) => row.address.email),
        ...[...product.webhooks, ...product.inboxes].flatMap((item) => [
          item.name,
          item.target,
        ]),
      ),
  );
  const options = [...destinations.values()].map((item) => ({
    id: item.id,
    name: item.name,
  }));

  return (
    <>
      <PageHeader
        title="Connections"
        description="Each domain is a product. This shows which of its addresses receive mail, and the app or inbox that mail reaches."
        toolbar={
          <ListSearch
            placeholder="Search domains, addresses, webhooks, or inboxes"
            filters={[
              {
                param: 'show',
                label: 'Connection',
                all: 'All products',
                options: [
                  { value: 'webhook', label: 'Has an app webhook' },
                  { value: 'inbox', label: 'Goes to an inbox' },
                  { value: 'unconnected', label: 'Has unconnected addresses' },
                  { value: 'attention', label: 'Needs attention' },
                ],
              },
            ]}
          />
        }
      />

      {visible.length === 0 ? (
        <EmptyState
          icon="connections"
          title={domains.length === 0 ? 'No products yet' : 'Nothing matches'}
          description={
            domains.length === 0
              ? 'Add a domain, create an address on it, then connect that address to your app or your inbox.'
              : 'Try another search, or clear the filters.'
          }
        />
      ) : (
        <div className="flex flex-col gap-4">
          {visible.map((product) => (
            <Product key={product.domain.id} product={product} endpoints={options} />
          ))}
        </div>
      )}
    </>
  );
}

function matchesShow(product: DomainConnections, show: string | undefined) {
  switch (show) {
    case 'webhook':
      return product.webhooks.length > 0;
    case 'inbox':
      return product.inboxes.length > 0;
    case 'unconnected':
      return product.unconnected > 0 || product.addresses.length === 0;
    case 'attention':
      return product.needsAttention;
    default:
      return true;
  }
}

function Product({
  product,
  endpoints,
}: {
  product: DomainConnections;
  endpoints: Array<{ id: string; name: string }>;
}) {
  const { domain, addresses, inboxes, unconnected } = product;
  const repliesMissing = inboxes.length > 0 && !domain.relayEnabled;

  return (
    <section className="endpoint-card" aria-labelledby={`product-${domain.id}`}>
      <header className="endpoint-card__head flex-wrap">
        <div className="endpoint-card__identity">
          <span className="endpoint-card__icon" aria-hidden>
            <Icon name="domains" size={17} />
          </span>
          <div className="min-w-0">
            <h2 id={`product-${domain.id}`}>{domain.name}</h2>
            <p>{summaryOf(product)}</p>
          </div>
        </div>

        <div className="endpoint-card__tags">
          <StatusDot
            status={domain.status}
            label={domain.status === 'verified' ? 'DNS verified' : 'DNS not verified'}
          />
          {product.needsAttention ? (
            <StatusBadge status="pending" label="Needs attention" />
          ) : null}
        </div>
      </header>

      {repliesMissing ? (
        <p className="border-b border-border px-5 py-3 text-xs text-warning">
          Inbox forwarding is paused because replies are off for {domain.name}.{' '}
          <Link href={`/domains?q=${domain.name}`} className="underline">
            Turn on replies
          </Link>
        </p>
      ) : null}

      {addresses.length === 0 ? (
        <p className="px-5 py-4 text-sm text-muted-foreground">
          No addresses yet, so nothing sent to {domain.name} is kept.{' '}
          <Link href={`/addresses?domain=${domain.id}`} className="text-foreground underline">
            Create one
          </Link>
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {addresses.map(({ address, destinations }) => (
            <li
              key={address.id}
              className="grid gap-x-4 gap-y-2 px-5 py-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.6fr)] md:items-start"
            >
              <span
                className={`min-w-0 truncate font-mono text-xs leading-6 ${
                  address.enabled ? '' : 'text-muted-foreground line-through'
                }`}
                title={address.email}
              >
                {address.email}
              </span>

              <Icon
                name="arrowRight"
                size={14}
                className="mt-1.5 hidden text-muted-foreground md:block"
              />

              {!address.enabled ? (
                <span className="text-xs leading-6 text-muted-foreground">
                  Turned off. Mail to it is refused.
                </span>
              ) : destinations.length === 0 ? (
                <span className="text-xs leading-6 text-muted-foreground">
                  MailPiston only. Not sent to an app or inbox.
                </span>
              ) : (
                <ul className="flex min-w-0 flex-col gap-1.5">
                  {destinations.map((item) => (
                    <DestinationLine key={item.id} item={item} />
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      {addresses.length > 0 && endpoints.length > 0 ? (
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3">
          <p className="text-xs text-muted-foreground">
            {unconnected > 0
              ? `${unconnected} ${unconnected === 1 ? 'address goes' : 'addresses go'} no further than MailPiston.`
              : 'Every address is connected.'}
          </p>
          <ConnectDomain
            domainId={domain.id}
            domainName={domain.name}
            endpoints={endpoints}
          />
        </footer>
      ) : null}
    </section>
  );
}

function DestinationLine({ item }: { item: Destination }) {
  const webhook = item.type === 'webhook';

  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <Icon
        name={webhook ? 'endpoints' : 'inbox'}
        size={13}
        className="text-muted-foreground"
        aria-label={webhook ? 'App webhook' : 'Inbox'}
      />
      <Link href={`/endpoints?q=${encodeURIComponent(item.name)}`} className="font-medium hover:underline">
        {item.name}
      </Link>
      <span className="min-w-0 truncate text-muted-foreground" title={item.target}>
        {item.target.replace(/^https:\/\//, '')}
      </span>
      {item.problem ? (
        <StatusBadge
          status="failed"
          label={
            item.lastDelivery?.responseCode && item.lastDelivery.status === 'failed'
              ? `${item.problem} (${item.lastDelivery.responseCode})`
              : item.problem
          }
        />
      ) : item.lastDelivery ? (
        <span className="text-muted-foreground">
          {item.lastDelivery.status === 'delivered' ? 'Delivered' : 'Retrying,'}{' '}
          {formatWhen(item.lastDelivery.at)}
        </span>
      ) : webhook ? (
        <span className="text-muted-foreground">No deliveries yet</span>
      ) : null}
    </li>
  );
}

function summaryOf({ webhooks, inboxes, addresses }: DomainConnections): string {
  if (addresses.length === 0) return 'No addresses yet';

  const hosts = [...new Set(webhooks.map((item) => hostOf(item.target)))];
  const parts = [
    hosts.length > 0 ? `App at ${hosts.join(', ')}` : null,
    inboxes.length > 0 ? `Inbox ${inboxes.map((item) => item.target).join(', ')}` : null,
  ].filter(Boolean);

  return parts.join(' · ') || 'Mail stays in MailPiston';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
