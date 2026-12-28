import { Icon } from '@/components/icon';
import { ListSearch } from '@/components/layout/list-search';
import { EmptyState, PageHeader } from '@/components/layout/page-shell';
import {
  numberedPageLinks,
  pageNumber,
  TablePagination,
} from '@/components/layout/pagination';
import { AddAddressForm } from '@/components/mail/address-actions';
import { AddressMenu } from '@/components/mail/address-menu';
import { AddressEndpointBindings } from '@/components/mail/endpoint-actions';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/status-badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { matchesQuery, singleParam } from '@/lib/list-params';
import { requireOperatorPage } from '@/server/core/auth';
import { repositoriesFor } from '@/server/repositories';

const PAGE_SIZE = 20;

export const metadata = { title: 'Addresses · MailPiston' };

export default async function AddressesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId } = await requireOperatorPage();
  const repositories = repositoriesFor(tenantId);
  const params = await searchParams;
  const query = singleParam(params.q);
  const show = singleParam(params.show);
  const domainParam = singleParam(params.domain);

  const [addresses, domains, endpoints, bindings] = await Promise.all([
    repositories.addresses.list(),
    repositories.domains.list(),
    repositories.endpoints.list(),
    repositories.endpoints.listBindings(),
  ]);

  // An unknown domain falls back to everything rather than to an empty screen:
  // a stale bookmark should degrade, not break.
  const domain = domains.find((candidate) => candidate.id === domainParam);
  const endpointById = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]));
  const boundTo = new Map<string, string[]>();
  for (const { addressId, endpointId } of bindings) {
    boundTo.set(addressId, [...(boundTo.get(addressId) ?? []), endpointId]);
  }

  const matching = addresses.filter((address) => {
    const bound = boundTo.get(address.id) ?? [];
    if (domain && address.domainId !== domain.id) return false;
    if (show === 'connected' && bound.length === 0) return false;
    if (show === 'unconnected' && bound.length > 0) return false;
    if (show === 'off' && address.enabled) return false;
    return matchesQuery(
      query,
      address.email,
      ...bound.map((id) => endpointById.get(id)?.name),
    );
  });

  const totalPages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const page = Math.min(pageNumber(params.page), totalPages);
  const rows = matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const pagination = numberedPageLinks({
    pathname: '/addresses',
    params,
    page,
    totalPages,
  });

  return (
    <>
      <PageHeader
        title="Addresses"
        description="Create the addresses your products use. Each one receives mail, sends mail, and passes what arrives to an app or inbox you choose."
        actions={
          <AddAddressForm
            domains={domains.map(({ id, name }) => ({ id, name }))}
            endpoints={endpoints.map(({ id, name, type }) => ({ id, name, type }))}
            defaultDomainId={domain?.id}
          />
        }
        toolbar={
          <ListSearch
            placeholder="Search addresses or destinations"
            filters={[
              {
                param: 'domain',
                label: 'Domain',
                all: 'All domains',
                options: domains.map(({ id, name }) => ({ value: id, label: name })),
              },
              {
                param: 'show',
                label: 'Status',
                all: 'Any status',
                options: [
                  { value: 'connected', label: 'Connected' },
                  { value: 'unconnected', label: 'Not connected' },
                  { value: 'off', label: 'Turned off' },
                ],
              },
            ]}
          />
        }
      />

      {domains.length === 0 ? (
        <EmptyState
          icon="addresses"
          title="Add a domain first"
          description="An address needs a domain to live on. Add one on the Domains page, publish its records, and come back."
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="addresses"
          title={addresses.length === 0 ? 'No addresses yet' : 'Nothing matches'}
          description={
            addresses.length === 0
              ? 'Create one, such as support@ or hello@, and choose where its mail goes.'
              : 'Try another search, or clear the filters.'
          }
        />
      ) : (
        <div>
          <Card className="gap-0 overflow-hidden py-0">
            <Table className="min-w-180">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="h-10 px-4">Address</TableHead>
                  <TableHead className="h-10 px-4">
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="inbound" size={13} />
                      Inbound mail goes to
                    </span>
                  </TableHead>
                  <TableHead className="h-10 px-4">
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="outbound" size={13} />
                      Outbound
                    </span>
                  </TableHead>
                  <TableHead className="h-10 px-4">Status</TableHead>
                  <TableHead className="h-10 px-4">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((address) => (
                  <TableRow key={address.id}>
                    <TableCell className="px-4 py-3 font-mono text-sm font-medium">
                      {address.email}
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <AddressEndpointBindings
                        addressId={address.id}
                        bound={boundTo.get(address.id) ?? []}
                        endpoints={endpoints}
                      />
                    </TableCell>
                    <TableCell className="px-4 py-3 text-xs text-muted-foreground">
                      {!address.enabled
                        ? 'Off'
                        : address.canSend && address.providerAliasId
                          ? 'Ready to send'
                          : 'Set up on first send'}
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <StatusBadge
                        status={address.enabled ? 'verified' : 'disabled'}
                        label={address.enabled ? 'On' : 'Off'}
                      />
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right">
                      <AddressMenu
                        addressId={address.id}
                        email={address.email}
                        enabled={address.enabled}
                        canSend={address.canSend && Boolean(address.providerAliasId)}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <TablePagination
            page={page}
            itemCount={rows.length}
            noun="address"
            plural="addresses"
            previousHref={pagination.previousHref}
            nextHref={pagination.nextHref}
          />
        </div>
      )}
    </>
  );
}
