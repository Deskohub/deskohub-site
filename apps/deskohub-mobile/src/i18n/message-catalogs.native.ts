import type { AppLocale } from "./app-locale";

/** One locale's compiled messages by key, each taking its inputs. */
export type MessageCatalog = typeof import("./paraglide/messages/en-US.js");

// The bundle holds every locale; one is evaluated when its first message is
// read, so a launch evaluates only the locale it shows.
const catalogs: Record<AppLocale, () => MessageCatalog> = {
  "en-US": () => require("./paraglide/messages/en-US.js"),
  "cs-CZ": () => require("./paraglide/messages/cs-CZ.js"),
  "de-DE": () => require("./paraglide/messages/de-DE.js"),
  "uk-UA": () => require("./paraglide/messages/uk-UA.js"),
  "sk-SK": () => require("./paraglide/messages/sk-SK.js"),
  "vi-VN": () => require("./paraglide/messages/vi-VN.js"),
  "hi-IN": () => require("./paraglide/messages/hi-IN.js"),
};

/** The locale's messages, or `undefined` while none have loaded (web only). */
export const readCatalog = (locale: AppLocale): MessageCatalog | undefined =>
  catalogs[locale]();

export const isCatalogLoaded = (_locale: AppLocale): boolean => true;

/** Loads a locale's messages. Resolves once `isCatalogLoaded`. */
export const loadCatalog = (_locale: AppLocale): Promise<void> =>
  Promise.resolve();

/** Notified when a locale's messages have loaded. */
export const subscribeCatalogs =
  (_listener: () => void): (() => void) =>
  () =>
    undefined;
