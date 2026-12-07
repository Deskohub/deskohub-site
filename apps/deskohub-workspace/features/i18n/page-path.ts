import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  getLocalizedRoutePath,
  getUnprefixedRoutePath,
  type LocalizedRouteParams as LocalizedRouteTemplateParams,
  type localeRouteSegment,
  type UnprefixedRoutePath as UnprefixedRouteTemplatePath,
} from "@deskohub/i18n/locale-routing";
import type {
  AppPageRoute,
  AppRouteHandlerRoute,
} from "@/shared/utils/app-routes";

export type StaticLocalizedPageRoute = Exclude<
  Extract<AppPageRoute, `${typeof localeRouteSegment}/${string}`>,
  `${typeof localeRouteSegment}/${string}[${string}`
>;

/**
 * A page or route handler Next generated under the locale segment, except
 * catch-all routes, which a path builder can't fill.
 */
export type LocalizedRoute = Exclude<
  Extract<
    AppPageRoute | AppRouteHandlerRoute,
    `${typeof localeRouteSegment}/${string}`
  >,
  `${string}[...${string}` | `${string}[[...${string}`
>;

/** The path a route builds to, with each `[param]` segment filled. */
export type UnprefixedRoutePath<Route extends LocalizedRoute> =
  UnprefixedRouteTemplatePath<Route>;

/** The values a route's `[param]` segments take; a static route takes none. */
export type LocalizedRouteParams<Route extends LocalizedRoute> =
  LocalizedRouteTemplateParams<Route>;

/**
 * Builds a path without a locale prefix to a page or route handler Next
 * generated from the app directory, filling each `[param]` segment with its
 * encoded value, so typecheck proves the route exists and every parameter is
 * given. The proxy redirects it to the visitor's locale; place it under a
 * locale with `getLocalizedPagePath` instead when the locale is known.
 */
export const getUnprefixedPagePath: <Route extends LocalizedRoute>(
  route: Route,
  ...params: LocalizedRouteParams<Route>
) => UnprefixedRoutePath<Route> = getUnprefixedRoutePath;

/**
 * Builds a localized path to a page or route handler Next generated from the
 * app directory, with each `[param]` segment filled and encoded, so typecheck
 * proves the route exists and every parameter is given.
 */
export const getLocalizedPagePath: <Route extends LocalizedRoute>(
  locale: SupportedLocale,
  route: Route,
  ...params: LocalizedRouteParams<Route>
) => string = getLocalizedRoutePath;
