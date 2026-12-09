import {
  getLocaleFromRequestPathname,
  getLocalizedRedirectPathname,
  setLocaleCookie,
} from "@deskohub/i18n/next";
import {
  pathnameHasLocale,
  stripLocaleFromPathname,
} from "@deskohub/i18n/pathname";
import { findLegalDocumentOfPathname } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { getSessionCookie } from "better-auth/cookies";
import { Result } from "effect";
import {
  type MiddlewareConfig,
  type NextRequest,
  NextResponse,
} from "next/server";
import { resolveCustomerAgentConnectStep } from "@/features/account/customer-agent-routes";
import {
  findLegacyAccountSectionRedirect,
  getAccountSignInPath,
} from "@/features/account/routes";
import { administrationRequestPathHeader } from "@/features/administrators/administration-request-path";
import type { Locale } from "@/features/i18n";
import { exactLocaleRedirect } from "@/features/i18n/exact-locale-redirect";
import { resolveWorkspaceLocale } from "@/features/i18n/locale-resolution";
import {
  getLocalizedPagePath,
  localeCookieName,
  locales,
} from "@/features/i18n/routing";
import { getInAppLegalDocumentPath } from "@/features/legal/legal-document-path";
import { entryPackCheckoutPath } from "@/features/passes/routes";
import { unlimitedAccessTokenQueryParam } from "@/features/passes/unlimited-access";
import {
  findLocalizedPublicPage,
  getPageMarkdownRoutePath,
  getUnmatchedPageMarkdownRoutePath,
  prefersMarkdown,
} from "@/features/public-pages/page-markdown-negotiation";
import {
  findSharedReferralCodeToRemember,
  referralCodeCookieName,
} from "@/features/referrals/referral-code-cookie";
import { env } from "./env";
import { appendVercelPreviewProtectionBypass } from "./features/checkout/backend/checkout/vercel-preview-protection-bypass";
import {
  reservationAccessTokenQueryParam,
  reservationInvitationTokenQueryParam,
} from "./features/reservation/reservation-access-token";
import { classifyAgentTraffic } from "./shared/agent-traffic/agent-traffic";
import { scheduleAgentPageRequest } from "./shared/backend/agent-traffic/agent-page-request";
import { resolveWorkspaceRuntimeCallbackOrigin } from "./shared/backend/config/workspace-url.config";
import { withRequestPathname } from "./shared/backend/utils/request-pathname";
import { addressedOrigin } from "./shared/deployment/addressed-origin";
import {
  containerPublicOrigin,
  publicUrl,
  withOrigin,
} from "./shared/deployment/public-origin";
import { isUnmatchedLocalePath } from "./shared/utils/locale-routes";
import { isOpenedFromApp } from "./shared/utils/opened-from-app";
import { markPrivateResponse } from "./shared/utils/private-response";
import { workspaceSiteOrigin } from "./shared/utils/site-constants";

const decodePathname = (pathname: string) => {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
};

// The administration lives under the locale segment, and its unprefixed URLs
// redirect there. Any first or second segment naming it counts, whatever the
// prefix and however it is encoded, so no spelling of an administration URL
// skips the sign-in redirect or the private cache headers.
const isAdministrationPath = (pathname: string) => {
  const [first, second] = decodePathname(pathname).split("/").slice(1, 3);
  return first === "admin" || second === "admin";
};

const markAdministrationResponse = <T extends Response>(response: T) => {
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.append("Vary", "Cookie");
  return response;
};

const isPrivateReservationPath = (pathname: string) =>
  pathname.includes("/reservation/status/") ||
  pathname.includes("/reservation/access/") ||
  pathname.includes("/reservation/invoice/");

const hasReservationCapabilityToExchange = (request: NextRequest) =>
  request.method === "GET" &&
  isPrivateReservationPath(request.nextUrl.pathname) &&
  (request.nextUrl.searchParams.has(reservationAccessTokenQueryParam) ||
    request.nextUrl.searchParams.has(reservationInvitationTokenQueryParam) ||
    request.nextUrl.searchParams.has(unlimitedAccessTokenQueryParam));

const isAccountPath = (pathname: string) => /\/account(\/|$)/.test(pathname);

const isPrivateAccountPath = (pathname: string) =>
  isAccountPath(pathname) || /\/auth(\/|$)/.test(pathname);

const isPrivatePagePath = (pathname: string) =>
  isPrivateReservationPath(pathname) || isPrivateAccountPath(pathname);

const isEntryPackOrderRequest = ({ nextUrl }: NextRequest) =>
  nextUrl.searchParams.has("order") &&
  stripLocaleFromPathname(nextUrl.pathname, locales) === entryPackCheckoutPath;

// Outside the account and the administration, a dotted path reaches the proxy
// only for the exact-locale redirect.
const isFileLikePath = (pathname: string) =>
  pathname.includes(".") &&
  !isAccountPath(pathname) &&
  !isAdministrationPath(pathname);

const isPageLoad = (request: NextRequest) =>
  request.method === "GET" || request.method === "HEAD";

const isServerAction = (request: NextRequest) =>
  request.method === "POST" && request.headers.has("next-action");

/**
 * Hands a request on to its render. An account render receives its pathname,
 * which the account sections' layout checks before it renders the account
 * page; other renders receive the request's own headers when the proxy changed
 * them.
 */
const continueRequest = (
  request: NextRequest,
  { headersChanged }: { readonly headersChanged: boolean }
) => {
  if (isAccountPath(request.nextUrl.pathname)) {
    return NextResponse.next({
      request: { headers: withRequestPathname(request) },
    });
  }
  return headersChanged
    ? NextResponse.next({ request: { headers: request.headers } })
    : NextResponse.next();
};

/**
 * A real top-level page load. Speculative and router requests never take the
 * first-link slot: non-GET requests; Next.js router requests (`rsc`,
 * `next-router-state-tree`) and prefetches (`next-router-prefetch`,
 * `next-router-segment-prefetch`, as Next.js 16 sends them); browser
 * speculative loads (`Sec-Purpose`, or the legacy `Purpose`, naming prefetch
 * or prerender); and, when the browser reports it, anything that is not a
 * document load.
 */
const isDocumentNavigation = (request: NextRequest) => {
  if (request.method !== "GET") return false;
  const { headers } = request;
  if (isRouterRequest(headers) || isSpeculativeLoad(headers)) return false;
  const destination = headers.get("sec-fetch-dest");
  return destination === null || destination === "document";
};

const routerRequestHeaders = [
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
] as const;

// A Next.js router request or prefetch rather than a page load.
const isRouterRequest = (headers: Headers) =>
  routerRequestHeaders.some((name) => headers.has(name));

// A browser prefetch or prerender, named by `Sec-Purpose` or the legacy
// `Purpose`.
const isSpeculativeLoad = (headers: Headers) => {
  const purpose = `${headers.get("sec-purpose") ?? ""};${headers.get("purpose") ?? ""}`;
  return /prefetch|prerender/i.test(purpose);
};

/**
 * The shared referral code a real page load carries while the browser
 * remembers none yet. The proxy cannot read the referrals feature flag, so it
 * never stores the code: it only hands it to this request's own render, whose
 * gated reader ignores it while the program is withheld. The shown page's
 * gated `RememberSharedReferralCode` remembers it.
 */
const findSharedReferralCodeOfNavigation = (request: NextRequest) =>
  isDocumentNavigation(request)
    ? findSharedReferralCodeToRemember(
        request.nextUrl.searchParams,
        request.cookies
      )
    : undefined;

// Only page requests from a browser holding a session cookie can carry a saved
// locale preference, so guests and router prefetches never load the reader or
// touch the database. Prefetched links already share the page's locale. The
// cookie check is Better Auth's optimistic presence test; the reader then
// validates the session through Better Auth. A reader that fails to load
// counts as no preference, like a failed read.
//
// Accepted side effect of the local read (`WORKSPACE_ACCOUNT_TRANSPORT=local`;
// the Workspace backend's read sets no cookie on this response): for a
// correctly signed cookie of an expired or revoked session, Better Auth's
// `getSession` deletes the expired session row and expires the cookie through
// `nextCookies`. Next then replaces this response's Set-Cookie with that
// expiry, so the locale cookie is not refreshed on this one response; the URL
// still carries the locale, and the next (guest) request sets the cookie
// again.
const pageLocalePreference = async (request: NextRequest) => {
  if (
    !isPageLoad(request) ||
    request.headers.has("next-router-prefetch") ||
    !getSessionCookie(request)
  ) {
    return undefined;
  }

  try {
    const { readPageLocalePreference } = await import(
      "./features/i18n/server/page-locale-preference.server"
    );
    return await readPageLocalePreference(request.headers, request.nextUrl);
  } catch {
    return undefined;
  }
};

// Places a page request on the URL the Workspace locale chain resolves.
// `forwardRequestHeaders` passes headers the proxy set on the request on to
// the page.
async function localizedPageResponse(
  request: NextRequest,
  { forwardRequestHeaders = false } = {}
) {
  const localeFromUrl = getLocaleFromRequestPathname(request, locales);

  // An access capability is bound to its original locale. Exchange it before
  // any preference redirect moves the request elsewhere.
  if (localeFromUrl && hasReservationCapabilityToExchange(request)) {
    const { exchangeReservationCapability } = await import(
      "./features/reservation/backend/reservation-capability-exchange"
    );
    return exchangeReservationCapability(request, localeFromUrl);
  }

  // A verified checkout continuation keeps its issued locale. The saved
  // preference applies everywhere else.
  const savedPreference = await pageLocalePreference(request);
  const resolvedLocale = resolveWorkspaceLocale(
    {
      pathname: request.nextUrl.pathname,
      cookies: request.cookies,
      headers: request.headers,
    },
    savedPreference
  );

  return localeFromUrl === resolvedLocale
    ? resolvedLocalePageResponse(request, resolvedLocale, {
        forwardRequestHeaders,
      })
    : localeRedirectResponse(request, resolvedLocale, { savedPreference });
}

// The URL already names the resolved locale, so the page renders there: as
// Markdown when a public page's request prefers it, as a Markdown 404 when
// no page serves a request that prefers Markdown, or redirected when it is
// a retired account section link.
const resolvedLocalePageResponse = (
  request: NextRequest,
  locale: Locale,
  { forwardRequestHeaders }: { readonly forwardRequestHeaders: boolean }
) => {
  const sectionRedirect = findLegacyAccountSectionRedirect(
    locale,
    publicUrl(request.url)
  );
  if (sectionRedirect) {
    const response = markPrivateResponse(
      NextResponse.redirect(sectionRedirect)
    );
    setLocaleCookie(response, localeCookieName, locale);
    return response;
  }

  const publicPage = findLocalizedPublicPage(request.nextUrl.pathname);
  if (publicPage && requestsPageMarkdown(request)) {
    recordAgentPageRequest(request, locale);
    return NextResponse.rewrite(
      new URL(
        getPageMarkdownRoutePath(publicPage.locale, publicPage.pathname),
        request.url
      )
    );
  }
  const notFoundMarkdown = unmatchedPathMarkdownResponse(request);
  if (notFoundMarkdown) {
    recordAgentPageRequest(request, locale);
    setLocaleCookie(notFoundMarkdown, localeCookieName, locale);
    return notFoundMarkdown;
  }

  const response =
    inAppLegalDocumentResponse(request, locale) ??
    continuePageRequest(request, locale, { forwardRequestHeaders });
  // The same URL answers with Markdown when `Accept` prefers it, as a public
  // page or as the 404 of a path no page serves.
  if (publicPage || isUnmatchedPagePath(request.nextUrl.pathname)) {
    response.headers.append("Vary", "Accept");
  }
  if (isPrivatePagePath(request.nextUrl.pathname)) {
    markPrivateResponse(response);
  } else if (isEntryPackOrderRequest(request)) {
    // The action needs the referring checkout URL to verify the issued locale.
    markPrivateResponse(response, "same-origin");
  }
  setLocaleCookie(response, localeCookieName, locale);
  return response;
};

// Outside the administration, a localized path no page or route handler
// serves renders the HTML not-found page.
const isUnmatchedPagePath = (pathname: string) =>
  !isAdministrationPath(pathname) &&
  pathnameHasLocale(pathname, locales) &&
  isUnmatchedLocalePath(pathname);

// A page load that prefers Markdown, for a path no page serves, gets the
// Markdown 404 instead of the HTML not-found page, under the cache policy
// the HTML page would have.
const unmatchedPathMarkdownResponse = (request: NextRequest) => {
  const { pathname } = request.nextUrl;
  if (!requestsPageMarkdown(request) || !isUnmatchedPagePath(pathname)) {
    return undefined;
  }
  const response = NextResponse.rewrite(
    new URL(getUnmatchedPageMarkdownRoutePath(pathname), request.url)
  );
  return isPrivatePagePath(pathname) ? markPrivateResponse(response) : response;
};

// A legal document the mobile app opened (`native=1`) renders without the
// site's header, footer and consent banner. The URL keeps its query, which
// the app's variant carries on to the other legal documents it links.
const inAppLegalDocumentResponse = (request: NextRequest, locale: Locale) => {
  if (!isOpenedFromApp(request.nextUrl.searchParams)) return undefined;
  const legalDocument = findLegalDocumentOfPathname(request.nextUrl.pathname);
  if (!legalDocument) return undefined;

  recordAgentPageRequest(request, locale);
  const inAppUrl = request.nextUrl.clone();
  inAppUrl.pathname = getInAppLegalDocumentPath(
    locale,
    legalDocument.documentKey
  );
  return NextResponse.rewrite(inAppUrl);
};

// Hands a page load on to its render with the shared referral code its URL
// carries, recording it when an agent made it.
const continuePageRequest = (
  request: NextRequest,
  locale: Locale,
  { forwardRequestHeaders }: { readonly forwardRequestHeaders: boolean }
) => {
  const sharedReferralCode = findSharedReferralCodeOfNavigation(request);
  if (sharedReferralCode) {
    request.cookies.set(referralCodeCookieName, sharedReferralCode);
  }
  recordAgentPageRequest(request, locale);
  return continueRequest(request, {
    headersChanged: Boolean(sharedReferralCode) || forwardRequestHeaders,
  });
};

// Moves a page request to the resolved locale's URL. A redirect the saved
// preference decided, or one that keeps a reservation capability, answers
// privately.
const localeRedirectResponse = (
  request: NextRequest,
  locale: Locale,
  { savedPreference }: { readonly savedPreference: Locale | undefined }
) => {
  const localizedUrl = request.nextUrl.clone();
  localizedUrl.pathname = getLocalizedRedirectPathname(
    request.nextUrl.pathname,
    locale,
    locales
  );
  const localizedPublicUrl = publicUrl(localizedUrl.href);
  // A retired account section link goes straight to its section's path.
  const redirectUrl =
    findLegacyAccountSectionRedirect(locale, localizedPublicUrl) ??
    localizedPublicUrl;

  const response = NextResponse.redirect(redirectUrl);
  response.headers.set("Vary", "Accept-Language");
  if (
    savedPreference !== undefined ||
    isPrivateReservationPath(request.nextUrl.pathname) ||
    isEntryPackOrderRequest(request)
  ) {
    markPrivateResponse(response);
  }
  setLocaleCookie(response, localeCookieName, locale);
  return response;
};

// A public page load whose `Accept` header prefers Markdown gets the page's
// Markdown variant instead of its HTML.
const requestsPageMarkdown = (request: NextRequest) =>
  isPageLoad(request) && prefersMarkdown(request.headers);

// One event per agent page load that reaches a render; humans and other
// unclassified traffic send none. A path no page matches renders the
// not-found page and is reported as the `unknown` route.
const recordAgentPageRequest = (request: NextRequest, locale: string) => {
  const traffic = classifyAgentTraffic(request.headers);
  if (
    traffic.category === "unclassified" ||
    !isDocumentNavigation(request) ||
    isAdministrationPath(request.nextUrl.pathname)
  ) {
    return;
  }
  scheduleAgentPageRequest({
    traffic,
    locale,
    pathname: request.nextUrl.pathname,
  });
};

const requestLocale = (request: NextRequest) =>
  resolveWorkspaceLocale(
    {
      pathname: request.nextUrl.pathname,
      cookies: request.cookies,
      headers: request.headers,
    },
    undefined
  );

// Sends a signed-out page load to sign-in, coming back afterwards.
const administrationSignInRedirect = (request: NextRequest) =>
  NextResponse.redirect(
    publicUrl(
      getAccountSignInPath(
        requestLocale(request),
        `${request.nextUrl.pathname}${request.nextUrl.search}`
      ),
      request.url
    )
  );

// Serves the ordinary customer 404 page: the catch-all route answers any
// unknown path with it, so the administration isn't advertised.
const ordinaryNotFound = (request: NextRequest) =>
  NextResponse.rewrite(
    new URL(
      `/${requestLocale(request)}/administration-not-found`,
      request.nextUrl
    )
  );

// Who a page load acts as. Pages stream behind a static shell, so their own
// guards can't change the status or hide the shell once it is sent; the
// proxy reads the session and the grant first. Without a session cookie
// (Better Auth's optimistic check) there is nothing to read.
const administrationPageAccess = async (request: NextRequest) => {
  if (!getSessionCookie(request)) return "signed-out" as const;
  const { readAdministrationRequestAccess } = await import(
    "./features/administrators/server/administration-request-access.server"
  );
  return readAdministrationRequestAccess(request.headers);
};

async function administrationResponse(request: NextRequest) {
  // A Server Action reaches its guard, which fails closed without a redirect.
  if (isServerAction(request)) return NextResponse.next();
  if (isPageLoad(request)) {
    const access = await administrationPageAccess(request).catch(
      () => "unavailable" as const
    );
    if (access === "signed-out") return administrationSignInRedirect(request);
    if (access === "not-administrator") return ordinaryNotFound(request);
    if (access === "unavailable") {
      return new NextResponse(null, { status: 503 });
    }
  }
  request.headers.set(
    administrationRequestPathHeader,
    `${request.nextUrl.pathname}${request.nextUrl.search}`
  );
  return localizedPageResponse(request, { forwardRequestHeaders: true });
}

// Sends a signed-out visitor of the AI assistant sign-in step straight to
// sign-in with an HTTP redirect. The page streams behind its shell, so its
// own redirect would run in the browser as a client navigation, which the
// site's modal slot intercepts and shows over an empty page.
const customerAgentSignInRedirect = (request: NextRequest) => {
  if (!isPageLoad(request) || getSessionCookie(request)) return;
  const locale = getLocaleFromRequestPathname(request, locales);
  if (!locale) return;
  const connectPath = getLocalizedPagePath(locale, "/[locale]/auth/connect");
  if (request.nextUrl.pathname !== connectPath) return;

  const step = resolveCustomerAgentConnectStep({
    connectPath,
    query: request.nextUrl.searchParams,
    signedIn: false,
  });
  if (step.step !== "sign-in") return;
  return markPrivateResponse(
    NextResponse.redirect(
      publicUrl(
        getAccountSignInPath(locale, step.returnTo, "assistant"),
        request.url
      )
    )
  );
};

// Production also answers on its `*.vercel.app` aliases, and a container on
// its host's service URL. Their page loads move permanently to the canonical
// origin, so search engines index one host: a container's configured public
// origin, else the site's. Preview deployments serve their own hosts.
const canonicalHostRedirect = (request: NextRequest) => {
  if (env.VERCEL_ENV !== "production" || !isPageLoad(request)) {
    return undefined;
  }
  const canonicalOrigin =
    containerPublicOrigin(env) ?? new URL(workspaceSiteOrigin);
  if (
    addressedOrigin(request, env.WORKSPACE_RUNTIME_HOST).host ===
    canonicalOrigin.host
  ) {
    return undefined;
  }

  return NextResponse.redirect(
    withOrigin(request.nextUrl, canonicalOrigin),
    308
  );
};

// A redirect that keeps the query can carry a reservation capability or an
// account continuation, so a private path's redirect answers privately too.
const markRedirectPrivacy = (request: NextRequest, response: NextResponse) => {
  const { pathname } = request.nextUrl;
  if (isAdministrationPath(pathname)) {
    return markAdministrationResponse(response);
  }
  return isPrivatePagePath(pathname) || isEntryPackOrderRequest(request)
    ? markPrivateResponse(response)
    : response;
};

export async function proxy(request: NextRequest) {
  // The exact-locale redirect comes before any locale or sign-in redirect
  // could prefix the path a second time.
  const normalizingRedirect =
    canonicalHostRedirect(request) ??
    exactLocaleRedirect(request.method, request.nextUrl);
  if (normalizingRedirect) {
    return markRedirectPrivacy(request, normalizingRedirect);
  }

  const { pathname } = request.nextUrl;
  if (isMobileWebAppPath(pathname)) return mobileWebAppResponse(request);

  // A file-like path under an exact locale goes on untouched to the localized
  // catch-all, or to its Markdown 404 when the request prefers Markdown.
  if (isFileLikePath(pathname)) {
    const notFoundMarkdown = unmatchedPathMarkdownResponse(request);
    if (notFoundMarkdown) return notFoundMarkdown;
    const response = NextResponse.next();
    if (isUnmatchedPagePath(pathname))
      response.headers.append("Vary", "Accept");
    return response;
  }

  if (isAdministrationPath(pathname)) {
    return markAdministrationResponse(await administrationResponse(request));
  }

  if (isServerAction(request)) {
    return continueRequest(request, { headersChanged: false });
  }

  return (
    previewCallbackOriginRedirect(request) ??
    customerAgentSignInRedirect(request) ??
    localizedPageResponse(request)
  );
}

// `/app/` serves the mobile app's web export (`mobile-web-app:build`), which
// routes on the client: it has no locale, and its account and administration
// paths are the app's own. The installed app's scope is `/app/`, so the bare
// path moves inside it. Next's `/app/` to `/app` redirect is off in
// `next.config.mjs`.
const isMobileWebAppPath = (pathname: string) =>
  pathname === "/app" || pathname.startsWith("/app/");

const mobileWebAppResponse = (request: NextRequest) => {
  if (request.nextUrl.pathname === "/app") {
    // `NextURL` drops a trailing slash when it serializes.
    const appUrl = publicUrl(request.url);
    appUrl.pathname = "/app/";
    return NextResponse.redirect(appUrl, 308);
  }
  return previewCallbackOriginRedirect(request) ?? NextResponse.next();
};

// A preview page load on any origin other than the runtime callback origin
// moves there, with the Vercel protection bypass and its cookie.
const previewCallbackOriginRedirect = (request: NextRequest) => {
  if (env.VERCEL_ENV !== "preview" || !isPageLoad(request)) return undefined;
  const callbackOrigin = Result.getOrThrow(
    resolveWorkspaceRuntimeCallbackOrigin()
  );
  if (
    addressedOrigin(request, env.WORKSPACE_RUNTIME_HOST).origin ===
    callbackOrigin.origin
  ) {
    return undefined;
  }

  const redirectUrl = withOrigin(request.nextUrl, callbackOrigin);
  appendVercelPreviewProtectionBypass(redirectUrl, { setBypassCookie: true });
  return markPrivateResponse(NextResponse.redirect(redirectUrl));
};

// Every account route, dotted segments included, passes through the proxy: the
// account sections' layout trusts the request pathname only because the proxy
// replaces any value a client sent. A dotted path under a locale-shaped prefix
// passes through too, so `/en-us/x.html` gets the exact-locale redirect: the
// rewrite in `next.config.mjs` ignores letter case and cannot tell it from
// `/en-US/x.html`. The prefix spells out both letter cases because matchers
// compare them. RSC and segment requests stay out: Next strips their suffix
// before the proxy sees the URL, so they would pass for page loads.
// `/android/download` stays out too: it redirects to the APK and has no
// locale.
export const config: MiddlewareConfig = {
  matcher: [
    "/admin/:path*",
    "/:locale/admin/:path*",
    "/account/:path*",
    "/:locale((?!api)[^/]+)/account/:path*",
    "/([a-zA-Z]{2}-[a-zA-Z]{2}/(?!.*\\.(?:prefetch\\.)?rsc$|.*\\.segments/).*\\..*)",
    "/((?!api|_next/static|_next/image|favicon.ico|favicon.svg|android/download(?:/|$)|.*\\..*).*)",
  ],
};
