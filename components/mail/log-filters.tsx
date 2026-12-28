'use client';

import { ListSearch } from '@/components/layout/list-search';

export interface FilterOption {
  value: string;
  label: string;
}

/** URL-driven, so a filtered view can be pasted into an issue. */
export function LogFilters({
  eventTypes,
  addresses,
  endpoints,
}: {
  eventTypes: FilterOption[];
  addresses: FilterOption[];
  endpoints: FilterOption[];
}) {
  return (
    <ListSearch
      placeholder="Search senders, recipients, subjects, or errors"
      filters={[
        { param: 'type', label: 'Event type', all: 'All event types', options: eventTypes },
        { param: 'addressId', label: 'Address', all: 'All addresses', options: addresses },
        { param: 'endpointId', label: 'Endpoint', all: 'All endpoints', options: endpoints },
        { param: 'since', label: 'Time range', all: 'All time', options: SINCE_OPTIONS },
      ]}
    />
  );
}

const SINCE_OPTIONS: FilterOption[] = [
  { value: '1h', label: 'Last hour' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];
