import 'server-only';

import type {
  AddressRepository,
  DomainRepository,
  EndpointRepository,
} from '@/server/repositories/types';

export interface ForwardTarget {
  endpointId: string;
  recipientId: string;
  email: string;
}

export interface ResolvedMailboxes {
  /** Real, external, verified inboxes. */
  targets: ForwardTarget[];
  /** Managed addresses on the way that lead to no real inbox. */
  deadEnds: ForwardTarget[];
}

export interface MailboxGraph {
  endpoints: Pick<EndpointRepository, 'listForAddress' | 'listRecipients'>;
  addresses: Pick<AddressRepository, 'findByEmail'>;
  domains: Pick<DomainRepository, 'findByName'>;
}

/**
 * The real inboxes mail for an address ends up in.
 *
 * A destination may itself be one of our addresses — "send everything for this
 * product to me@mycompany", where mycompany is also managed here. Mailing it
 * would arrive back at our own ingress, which drops anything already forwarded
 * once to stop loops. So the hop is never mailed: it is followed here, through
 * that address's own mailbox destinations, until it reaches inboxes we do not
 * manage. Each address is walked once, which is what makes A → B → A finite.
 *
 * The target keeps the recipient id of the *final* inbox. Reply relays are
 * authenticated against that recipient's address, and it is the one the
 * operator actually replies from.
 */
export async function resolveMailboxes(
  graph: MailboxGraph,
  addressId: string,
): Promise<ResolvedMailboxes> {
  /** Whether each walked address reached an inbox; false while in progress. */
  const reaches = new Map<string, boolean>();
  const targets = new Map<string, ForwardTarget>();
  const deadEnds: ForwardTarget[] = [];

  async function walk(currentId: string): Promise<boolean> {
    reaches.set(currentId, false);
    let reached = false;

    for (const endpoint of await graph.endpoints.listForAddress(currentId)) {
      if (endpoint.type === 'webhook') continue;

      for (const recipient of await graph.endpoints.listRecipients(endpoint.id)) {
        // Unverified recipients are skipped rather than attempted: an unproven
        // address is exactly the case forwarding must not reach.
        if (!recipient.verifiedAt || !recipient.enabled) continue;

        const target: ForwardTarget = {
          endpointId: endpoint.id,
          recipientId: recipient.id,
          email: recipient.email,
        };
        const domainName = domainOf(recipient.email);

        if (!domainName || !(await graph.domains.findByName(domainName))) {
          const key = recipient.email.toLowerCase();
          if (!targets.has(key)) targets.set(key, target);
          reached = true;
          continue;
        }

        const next = await graph.addresses.findByEmail(recipient.email);

        if (next && reaches.has(next.id)) {
          if (reaches.get(next.id)) reached = true;
          continue;
        }

        if (next?.enabled && (await walk(next.id))) reached = true;
        else deadEnds.push(target);
      }
    }

    reaches.set(currentId, reached);
    return reached;
  }

  await walk(addressId);
  return { targets: [...targets.values()], deadEnds };
}

export function domainOf(email: string): string | null {
  const separator = email.lastIndexOf('@');
  return separator > 0
    ? email.slice(separator + 1).trim().toLowerCase() || null
    : null;
}
