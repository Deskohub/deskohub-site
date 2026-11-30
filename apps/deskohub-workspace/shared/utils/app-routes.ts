/**
 * The route templates the app serves. The app registers the route unions
 * Next generates from its app directory in `app-routes.d.ts`, so modules
 * that read these types stay free of generated files while typecheck still
 * proves each route exists.
 *
 * @public
 */
// biome-ignore lint/suspicious/noEmptyInterface: the app fills it by declaration merging.
export interface AppRouteRegistry {}

type RegisteredRoute<Key extends string> =
  AppRouteRegistry extends Record<Key, infer Route extends string>
    ? Route
    : never;

/** A page template, such as `/[locale]/faq`. */
export type AppPageRoute = RegisteredRoute<"pages">;

/** A route handler template, such as `/[locale]/opengraph-image`. */
export type AppRouteHandlerRoute = RegisteredRoute<"routeHandlers">;
