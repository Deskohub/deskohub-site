type LocaleList<Locale extends string> = readonly Locale[];

const LANGUAGE_RANGE_PATTERN = /^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/;
const QUALITY_PARAM_PATTERN = /^q\s*=\s*(.*)$/i;

function normalizeLocaleSubtag(subtag: string): string {
  const trimmedSubtag = subtag.trim();
  if (/^[a-zA-Z]{4}$/.test(trimmedSubtag)) {
    return `${trimmedSubtag.slice(0, 1).toUpperCase()}${trimmedSubtag
      .slice(1)
      .toLowerCase()}`;
  }
  if (/^[a-zA-Z]{2}$/.test(trimmedSubtag) || /^\d{3}$/.test(trimmedSubtag)) {
    return trimmedSubtag.toUpperCase();
  }
  return trimmedSubtag;
}

export function normalizeLocaleTag(locale: string): string {
  const [languagePart, ...rest] = locale.trim().split("-");
  if (!languagePart) return locale;

  const language = languagePart.toLowerCase();
  if (rest.length === 0) return language;

  const [secondSubtag, ...tail] = rest;
  const region = secondSubtag ? normalizeLocaleSubtag(secondSubtag) : "";
  const suffix = tail
    .map((segment) => normalizeLocaleSubtag(segment))
    .filter((segment) => segment.length > 0)
    .join("-");

  return suffix.length > 0
    ? `${language}-${region}-${suffix}`
    : `${language}-${region}`;
}

/**
 * The Open Graph form of a locale, `language_TERRITORY` (`cs-CZ` becomes
 * `cs_CZ`), as `og:locale` and `og:locale:alternate` expect.
 */
export function toOpenGraphLocale(locale: string): string {
  return normalizeLocaleTag(locale).replaceAll("-", "_");
}

export function isLocale<Locale extends string>(
  locales: LocaleList<Locale>,
  value: string
): value is Locale {
  return locales.some((locale) => locale === value);
}

type ParsedAcceptLanguageEntry = {
  localeToken: string;
  normalizedLocaleToken: string;
  baseLanguage: string;
  quality: number;
  order: number;
};

function parseQualityParam(params: readonly string[]): number | undefined {
  for (const part of params) {
    const match = QUALITY_PARAM_PATTERN.exec(part.trim());
    if (!match) continue;

    const qualityText = match[1]?.trim() ?? "";
    if (!qualityText) return undefined;

    const quality = Number(qualityText);
    if (!Number.isFinite(quality) || quality <= 0) return undefined;

    return Math.min(quality, 1);
  }

  return 1;
}

export function parseAcceptLanguage(
  headerValue: string | null | undefined
): ParsedAcceptLanguageEntry[] {
  if (!headerValue) return [];

  const parsedEntries = headerValue
    .split(",")
    .map((token, index) => {
      const [rawLocaleToken = "", ...params] = token.trim().split(";");
      const localeToken = rawLocaleToken.trim();
      if (
        !localeToken ||
        localeToken === "*" ||
        !LANGUAGE_RANGE_PATTERN.test(localeToken)
      ) {
        return undefined;
      }

      const quality = parseQualityParam(params);
      if (quality === undefined) return undefined;

      const normalizedLocaleToken = normalizeLocaleTag(localeToken);
      const [baseLanguagePart] = normalizedLocaleToken.split("-");
      const baseLanguage = baseLanguagePart?.toLowerCase();
      if (!baseLanguage) return undefined;

      return {
        localeToken,
        normalizedLocaleToken,
        baseLanguage,
        quality,
        order: index,
      } satisfies ParsedAcceptLanguageEntry;
    })
    .filter((entry): entry is ParsedAcceptLanguageEntry => Boolean(entry));

  return parsedEntries.sort((left, right) => {
    if (right.quality !== left.quality) return right.quality - left.quality;
    return left.order - right.order;
  });
}

type ResolvePreferredLocaleOptions<Locale extends string> = {
  headerValue: string | null | undefined;
  locales: LocaleList<Locale>;
  preferredLanguageToLocale?: Partial<Record<string, Locale>>;
};

export function resolvePreferredLocale<Locale extends string>({
  headerValue,
  locales,
  preferredLanguageToLocale,
}: ResolvePreferredLocaleOptions<Locale>): Locale | undefined {
  const localeByNormalizedToken = new Map<string, Locale>();
  const localeByBaseLanguage = new Map<string, Locale>();

  for (const locale of locales) {
    const normalized = normalizeLocaleTag(locale);
    localeByNormalizedToken.set(normalized, locale);
    const baseLanguage = normalized.split("-")[0]?.toLowerCase();
    if (baseLanguage && !localeByBaseLanguage.has(baseLanguage)) {
      localeByBaseLanguage.set(baseLanguage, locale);
    }
  }

  for (const token of parseAcceptLanguage(headerValue)) {
    const directLocale = localeByNormalizedToken.get(
      token.normalizedLocaleToken
    );
    if (directLocale) return directLocale;

    const mappedLocale =
      preferredLanguageToLocale?.[token.baseLanguage] ??
      localeByBaseLanguage.get(token.baseLanguage);
    if (mappedLocale) return mappedLocale;
  }

  return undefined;
}

type ResolveLocaleInput<Locale extends string> = {
  localeFromUrl?: string;
  localeFromCookie?: string;
  localeFromPreferredLanguage?: Locale;
  locales: LocaleList<Locale>;
  fallbackLocale: Locale;
};

export function resolveLocaleFromPolicy<Locale extends string>({
  localeFromUrl,
  localeFromCookie,
  localeFromPreferredLanguage,
  locales,
  fallbackLocale,
}: ResolveLocaleInput<Locale>): Locale {
  if (localeFromUrl && isLocale(locales, localeFromUrl)) return localeFromUrl;
  if (localeFromCookie && isLocale(locales, localeFromCookie)) {
    return localeFromCookie;
  }
  if (localeFromPreferredLanguage) return localeFromPreferredLanguage;
  return fallbackLocale;
}
