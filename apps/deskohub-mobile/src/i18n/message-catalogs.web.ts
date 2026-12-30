import { loadChunk } from "../platform/load-chunk";
import type { AppLocale } from "./app-locale";
import type { MessageCatalog } from "./message-catalogs.native";

// One file per locale, so a visit downloads only the languages it shows.
const importers: Record<AppLocale, () => Promise<MessageCatalog>> = {
  "en-US": () => import("./paraglide/messages/en-US.js"),
  "cs-CZ": () => import("./paraglide/messages/cs-CZ.js"),
  "de-DE": () => import("./paraglide/messages/de-DE.js"),
  "uk-UA": () => import("./paraglide/messages/uk-UA.js"),
  "sk-SK": () => import("./paraglide/messages/sk-SK.js"),
  "vi-VN": () => import("./paraglide/messages/vi-VN.js"),
  "hi-IN": () => import("./paraglide/messages/hi-IN.js"),
};

const catalogs = new Map<AppLocale, MessageCatalog>();
const loads = new Map<AppLocale, Promise<void>>();
const listeners = new Set<() => void>();

export const isCatalogLoaded = (locale: AppLocale): boolean =>
  catalogs.has(locale);

export const loadCatalog = (locale: AppLocale): Promise<void> => {
  const current = loads.get(locale);
  if (current !== undefined) return current;
  const load = loadChunk(importers[locale]).then((catalog) => {
    catalogs.set(locale, catalog);
    for (const listener of listeners) listener();
  });
  loads.set(locale, load);
  return load;
};

/**
 * The locale's messages. `AppLocaleProvider` shows a locale only once they
 * have loaded, so the fallback is for a read outside it: another loaded
 * locale's text rather than a crashed screen, while the right one loads.
 */
export const readCatalog = (locale: AppLocale): MessageCatalog | undefined => {
  const catalog = catalogs.get(locale);
  if (catalog !== undefined) return catalog;
  void loadCatalog(locale);
  return catalogs.values().next().value;
};

export const subscribeCatalogs = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
