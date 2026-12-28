import 'server-only';

/** `%term%` with LIKE's own wildcards escaped, so "50%_off" means itself. */
export function containsPattern(term: string): string {
  return `%${term.trim().replace(/[\\%_]/g, '\\$&')}%`;
}
