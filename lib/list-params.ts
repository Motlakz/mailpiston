/** A repeated query parameter is a client mistake here, not a feature. */
export function singleParam(
  value: string | string[] | undefined,
): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.trim() || undefined;
}

/** Every word has to appear somewhere, in any order and in any field. */
export function matchesQuery(
  query: string | undefined,
  ...fields: Array<string | null | undefined>
): boolean {
  if (!query) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}
