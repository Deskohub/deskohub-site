import { apiOrigin } from "../auth/auth-client";
import type { AppLocale } from "../i18n/app-locale";
import { openSitePage } from "./open-site-page";

/** Server-supplied return paths already include a locale. Static destinations need one. */
export async function openWorkspacePage(path: string, locale?: AppLocale) {
  const url = new URL(locale ? `/${locale}${path}` : path, apiOrigin);
  if (url.origin !== new URL(apiOrigin).origin)
    throw new Error("Expected a Workspace destination");
  return openSitePage(url.href, { failIfBlocked: true });
}
