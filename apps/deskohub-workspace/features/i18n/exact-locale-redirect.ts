import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import { localeConfig } from "@deskohub/i18n/locale-routing";
import { findExactLocalePathname } from "@deskohub/i18n/pathname";
import { NextResponse } from "next/server";
import { publicUrl } from "@/shared/deployment/public-origin";

// A page load whose locale prefix is in another letter case (`/en-us`) or a
// bare language the site serves (`/en`, `/cs`) moves permanently to the exact
// locale, whoever asks.
export const exactLocaleRedirect = (method: string, url: URL) => {
  if (method !== "GET" && method !== "HEAD") return undefined;
  const exactPathname = findExactLocalePathname(
    url.pathname,
    locales,
    localeConfig.preferredLanguageToLocale
  );
  if (!exactPathname) return undefined;

  const exactUrl = publicUrl(url);
  exactUrl.pathname = exactPathname;
  return NextResponse.redirect(exactUrl, 308);
};
