import { localeCookieName } from "@deskohub/i18n/locale-routing";
import { type AppLocale, isAppLocale } from "./app-locale";
import { readLaunchLocale } from "./launch-locale";

/**
 * The locales whose messages a launch downloads: the one it shows, and the
 * one the site last showed in this browser (its locale cookie). A signed-in
 * customer's saved locale is usually the latter, so when the session confirms
 * it, its messages are there and the app doesn't show the browser's first.
 */
export const launchCatalogLocales = (): ReadonlyArray<AppLocale> => {
  const siteLocale = new URLSearchParams(
    document.cookie.replace(/;\s*/g, "&")
  ).get(localeCookieName);
  const locales = new Set([readLaunchLocale()]);
  if (isAppLocale(siteLocale)) locales.add(siteLocale);
  return Array.from(locales);
};
