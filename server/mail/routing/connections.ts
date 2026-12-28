import 'server-only';

import type { AddressWithDomain, Domain, Endpoint } from '@/server/core/types';
import {
  domainOf,
  resolveMailboxes,
} from '@/server/mail/forwarding/resolve-mailboxes';
import type { Repositories } from '@/server/repositories';

export interface Destination {
  id: string;
  name: string;
  type: Endpoint['type'];
  /** Where it actually goes: a webhook URL, or the inbox addresses. */
  target: string;
  /** What stops it delivering, in words, or null when it is ready. */
  problem: string | null;
  /** The newest webhook delivery. Null for inboxes and for unused webhooks. */
  lastDelivery: { status: string; responseCode: number | null; at: Date } | null;
}

export interface ConnectedAddress {
  address: AddressWithDomain;
  destinations: Destination[];
}

/**
 * One domain, read as the product it belongs to: the addresses people write
 * to, and the app or inbox each one reaches.
 */
export interface DomainConnections {
  domain: Domain;
  addresses: ConnectedAddress[];
  webhooks: Destination[];
  inboxes: Destination[];
  /** Enabled addresses whose mail is only visible in the dashboard. */
  unconnected: number;
  needsAttention: boolean;
}

export async function loadDestinations(
  repositories: Repositories,
): Promise<Map<string, Destination>> {
  const [endpoints, domains] = await Promise.all([
    repositories.endpoints.list(),
    repositories.domains.list(),
  ]);
  const managed = new Set(domains.map((domain) => domain.name.toLowerCase()));

  const entries = await Promise.all(
    endpoints.map(async (endpoint): Promise<Destination> => {
      const base = { id: endpoint.id, name: endpoint.name, type: endpoint.type };

      if (endpoint.type === 'webhook') {
        const [config, [latest]] = await Promise.all([
          repositories.endpoints.getWebhookConfig(endpoint.id),
          repositories.deliveries.listForEndpoint(endpoint.id, 1),
        ]);

        return {
          ...base,
          target: config?.url ?? 'No URL set',
          problem: !endpoint.enabled
            ? 'Turned off'
            : !config
              ? 'No URL set'
              : latest?.status === 'failed'
                ? 'Last delivery failed'
                : null,
          lastDelivery: latest
            ? {
                status: latest.status,
                responseCode: latest.responseCode,
                at: latest.createdAt,
              }
            : null,
        };
      }

      const recipients = await repositories.endpoints.listRecipients(endpoint.id);
      const usable = await Promise.all(
        recipients
          .filter((recipient) => recipient.verifiedAt && recipient.enabled)
          .map((recipient) => reachesInbox(repositories, managed, recipient.email)),
      );

      return {
        ...base,
        target:
          recipients.map((recipient) => recipient.email).join(', ') || 'No inbox added',
        problem: !endpoint.enabled
          ? 'Turned off'
          : recipients.length === 0
            ? 'No inbox added'
            : usable.length === 0
              ? 'Inbox not verified'
              : usable.some(Boolean)
                ? null
                : 'Leads to no real inbox',
        lastDelivery: null,
      };
    }),
  );

  return new Map(entries.map((entry) => [entry.id, entry]));
}

/** A managed address counts only if a real inbox sits somewhere behind it. */
async function reachesInbox(
  repositories: Repositories,
  managed: Set<string>,
  email: string,
): Promise<boolean> {
  if (!managed.has(domainOf(email) ?? '')) return true;

  const address = await repositories.addresses.findByEmail(email);
  if (!address?.enabled) return false;

  return (await resolveMailboxes(repositories, address.id)).targets.length > 0;
}

export function connectDomains(input: {
  domains: Domain[];
  addresses: AddressWithDomain[];
  destinations: Map<string, Destination>;
  bindings: Array<{ addressId: string; endpointId: string }>;
}): DomainConnections[] {
  const byAddress = new Map<string, Destination[]>();

  for (const { addressId, endpointId } of input.bindings) {
    const destination = input.destinations.get(endpointId);
    if (!destination) continue;
    byAddress.set(addressId, [...(byAddress.get(addressId) ?? []), destination]);
  }

  return input.domains.map((domain) => {
    const addresses = input.addresses
      .filter((address) => address.domainId === domain.id)
      .map((address) => ({
        address,
        destinations: byAddress.get(address.id) ?? [],
      }));

    const used = new Map(
      addresses.flatMap((row) => row.destinations).map((item) => [item.id, item]),
    );
    const webhooks = [...used.values()].filter((item) => item.type === 'webhook');
    const inboxes = [...used.values()].filter((item) => item.type !== 'webhook');
    const unconnected = addresses.filter(
      (row) => row.address.enabled && row.destinations.length === 0,
    ).length;

    // Inbox forwarding is refused without a reply route, so an inbox on a
    // domain that has none is connected in name only.
    const repliesMissing = inboxes.length > 0 && !domain.relayEnabled;

    return {
      domain,
      addresses,
      webhooks,
      inboxes,
      unconnected,
      needsAttention:
        domain.status !== 'verified' ||
        repliesMissing ||
        [...used.values()].some((item) => item.problem !== null),
    };
  });
}
