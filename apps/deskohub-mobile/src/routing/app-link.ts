import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { withoutCallbackCredentials } from "../auth/native-handoff-request";

/**
 * Maps an incoming https App Link to the app route Expo Router should open.
 *
 * - The Workspace serves the web app under /app/, and the native app claims
 *   the same /app/ links (a magic link opened from a mail app). Expo Router
 *   applies its `/app` base URL only on web, so on native such a link arrives
 *   as `/app/<route>` and matches no route. It maps to `<route>`, keeping the
 *   query and hash but no sign-in credential for a route that doesn't read
 *   one, such as a callback address that was cut off.
 * - The app also claims some website pages (app.config.ts lists them), with or
 *   without a locale tag as the first segment. Each maps to the app screen
 *   showing the same thing, without the query and hash: the access page's
 *   `accessToken` must stay out of the app's route, logs and analytics. A
 *   claimed page whose path the app can't read opens the app's start. An
 *   Unlimited pass shares the access page's address; its token's name alone
 *   tells the two apart.
 *
 * Anything else passes through unchanged.
 */
const webBasePath = "/app";

/** The app routes that read a sign-in credential from their address. */
const credentialRoutes: ReadonlySet<string> = new Set([
  "/auth/callback",
  "/sign-in",
]);

const siteAccountRoutes: Readonly<Record<string, `/${string}`>> = {
  "/account/reservations": "/reservations",
  "/account/referrals": "/account/referrals",
  "/account/profile": "/account/profile",
  "/account/security": "/account/security",
  "/account/assistants": "/account/assistants",
  "/account/billing": "/account/billing",
  "/account/danger": "/account/danger",
};
const siteAccessPath = "/reservation/access/";
/** The website's `unlimitedAccessTokenQueryParam`. */
const passAccessTokenParam = "passAccessToken";
/** Also true for the start of the name, as in a link that was cut off there. */
const isPassAccessToken = (name: string): boolean =>
  name !== "" && passAccessTokenParam.startsWith(name);
const localeTags: ReadonlySet<string> = new Set(supportedLocales);

/** The site path without its locale tag, if it has one. */
const withoutLocale = (pathname: string): string => {
  const [, first = "", ...rest] = pathname.split("/");
  return localeTags.has(first) ? `/${rest.join("/")}` : pathname;
};

const siteRoute = ({ pathname, searchParams }: URL): string | undefined => {
  const path = withoutLocale(pathname);
  const accountRoute = siteAccountRoutes[path];
  if (accountRoute !== undefined) return accountRoute;
  if (!path.startsWith(siteAccessPath)) return undefined;
  const id = path.slice(siteAccessPath.length).replace(/\/$/, "");
  if (id === "" || id.includes("/")) return "/";
  return [...searchParams.keys()].some(isPassAccessToken)
    ? `/passes/access/${id}`
    : `/reservations/${id}/access`;
};

export const appLinkRoute = (path: string): string => {
  let url: URL;
  try {
    url = new URL(path);
  } catch {
    return path;
  }
  if (url.protocol !== "https:") return path;
  if (
    url.pathname === webBasePath ||
    url.pathname.startsWith(`${webBasePath}/`)
  ) {
    const route = url.pathname.slice(webBasePath.length) || "/";
    const address = `${route}${url.search}${url.hash}`;
    return credentialRoutes.has(route.replace(/\/$/, ""))
      ? address
      : withoutCallbackCredentials(`${url.origin}${address}`);
  }
  return siteRoute(url) ?? path;
};
