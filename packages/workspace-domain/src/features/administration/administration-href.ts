/**
 * An administration path without a locale prefix, optionally followed by a
 * query or fragment. The type proves only the prefix; build the path with
 * `administrationHref` so typecheck also proves the route exists.
 */
export type AdministrationHref =
  | "/admin"
  | `/admin/${string}`
  | `/admin?${string}`
  | `/admin#${string}`;
