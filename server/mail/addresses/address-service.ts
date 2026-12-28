import 'server-only';

import { inboundIngressUrl } from '@/server/core/config';
import { ConflictError, NotFoundError } from '@/server/core/errors';
import type { Address, AddressWithDomain } from '@/server/core/types';
import type { MailProvider } from '@/server/providers/registry';
import type { ProviderAlias } from '@/server/providers/types';
import type {
  AddressRepository,
  DomainRepository,
} from '@/server/repositories/types';

/**
 * Address CRUD (roadmap Phase 3), built around one distinction:
 *
 *  - `canSend: false` — an inbound-only local route. Purely local, behind the
 *    domain's optional catch-all. No provider call, no `providerAliasId`.
 *  - `canSend: true`  — a concrete provider alias pointing at our ingress.
 *    Required, because Forward Email will not authorise a `From:` for an
 *    address that exists only behind a catch-all (roadmap §5.6).
 *
 * An inbound-only address with no catch-all on its domain would simply never
 * receive anything, so that combination is refused rather than silently
 * created.
 */
export class AddressService {
  constructor(
    private readonly addresses: AddressRepository,
    private readonly domains: DomainRepository,
    private readonly provider: MailProvider,
  ) {}

  async create(input: {
    domainId: string;
    localPart: string;
    canSend: boolean;
    enabled: boolean;
  }): Promise<Address> {
    const domain = await this.domains.findById(input.domainId);
    if (!domain) throw new NotFoundError(`Domain ${input.domainId} not found`);

    const localPart = input.localPart.toLowerCase();

    const duplicate = await this.addresses.findByDomainAndLocalPart(
      domain.id,
      localPart,
    );
    if (duplicate) {
      throw new ConflictError(`${localPart}@${domain.name} already exists`);
    }

    if (!input.canSend && !domain.catchAllAliasId) {
      throw new ConflictError(
        `${domain.name} has no catch-all, so an inbound-only address would never receive mail. ` +
          'Enable sending for this address, or add a catch-all to the domain.',
      );
    }

    let providerAliasId: string | null = null;
    let rollbackProviderChange: (() => Promise<void>) | null = null;

    if (input.canSend) {
      if (!domain.providerDomainId) {
        throw new ConflictError(`Domain ${domain.name} has no provider record`);
      }

      const providerDomainId = domain.providerDomainId;
      const ingressUrl = inboundIngressUrl();
      const existingAlias = await this.provider.findAlias(
        providerDomainId,
        localPart,
      );

      const alias = existingAlias
        ? await this.provider.updateAlias(existingAlias.id, {
            domainId: providerDomainId,
            recipients: Array.from(
              new Set([...existingAlias.recipients, ingressUrl]),
            ),
            enabled: input.enabled,
          })
        : await this.provider.createAlias({
            domainId: providerDomainId,
            localPart,
            recipients: [ingressUrl],
            enabled: input.enabled,
            description: 'Managed by MailPiston',
          });

      providerAliasId = alias.id;
      rollbackProviderChange = existingAlias
        ? () =>
            this.provider.updateAlias(existingAlias.id, {
              domainId: providerDomainId,
              recipients: existingAlias.recipients,
              enabled: existingAlias.enabled,
            }).then(() => undefined)
        : () => this.provider.deleteAlias(alias.id, providerDomainId);
    }

    try {
      return await this.addresses.create({
        domainId: domain.id,
        localPart,
        providerAliasId,
        canSend: input.canSend,
        enabled: input.enabled,
      });
    } catch (error) {
      // Restore the provider to its prior state if the local row did not land.
      // For an adopted alias this preserves its original recipients; for a new
      // alias it removes the orphan created by this attempt.
      if (rollbackProviderChange) {
        await rollbackProviderChange().catch((cleanupError: unknown) => {
            console.error(
              `Could not roll back provider alias ${providerAliasId} on ${domain.name}`,
              cleanupError,
            );
        });
      }

      throw error;
    }
  }

  async get(id: string): Promise<Address> {
    const address = await this.addresses.findById(id);
    if (!address) throw new NotFoundError(`Address ${id} not found`);
    return address;
  }

  list(filter?: { domainId?: string }): Promise<AddressWithDomain[]> {
    return this.addresses.list(filter);
  }

  /** Inbound routing entry point. Returns null for an unknown local part. */
  resolve(email: string): Promise<AddressWithDomain | null> {
    return this.addresses.findByEmail(email);
  }

  /**
   * Enabling or disabling an address must reach the provider too when a
   * concrete alias exists, or a disabled address keeps receiving mail.
   */
  async update(
    id: string,
    input: { enabled?: boolean; canSend?: boolean },
  ): Promise<Address> {
    const address = await this.get(id);
    const domain = await this.domains.findById(address.domainId);
    if (!domain) throw new NotFoundError(`Domain ${address.domainId} not found`);

    let providerAliasId = address.providerAliasId;

    // Turning sending on for an existing inbound-only address means creating
    // the concrete alias it never had.
    if (input.canSend === true && !providerAliasId) {
      if (!domain.providerDomainId) {
        throw new ConflictError(`Domain ${domain.name} has no provider record`);
      }

      providerAliasId = await this.provisionAlias(
        domain.providerDomainId,
        address.localPart,
        input.enabled ?? address.enabled,
      );
    } else if (
      providerAliasId &&
      input.enabled !== undefined &&
      domain.providerDomainId
    ) {
      await this.provider.updateAlias(providerAliasId, {
        domainId: domain.providerDomainId,
        enabled: input.enabled,
      });
    }

    return this.addresses.update(id, { ...input, providerAliasId });
  }

  /**
   * Makes an address able to send, if it is not already. Called on the first
   * send from an address that has only ever received.
   */
  async ensureSendable(id: string): Promise<Address> {
    const address = await this.get(id);
    if (address.canSend && address.providerAliasId) return address;

    return this.update(id, { canSend: true });
  }

  /**
   * Adopts the alias the provider already holds, or creates one.
   *
   * The local part exists here as an inbound-only route, so the provider may
   * well have its own alias for it already — creating a second one is a 400
   * ("Alias already exists for domain"), not a new alias. Two first sends at
   * once reach that same 400 through a race, so a failed create looks again
   * before it is believed.
   */
  private async provisionAlias(
    domainId: string,
    localPart: string,
    enabled: boolean,
  ): Promise<string> {
    const ingressUrl = inboundIngressUrl();

    const adopt = async (existing: ProviderAlias) => {
      const alias = await this.provider.updateAlias(existing.id, {
        domainId,
        recipients: Array.from(new Set([...existing.recipients, ingressUrl])),
        enabled,
      });
      return alias.id;
    };

    const existing = await this.provider.findAlias(domainId, localPart);
    if (existing) return adopt(existing);

    try {
      const alias = await this.provider.createAlias({
        domainId,
        localPart,
        recipients: [ingressUrl],
        enabled,
        description: 'Managed by MailPiston',
      });
      return alias.id;
    } catch (error) {
      const winner = await this.provider
        .findAlias(domainId, localPart)
        .catch(() => null);
      if (winner) return adopt(winner);
      throw error;
    }
  }

  /**
   * Repoints this address's provider alias at our current ingress (Phase 10).
   *
   * The drift this repairs is almost always an origin that moved: every alias
   * carries the absolute ingress URL that was current when it was created, so
   * changing `APP_URL` strands every alias made before the change. Nothing
   * errors — the old origin usually still resolves — right up until it does
   * not, and then mail stops with no symptom anywhere in the system.
   *
   * Like `repairCatchAll`, it finds the alias by *local part* rather than by
   * the stored id. The stored id is exactly what goes stale when a domain is
   * deleted and recreated at the provider, and repair has to work in that case
   * above all others.
   *
   * It repoints rather than deletes-and-recreates: deleting first opens a
   * window with no alias at all, and mail arriving in that window is not
   * delayed, it is gone.
   */
  async repairAlias(id: string): Promise<Address> {
    const address = await this.get(id);
    const domain = await this.domains.findById(address.domainId);
    if (!domain) throw new NotFoundError(`Domain ${address.domainId} not found`);

    if (!domain.providerDomainId) {
      throw new ConflictError(`Domain ${domain.name} has no provider record`);
    }

    if (!address.canSend && !address.providerAliasId) {
      throw new ConflictError(
        `${address.localPart}@${domain.name} is an inbound-only local route with ` +
          'no provider alias of its own — it is routed by the domain catch-all, ' +
          'so repair that instead.',
      );
    }

    const providerDomainId = domain.providerDomainId;
    const ingress = inboundIngressUrl();

    const existing = await this.provider.findAlias(
      providerDomainId,
      address.localPart,
    );

    const alias = existing
      ? await this.provider.updateAlias(existing.id, {
          domainId: providerDomainId,
          recipients: [ingress],
          enabled: address.enabled,
        })
      : await this.provider.createAlias({
          domainId: providerDomainId,
          localPart: address.localPart,
          recipients: [ingress],
          enabled: address.enabled,
          description: 'Managed by MailPiston',
        });

    return this.addresses.update(id, { providerAliasId: alias.id });
  }

  async delete(id: string): Promise<void> {
    const address = await this.get(id);

    if (address.providerAliasId) {
      const domain = await this.domains.findById(address.domainId);

      if (domain?.providerDomainId) {
        await this.provider.deleteAlias(
          address.providerAliasId,
          domain.providerDomainId,
        );
      }
    }

    await this.addresses.delete(id);
  }
}
