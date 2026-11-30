import {
  baseLocale,
  localeByLanguage,
  type SupportedLocale,
  supportedLocales,
  unservedLanguageLocale,
  unstatedLanguageLocale,
} from "./locale-registry";
import { replaceLocaleInPathname } from "./pathname";

/**
 * The cookie the saved locale preference travels in. Paraglide's default
 * cookie name, which the Workspace Inlang project keeps.
 */
export const localeCookieName = "PARAGLIDE_LOCALE";

export const defaultLocale: SupportedLocale = baseLocale;

export const localeConfig = {
  locales: supportedLocales,
  unstatedLanguageLocale,
  unservedLanguageLocale,
  // Maps the browser's Accept-Language, not the saved locale preference, and
  // a bare language segment in the URL (`/en/faq`) by the language subtag.
  preferredLanguageToLocale: localeByLanguage,
} as const satisfies {
  readonly locales: readonly SupportedLocale[];
  readonly unstatedLanguageLocale: SupportedLocale;
  readonly unservedLanguageLocale: SupportedLocale;
  readonly preferredLanguageToLocale: Readonly<
    Partial<Record<string, SupportedLocale>>
  >;
};

const localeRouteSegment = "/[locale]";

/** A route template under the locale segment, such as `/[locale]/faq`. */
export type LocalizedRouteTemplate = `${typeof localeRouteSegment}/${string}`;

type RoutePathname<Route extends LocalizedRouteTemplate> =
  Route extends `${typeof localeRouteSegment}${infer Pathname}`
    ? Pathname
    : never;

type RouteParamName<Pathname extends string> =
  Pathname extends `${string}[${infer Name}]${infer Rest}`
    ? Name | RouteParamName<Rest>
    : never;

type FilledPathname<Pathname extends string> =
  Pathname extends `${infer Head}[${string}]${infer Rest}`
    ? `${Head}${string}${FilledPathname<Rest>}`
    : Pathname;

/** The path a route builds to, with each `[param]` segment filled. */
export type UnprefixedRoutePath<Route extends LocalizedRouteTemplate> =
  FilledPathname<RoutePathname<Route>>;

/** The values a route's `[param]` segments take; a static route takes none. */
export type LocalizedRouteParams<Route extends LocalizedRouteTemplate> = [
  RouteParamName<RoutePathname<Route>>,
] extends [never]
  ? []
  : [
      params: Readonly<
        Record<RouteParamName<RoutePathname<Route>>, string | number>
      >,
    ];

const routeParamSegment = /\[([^\]]+)\]/g;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `path` is `route`'s unprefixed pathname with every `[param]` filled. */
const fillsRoute = <Route extends LocalizedRouteTemplate>(
  route: Route,
  path: string
): path is UnprefixedRoutePath<Route> =>
  new RegExp(
    `^${route
      .slice(localeRouteSegment.length)
      .split(routeParamSegment)
      .filter((_, index) => index % 2 === 0)
      .map(escapeRegExp)
      .join(".*")}$`,
    "s"
  ).test(path);

/**
 * Builds a path without a locale prefix from a route template, filling each
 * `[param]` segment with its encoded value. An app narrows `Route` to the
 * routes it generates.
 */
export const getUnprefixedRoutePath = <Route extends LocalizedRouteTemplate>(
  route: Route,
  ...[params]: LocalizedRouteParams<Route>
): UnprefixedRoutePath<Route> => {
  const values: Readonly<Record<string, string | number>> = params ?? {};
  const path = route
    .slice(localeRouteSegment.length)
    .replace(routeParamSegment, (_, name: string) =>
      encodeURIComponent(values[name] ?? "")
    );
  if (!fillsRoute(route, path)) {
    throw new Error(`The filled path ${path} does not match ${route}.`);
  }
  return path;
};

/** Builds a localized path from a route template, each `[param]` filled. */
export const getLocalizedRoutePath = <Route extends LocalizedRouteTemplate>(
  locale: SupportedLocale,
  route: Route,
  ...params: LocalizedRouteParams<Route>
): string => `/${locale}${getUnprefixedRoutePath(route, ...params)}`;

export const withLocalePrefixAndSearch = (
  pathname: string,
  locale: SupportedLocale,
  searchParams: Pick<URLSearchParams, "toString"> | string
): string => {
  const localizedPathname = replaceLocaleInPathname(
    pathname,
    locale,
    supportedLocales
  );
  const rawSearchString = String(searchParams);
  const searchString = rawSearchString.startsWith("?")
    ? rawSearchString.slice(1)
    : rawSearchString;

  if (!searchString) {
    return localizedPathname;
  }

  return `${localizedPathname}?${searchString}`;
};
