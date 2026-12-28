import 'server-only';

import { env } from '@/server/core/config';
import { readRateLimitUsage } from '@/server/core/rate-limit';
import { sendUsageFor } from '@/server/core/tenancy/limits';
import type { Repositories } from '@/server/repositories';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RECENT_MS = 7 * DAY_MS;
/** Well past any provider timeout: nothing is still working on it. */
const STUCK_SEND_MS = 15 * 60 * 1000;
/** Well past the recovery sweep, so a row this late means retries have stopped. */
const STALLED_RETRY_MS = 2 * HOUR_MS;
const COUNT_CAP = 50;

export interface AttentionItem {
  id: string;
  level: 'warning' | 'critical';
  title: string;
  detail: string;
  href: string;
}

export interface UsageReading {
  id: string;
  label: string;
  used: number;
  limit: number;
}

/** 50% is worth knowing, 75% worth planning for, 90% about to stop mail. */
export function usageAlert(reading: UsageReading): AttentionItem | null {
  if (reading.limit <= 0) return null;

  const share = reading.used / reading.limit;
  const threshold = [0.9, 0.75, 0.5].find((step) => share >= step);
  if (threshold === undefined) return null;

  return {
    id: reading.id,
    level: threshold >= 0.9 ? 'critical' : 'warning',
    title:
      share >= 1
        ? `${reading.label} limit reached`
        : `${reading.label} at ${Math.floor(share * 100)}% of the limit`,
    detail:
      share >= 1
        ? `${reading.used} of ${reading.limit} used. More will not go out until the limit resets.`
        : `${reading.used} of ${reading.limit} used.`,
    href: '/settings',
  };
}

/**
 * What an operator would want to be told, most urgent first.
 *
 * Every item is something the system will not fix by itself. A delivery still
 * being retried is not listed; one that gave up is.
 */
export async function loadAttention(
  tenantId: string,
  repositories: Repositories,
  now = new Date(),
): Promise<AttentionItem[]> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const actor = `provider:${tenantId}` as const;

  const [monthly, daily, forwards, failed, stalled, queued, rejected] =
    await Promise.all([
      sendUsageFor(tenantId, repositories.emails),
      readRateLimitUsage(actor, '/egress/all', DAY_MS),
      readRateLimitUsage(actor, '/egress/personal-forward', DAY_MS),
      repositories.deliveries.countFailedSince(ago(RECENT_MS)),
      repositories.deliveries.listDue(ago(STALLED_RETRY_MS), COUNT_CAP),
      repositories.emails.list({
        direction: 'outbound',
        statuses: ['queued'],
        limit: COUNT_CAP,
      }),
      repositories.events.list({
        types: ['relay.reply_rejected'],
        since: ago(RECENT_MS),
        limit: COUNT_CAP,
      }),
    ]);

  const items: Array<AttentionItem | null> = [
    usageAlert({
      id: 'sends-month',
      label: 'Monthly sending',
      used: monthly.used,
      limit: monthly.limit,
    }),
    usageAlert({
      id: 'sends-day',
      label: 'Daily sending',
      used: daily,
      limit: env.OUTBOUND_DAILY_SEND_LIMIT,
    }),
    usageAlert({
      id: 'forwards-day',
      label: 'Daily inbox copies',
      used: forwards,
      limit: env.PERSONAL_FORWARD_DAILY_LIMIT,
    }),
  ];

  const stuck = queued.items.filter(
    (email) => email.createdAt < ago(STUCK_SEND_MS),
  ).length;

  if (stuck > 0) {
    items.push({
      id: 'sends-stuck',
      level: 'critical',
      title: `${counted(stuck, 'sent email')} never confirmed`,
      detail:
        'The mail service may or may not have sent it. Check with the recipient before sending again.',
      href: '/sent',
    });
  }

  if (stalled.length > 0) {
    items.push({
      id: 'retries-stalled',
      level: 'critical',
      title: `${counted(stalled.length, 'retry', 'retries')} overdue`,
      detail: 'Background retries may have stopped. Check that Inngest is connected.',
      href: '/endpoints',
    });
  }

  if (failed.inboxes > 0) {
    items.push({
      id: 'forwards-failed',
      level: 'warning',
      title: `${counted(failed.inboxes, 'email')} did not reach your inbox this week`,
      detail: 'The messages are safe in Mail. Open Endpoints to see why and retry.',
      href: '/endpoints',
    });
  }

  if (failed.webhooks > 0) {
    items.push({
      id: 'webhooks-failed',
      level: 'warning',
      title: `${counted(failed.webhooks, 'app delivery', 'app deliveries')} failed this week`,
      detail: 'Your app did not accept them after every retry. Open Endpoints to retry.',
      href: '/endpoints',
    });
  }

  if (rejected.items.length > 0) {
    items.push({
      id: 'replies-rejected',
      level: 'warning',
      title: `${counted(rejected.items.length, 'reply', 'replies')} from your inbox refused this week`,
      detail: 'These did not reach the customer. The log says why.',
      href: '/logs?type=relay.reply_rejected',
    });
  }

  return items
    .filter((item) => item !== null)
    .sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));
}

function counted(total: number, one: string, many = `${one}s`): string {
  return `${total >= COUNT_CAP ? `${COUNT_CAP}+` : total} ${total === 1 ? one : many}`;
}
