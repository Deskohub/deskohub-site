// Re-export the message modules directly; Turbopack drops unused messages only
// when `m` is a namespace re-export, not a re-exported binding.
export * as m from "@deskohub/i18n/paraglide/messages";
export {
  baseLocale,
  isLocale,
  type Locale,
  locales,
} from "@deskohub/i18n/paraglide/runtime";
export { getWorkspaceAlternates } from "./alternates";
export type { LocalizedCopy } from "./localized-copy";
export { getWorkspacePageUrl } from "./page-url";
export { defaultPhoneRegion } from "./phone-region";
export {
  defaultLocale,
  getLocalizedPagePath,
  getUnprefixedPagePath,
  type StaticLocalizedPageRoute,
  withLocalePrefixAndSearch,
} from "./routing";
