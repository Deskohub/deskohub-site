import { type Locale, locales, m } from "../../features/i18n";

export const portalOrigin = "https://www.deskohub.cz";
const barOrigin = "https://bar.deskohub.cz";
const workspaceOrigin = "https://workspace.deskohub.cz";

export type PortalAlternateLink = {
  href: string;
  hrefLang: Locale;
};

export type PortalMetadata = {
  alternateDefaultUrl?: string;
  alternates: PortalAlternateLink[];
  canonicalUrl?: string;
  lang: Locale;
  metaDescription: string;
  noindex?: boolean;
  title: string;
};

export function getLocalizedPortalUrl(locale: Locale) {
  return `${portalOrigin}/${locale}/`;
}

export function getPortalDestinations(locale: Locale) {
  return {
    barUrl: `${barOrigin}/${locale}`,
    workspaceUrl: `${workspaceOrigin}/${locale}`,
  };
}

export function getPortalMetadata(locale: Locale): PortalMetadata {
  return {
    alternateDefaultUrl: `${portalOrigin}/`,
    alternates: locales.map((alternateLocale) => ({
      href: getLocalizedPortalUrl(alternateLocale),
      hrefLang: alternateLocale,
    })),
    canonicalUrl: getLocalizedPortalUrl(locale),
    lang: locale,
    metaDescription: m.portalMetaDescription({}, { locale }),
    title: m.portalTitle({}, { locale }),
  };
}

export function getPortalNotFoundMetadata(locale: Locale): PortalMetadata {
  return {
    alternates: [],
    lang: locale,
    metaDescription: m.portalNotFoundMetaDescription({}, { locale }),
    noindex: true,
    title: m.portalNotFoundPageTitle({}, { locale }),
  };
}
