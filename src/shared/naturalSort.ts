import i18n, { intlLocale } from '../i18n/index.ts';

let cachedCollator: { locale: string; collator: Intl.Collator } | null = null;

/** Cached locale-aware natural collator (`file2` before `file10`). */
export function naturalCollator(): Intl.Collator {
  const locale = intlLocale(i18n.language);
  if (cachedCollator?.locale !== locale) {
    cachedCollator = { locale, collator: new Intl.Collator(locale, { numeric: true }) };
  }
  return cachedCollator.collator;
}

/**
 * Compares two names in locale-aware natural numeric order, breaking numeric
 * ties like `file01` vs `file1` deterministically while keeping equal names at 0.
 */
export function compareNaturalNames(a: string, b: string, collator = naturalCollator()): number {
  const diff = collator.compare(a, b);
  if (diff !== 0) return diff;
  return a < b ? -1 : a > b ? 1 : 0;
}
