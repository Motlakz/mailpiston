import { describe, expect, it, vi } from 'vitest';

import type { Repositories } from '@/server/repositories';

vi.mock('@/server/core/tenancy/limits', () => ({
  sendUsageFor: async () => ({ used: 0, limit: 1000 }),
}));
vi.mock('@/server/core/rate-limit', () => ({ readRateLimitUsage: async () => 0 }));
vi.mock('@/server/repositories', () => ({}));

const { loadAttention, usageAlert } = await import('./attention');

const NOW = new Date('2026-12-28T12:00:00Z');

function repositoriesWith(found: {
  inboxes?: number;
  webhooks?: number;
  stalled?: number;
  queuedAt?: string[];
  rejected?: number;
}): Repositories {
  return {
    deliveries: {
      countFailedSince: async () => ({
        inboxes: found.inboxes ?? 0,
        webhooks: found.webhooks ?? 0,
      }),
      listDue: async () => Array(found.stalled ?? 0).fill({}),
    },
    emails: {
      list: async () => ({
        items: (found.queuedAt ?? []).map((at) => ({ createdAt: new Date(at) })),
      }),
    },
    events: { list: async () => ({ items: Array(found.rejected ?? 0).fill({}) }) },
  } as unknown as Repositories;
}

describe('usage alerts', () => {
  const at = (used: number) => usageAlert({ id: 'x', label: 'Daily sending', used, limit: 200 });

  it('speaks up at 50, 75 and 90 percent, and not before', () => {
    expect(at(99)).toBeNull();
    expect(at(100)).toMatchObject({ level: 'warning', title: 'Daily sending at 50% of the limit' });
    expect(at(150)?.level).toBe('warning');
    expect(at(180)?.level).toBe('critical');
    expect(at(200)?.title).toBe('Daily sending limit reached');
  });
});

describe('loadAttention', () => {
  it('is silent when nothing needs a person', async () => {
    expect(await loadAttention('ten_test', repositoriesWith({}), NOW)).toEqual([]);
  });

  it('lists what stopped mail before what merely failed', async () => {
    const items = await loadAttention(
      'ten_test',
      repositoriesWith({ inboxes: 1, webhooks: 2, stalled: 1, rejected: 1 }),
      NOW,
    );

    expect(items.map((item) => item.id)).toEqual([
      'retries-stalled',
      'forwards-failed',
      'webhooks-failed',
      'replies-rejected',
    ]);
    expect(items[1].title).toBe('1 email did not reach your inbox this week');
  });

  it('does not call a send stuck while it may still be in flight', async () => {
    const items = await loadAttention(
      'ten_test',
      repositoriesWith({ queuedAt: ['2026-12-28T11:59:00Z', '2026-12-28T11:00:00Z'] }),
      NOW,
    );

    expect(items.map((item) => item.title)).toEqual(['1 sent email never confirmed']);
  });
});
