'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useTransition } from 'react';

import { Icon } from '@/components/icon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SearchableSelect } from '@/components/ui/searchable-select';

export interface ListFilter {
  param: string;
  label: string;
  /** Shown when nothing is chosen, e.g. "All domains". */
  all: string;
  options: Array<{ value: string; label: string }>;
}

const ANY = '__any__';
const DEBOUNCE_MS = 250;
/** Positions within the previous result set, meaningless in the next one. */
const POSITION_PARAMS = ['page', 'cursor', 'cursorTrail', 'id'];

/** Search and filters for a list page, kept in the URL so a view is a link. */
export function ListSearch({
  placeholder,
  filters = [],
}: {
  placeholder: string;
  filters?: ListFilter[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [pending, startTransition] = useTransition();

  useEffect(() => () => clearTimeout(timer.current), []);

  function apply(changes: Record<string, string>) {
    clearTimeout(timer.current);
    const next = new URLSearchParams(params);

    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    for (const key of POSITION_PARAMS) next.delete(key);

    const query = next.toString();
    startTransition(() =>
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false }),
    );
  }

  const typed = () => ({ q: input.current?.value.trim() ?? '' });
  const active =
    params.has('q') || filters.some((filter) => params.has(filter.param));

  return (
    <div
      role="search"
      className="flex w-full min-w-0 flex-wrap items-center gap-2"
      aria-busy={pending}
    >
      <div className="relative min-w-48 flex-1">
        <span className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground">
          <Icon
            name={pending ? 'pending' : 'search'}
            size={13}
            className={pending ? 'animate-spin' : undefined}
          />
        </span>
        <Input
          ref={input}
          type="search"
          defaultValue={params.get('q') ?? ''}
          placeholder={placeholder}
          aria-label={placeholder}
          className="w-full pl-7"
          onChange={() => {
            clearTimeout(timer.current);
            timer.current = setTimeout(() => apply(typed()), DEBOUNCE_MS);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              apply(typed());
            }
          }}
        />
      </div>

      {filters.map((filter) =>
        filter.options.length === 0 ? null : (
          <SearchableSelect
            key={filter.param}
            label={filter.label}
            options={[{ value: ANY, label: filter.all }, ...filter.options]}
            value={params.get(filter.param) ?? ANY}
            onValueChange={(value) =>
              apply({ ...typed(), [filter.param]: value === ANY ? '' : value })
            }
            className="min-w-32 max-w-56"
          />
        ),
      )}

      {active ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            if (input.current) input.current.value = '';
            apply({
              q: '',
              ...Object.fromEntries(filters.map((filter) => [filter.param, ''])),
            });
          }}
        >
          <Icon name="close" size={12} />
          Clear
        </Button>
      ) : null}
    </div>
  );
}
