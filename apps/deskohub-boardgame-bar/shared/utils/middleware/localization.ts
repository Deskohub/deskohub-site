import { resolvePreferredLocale } from "@deskohub/i18n/core";
import {
  getLocalizedRedirectPathname,
  shouldRedirectForMissingLocale,
} from "@deskohub/i18n/next";
import { type NextRequest, NextResponse } from "next/server";
import {
  assertIsLocale,
  baseLocale,
  cookieName,
  isLocale,
  type Locale,
  locales,
} from "@/features/i18n";
import type { MiddlewareFactory } from "@/shared/utils/middleware-chain";

const redirectCacheControl = "private, no-store, max-age=0";

function resolveRedirectLocale(req: NextRequest): Locale {
  const cookieLocale = req.cookies.get(cookieName)?.value;
  if (cookieLocale && isLocale(cookieLocale)) {
    return assertIsLocale(cookieLocale);
  }

  return (
    resolvePreferredLocale({
      headerValue: req.headers.get("accept-language"),
      locales,
    }) ?? baseLocale
  );
}

export const localizationMiddleware: MiddlewareFactory =
  (next) => async (req, event, incomingResponse) => {
    if (!shouldRedirectForMissingLocale(req.nextUrl.pathname, locales)) {
      return next(req, event, incomingResponse);
    }

    const locale = resolveRedirectLocale(req);
    const localizedPath = getLocalizedRedirectPathname(
      req.nextUrl.pathname,
      locale,
      locales
    );
    const redirectUrl = new URL(localizedPath, req.url);
    redirectUrl.search = req.nextUrl.search;

    const response = NextResponse.redirect(redirectUrl);
    response.headers.set("cache-control", redirectCacheControl);
    response.headers.set("vary", "Accept-Language, Cookie");
    return response;
  };
