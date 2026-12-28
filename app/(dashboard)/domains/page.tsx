import { IntentLink as Link } from '@/components/layout/intent-link';

import { Icon } from '@/components/icon';
import { ListSearch } from '@/components/layout/list-search';
import { EmptyState, PageHeader } from '@/components/layout/page-shell';
import {
  numberedPageLinks,
  pageNumber,
  TablePagination,
} from '@/components/layout/pagination';
import {
  AddDomainForm,
  CopyButton,
  DriftBanner,
  RelayDomainButton,
  VerificationIssues,
  VerifyDomainButton,
  WebhookKeyForm,
} from '@/components/mail/domain-actions';
import { DomainMenu } from '@/components/mail/domain-menu';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { StatusBadge } from '@/components/ui/status-badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Accordion } from '@/components/ui/accordion';
import { matchesQuery, singleParam } from '@/lib/list-params';
import type { Domain, DomainDnsRecord } from '@/server/core/types';
import { listDomainsWithWebhookKeys } from '@/server/mail/domains/webhook-keys';
import { repositoriesFor } from '@/server/repositories';
import { requireOperatorPage } from '@/server/core/auth';
import { env } from '@/server/core/config';

export const metadata = { title: 'Domains · MailPiston' };

/**
 * `fallback` — no key stored; inbound is verified against the env variable.
 * `stored` — a key is stored and readable.
 * `unreadable` — a key is stored and will not decrypt, so the resolver skips
 * it and every inbound delivery for this domain fails verification. That is
 * what an encryption-key rotation leaves behind if the re-encryption pass is
 * skipped, and it is otherwise completely silent.
 */
type WebhookKeyState = 'missing' | 'fallback' | 'stored' | 'unreadable';
const PAGE_SIZE = 10;

const KEY_LABEL: Record<WebhookKeyState, string> = {
  missing: 'missing',
  fallback: 'legacy env fallback',
  stored: 'stored',
  unreadable: 'unreadable',
};

export default async function DomainsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId } = await requireOperatorPage();
  const params = await searchParams;
  const repositories = repositoriesFor(tenantId);
  const [domains, withKeys, latestRun] = await Promise.all([
    repositories.domains.list(),
    listDomainsWithWebhookKeys(tenantId),
    repositories.reconciliation.latestRun(),
  ]);

  // Three states, not two. A key that is stored but no longer decrypts is the
  // silent failure an encryption-key rotation leaves behind, and this is the
  // screen where it has to be visible.
  const keyState = new Map(
    withKeys.map(
      (row) => [row.domainId, row.readable ? 'stored' : 'unreadable'] as const,
    ),
  );

  // Findings only. An `ok` item means the sweep looked and was satisfied, which
  // belongs in the run summary rather than in a banner about problems.
  const items = latestRun
    ? await repositories.reconciliation.listItems(latestRun.id)
    : [];

  const findings = items
    .filter((item) => item.status !== 'ok')
    .map((item) => ({
      resourceId: item.resourceId,
      resourceType: item.resourceType,
      status: item.status,
      detail: item.detail,
    }));

  const domainNames = Object.fromEntries(
    domains.map((domain) => [domain.id, domain.name]),
  );
  const query = singleParam(params.q);
  const status = singleParam(params.status);
  const matching = domains.filter(
    (domain) =>
      (!status || (status === 'verified') === (domain.status === 'verified')) &&
      matchesQuery(query, domain.name),
  );
  const totalPages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const currentPage = Math.min(pageNumber(params.page), totalPages);
  const visibleDomains = matching.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );
  const pagination = numberedPageLinks({
    pathname: '/domains',
    params,
    page: currentPage,
    totalPages,
  });

  return (
    <>
      <PageHeader
        title="Domains"
        description="Add or import a domain, publish the records it shows you, then verify. Existing Forward Email domains are imported automatically."
        toolbar={
          <>
            <AddDomainForm />
            <ListSearch
              placeholder="Search domains"
              filters={[
                {
                  param: 'status',
                  label: 'DNS status',
                  all: 'Any DNS status',
                  options: [
                    { value: 'verified', label: 'Verified' },
                    { value: 'unverified', label: 'Not verified' },
                  ],
                },
              ]}
            />
          </>
        }
      />

      {/* Detected, never repaired on its own. The buttons inside are the only
          things that change provider configuration from a finding. */}
      <DriftBanner
        findings={findings}
        checkedAt={
          latestRun?.finishedAt
            ? latestRun.finishedAt.toISOString().replace('T', ' ').slice(0, 19)
            : null
        }
        domainNames={domainNames}
      />

      {domains.length === 0 ? (
        <EmptyState
          icon="domains"
          title="No domains yet"
          description="Add a throwaway domain first. Do not point a domain you care about at MailPiston until the pipeline has run end to end."
        />
      ) : matching.length === 0 ? (
        <EmptyState
          icon="domains"
          title="Nothing matches"
          description="Try another search, or clear the filters."
        />
      ) : (
        <div className="flex flex-col gap-5">
          {visibleDomains.map((domain) => (
            <DomainCard
              key={domain.id}
              domain={domain}
              webhookKey={keyState.get(domain.id) ?? (env.FORWARD_EMAIL_WEBHOOK_KEY ? 'fallback' : 'missing')}
            />
          ))}
          <TablePagination
            page={currentPage}
            itemCount={visibleDomains.length}
            noun="domain"
            previousHref={pagination.previousHref}
            nextHref={pagination.nextHref}
          />
        </div>
      )}
    </>
  );
}

/**
 * One domain, as three bands: identity, ingress key, DNS.
 *
 * The bands are separated by rules and have real padding between them. The
 * previous version packed all three into 12px rows, which made a domain name,
 * its status, a key state and a table of six records read as one undifferentiated
 * block — and the domain name, which is the thing you are looking for when
 * scanning, had the same weight as everything else.
 */
function DomainCard({
  domain,
  webhookKey,
}: {
  domain: Domain;
  webhookKey: WebhookKeyState;
}) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b px-5 py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <CardTitle className="font-mono text-base tracking-tight">
            {domain.name}
          </CardTitle>
          <StatusBadge status={domain.status} />
          {domain.catchAllAliasId ? (
            <StatusBadge status="catch-all" tone="info" label="Catch-all on" />
          ) : null}
          {domain.relayEnabled ? (
            <StatusBadge status="verified" tone="info" label="Replies on" />
          ) : null}
          <VerificationIssues issues={domain.verificationErrors} />
        </div>

        <div className="flex items-center gap-1.5">
          <Link
            href={`/connections?q=${domain.name}`}
            className="px-2 text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            See connections
          </Link>
          <VerifyDomainButton domainId={domain.id} />
          <DomainMenu
            domainId={domain.id}
            name={domain.name}
            hasCatchAll={Boolean(domain.catchAllAliasId)}
          />
        </div>
      </CardHeader>

      <CardContent className="border-b px-5 py-3.5">
        <p className="text-xs font-medium">
          Catch-all: {domain.catchAllAliasId ? 'on' : 'off'}
        </p>
        <p className="mt-0.5 max-w-3xl text-xs leading-relaxed text-muted-foreground">
          {domain.catchAllAliasId
            ? `Mail sent to any name at ${domain.name} reaches MailPiston, even names you never created. Only mail to addresses you created is kept. The rest is logged as rejected and dropped. This is about receiving only and never limits what you can send.`
            : `Only addresses you have created can receive mail. Anything sent to another name at ${domain.name} never reaches MailPiston. Turn it on from the menu above to see those attempts in Logs.`}
        </p>
      </CardContent>

      <CardContent className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5">
        <div className="min-w-0">
          <p className="text-xs font-medium">Replies from your own inbox</p>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {domain.relayEnabled
              ? `Mail for ${domain.name} can go to an inbox you read, and your reply is sent back out from the ${domain.name} address. Pausing stops new forwarding; replies to mail you already have still work.`
              : domain.status === 'verified'
                ? 'Turn this on to send mail for this domain to an inbox you read, and reply from there. It also turns on the catch-all, which the reply addresses need.'
                : 'Verify this domain before using it for personal-inbox replies.'}
          </p>
        </div>
        <RelayDomainButton
          domainId={domain.id}
          active={domain.relayEnabled}
          eligible={domain.status === 'verified'}
        />
      </CardContent>

      <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b px-5 py-3.5">
        <span className="text-xs font-medium">Forward Email verification key</span>
        <StatusBadge status={webhookKey} label={KEY_LABEL[webhookKey]} />

        <WebhookKeyForm
          domainId={domain.id}
          configured={webhookKey !== 'fallback'}
        />

        <p className="w-full text-xs leading-relaxed text-muted-foreground">
          This key authenticates Forward Email&apos;s delivery into MailPiston. Copy
          the “Webhook Signature Payload Verification Key” from Forward Email →
          My Account → Domains → Settings. Forward Email issues it; MailPiston
          cannot generate a matching key. The env fallback is for older Forward
          Email setups only. A mailbox destination needs no webhook secret;
          application webhooks have their own signing secret under Endpoints.
        </p>

        {webhookKey === 'unreadable' ? (
          <p className="w-full text-xs leading-relaxed text-destructive">
            Stored under a different encryption key, so it is being skipped.
            Inbound mail may fail verification unless the legacy env key still
            matches. Paste the key from Forward Email again to fix it.
          </p>
        ) : null}
      </CardContent>

      <CardContent className="px-5 py-4">
        <Accordion
          title={dnsTitle(domain.dnsRecords)}
          defaultOpen={
            domain.status !== 'verified' ||
            domain.dnsRecords.some((record) => !record.present)
          }
        >
          <div className="pt-4">
            <DnsRecords records={domain.dnsRecords} />
          </div>
        </Accordion>

        {domain.lastVerifiedAt ? (
          <>
            <Separator className="my-3.5" />
            <p className="text-xs text-muted-foreground">
              Last checked{' '}
              <time dateTime={domain.lastVerifiedAt.toISOString()}>
                {domain.lastVerifiedAt
                  .toISOString()
                  .replace('T', ' ')
                  .slice(0, 19)}{' '}
                UTC
              </time>
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * The DNS records, split by what they actually buy you.
 *
 * Receiving and sending fail differently and are fixed at different times.
 * MX and the verification TXT decide whether mail reaches MailPiston at all;
 * SPF, DKIM, the return path and DMARC decide whether mail *from* the domain is
 * accepted by the far end. A single undifferentiated table hides that — a
 * domain can be receiving perfectly while every message it sends lands in spam,
 * and both look like "some rows are green".
 *
 * Every value here is the provider's own, per-domain: the DKIM selector and
 * public key and the DMARC `rua` cannot be derived from a template, which is
 * the reason this table is worth showing at all rather than linking out to the
 * provider's console.
 */
function DnsRecords({ records }: { records: DomainDnsRecord[] }) {
  if (records.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No DNS records recorded yet. Run Verify to fetch them from the provider.
      </p>
    );
  }

  const receiving = records.filter((record) => RECEIVING.has(record.purpose));
  const sending = records.filter((record) => !RECEIVING.has(record.purpose));

  return (
    <div className="flex flex-col gap-6">
      <RecordGroup
        title="Receiving"
        caption="Until these are live, mail to this domain never reaches MailPiston."
        records={receiving}
      />
      <RecordGroup
        title="Sending"
        caption="Until these are live, mail sent from this domain is unauthenticated and will be filtered."
        records={sending}
      />
    </div>
  );
}

function dnsTitle(records: DomainDnsRecord[]): string {
  const missing = records.filter((record) => !record.present).length;
  if (records.length === 0) return 'DNS records';
  return missing === 0
    ? `DNS records: all ${records.length} published`
    : `DNS records: ${missing} of ${records.length} missing`;
}

const RECEIVING = new Set<DomainDnsRecord['purpose']>([
  'inbound',
  'verification',
]);

const PURPOSE_LABEL: Record<DomainDnsRecord['purpose'], string> = {
  inbound: 'Routes mail to Forward Email',
  verification: 'Proves you own the domain',
  spf: 'Authorises Forward Email to send as you',
  dkim: 'Signs your outgoing mail',
  'return-path': 'Where bounces come back to',
  dmarc: 'Tells receivers what to do with failures',
};

function RecordGroup({
  title,
  caption,
  records,
}: {
  title: string;
  caption: string;
  records: DomainDnsRecord[];
}) {
  if (records.length === 0) return null;

  const outstanding = records.filter((record) => !record.present).length;

  return (
    <section>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <h3 className="text-xs font-semibold tracking-wide uppercase">
          {title}
        </h3>
        <StatusBadge
          status={outstanding === 0 ? 'verified' : 'pending'}
          label={
            outstanding === 0 ? 'all published' : `${outstanding} outstanding`
          }
        />
        {outstanding > 0 ? (
          <span className="text-xs text-muted-foreground">{caption}</span>
        ) : null}
      </div>

      <Table className="mt-3">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="h-8 w-16 ps-0">Type</TableHead>
            <TableHead className="h-8 w-[22%]">Name</TableHead>
            <TableHead className="h-8">Value</TableHead>
            <TableHead className="h-8 w-[26%]">Purpose</TableHead>
            <TableHead className="h-8 w-16 text-right">Live</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((record, index) => (
            <TableRow key={`${record.type}-${record.name}-${index}`}>
              {/* `py-3` and `align-top` together: a DKIM value wraps to three
                  lines, and a vertically centred type column next to it floats
                  in the middle of nowhere. */}
              <TableCell className="py-3 ps-0 align-top font-mono text-muted-foreground">
                {record.type}
                {record.priority ? (
                  <span className="text-muted-foreground/60">
                    {' '}
                    {record.priority}
                  </span>
                ) : null}
              </TableCell>

              <TableCell className="py-3 align-top">
                <span className="flex items-start gap-1">
                  <code className="font-mono break-all">{record.name}</code>
                  <CopyButton value={record.name} />
                </span>
              </TableCell>

              <TableCell className="py-3 align-top">
                <span className="flex items-start gap-1">
                  {/* DKIM keys are ~400 characters and must be copied whole,
                      so the value wraps rather than truncating. */}
                  <code className="font-mono leading-relaxed break-all">
                    {record.value}
                  </code>
                  <CopyButton value={record.value} />
                </span>
              </TableCell>

              <TableCell className="py-3 align-top text-muted-foreground">
                {PURPOSE_LABEL[record.purpose] ?? record.purpose}
              </TableCell>

              <TableCell className="py-3 text-right align-top">
                <Icon
                  name={record.present ? 'verified' : 'pending'}
                  size={14}
                  className={
                    record.present
                      ? 'inline text-success'
                      : 'inline text-muted-foreground/50'
                  }
                  aria-label={record.present ? 'Present' : 'Not found'}
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}
