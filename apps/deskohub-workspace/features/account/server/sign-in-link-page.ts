import "server-only";

import { Effect } from "effect";
import {
  answerCutEmailLink,
  emailLinkApiPaths,
} from "@/features/email-links/cut-email-link";
import {
  answerEmailLinkAsPage,
  opensEmailLinkAsPage,
  redirectToBrokenEmailLinkPage,
  redirectToEmailLinkUnavailablePage,
  resolveEmailLinkLocale,
} from "@/features/email-links/email-link-problem-response";
import type { Locale } from "@/features/i18n";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";

/** Whether the request opens the link of a sign-in email as a page. */
export const opensSignInLinkAsPage = (request: Request) =>
  new URL(request.url).pathname === emailLinkApiPaths["sign-in"] &&
  opensEmailLinkAsPage(request);

/**
 * The page for a person whose sign-in link was cut off in its path, when no
 * auth endpoint answered that address.
 */
export const answerCutSignInLink = async (
  request: Request,
  response: Response
) => {
  if (response.status !== 404) return response;
  const page = answerCutEmailLink(request);
  return page !== undefined && (await response.clone().text()) === ""
    ? page
    : response;
};

/**
 * Whether verifying failed for a link that names no page to return to. Better
 * Auth then sends the person to the site's start, which doesn't say why.
 */
const failedWithoutPage = (request: Request, response: Response) => {
  const { origin, searchParams } = new URL(request.url);
  const location = response.headers.get("location");
  const target = location ? URL.parse(location, origin) : null;
  return (
    searchParams.get("callbackURL") === "/" &&
    !searchParams.has("errorCallbackURL") &&
    target?.pathname === "/" &&
    target.searchParams.has("error")
  );
};

/** The problem page, with everything else the failed answer set. */
const redirectFailureToPage = (
  request: Request,
  response: Response,
  locale: Locale
) => {
  const page = redirectToBrokenEmailLinkPage(request, locale, "sign-in");
  for (const cookie of response.headers.getSetCookie()) {
    page.headers.append("set-cookie", cookie);
  }
  response.headers.forEach((value, name) => {
    if (!page.headers.has(name)) page.headers.set(name, value);
  });
  return page;
};

/**
 * Opens a sign-in link for a person. Every sign-in email names a callback and
 * a token, so a link without either was cut off and isn't verified. One cut
 * off within its token matches nothing (`signInEmailLinkFor` puts it last),
 * so the whole link in the email still works either way.
 */
export const openSignInLinkAsPage = (
  request: Request,
  verify: (request: Request) => Promise<Response>
): Promise<Response> => {
  const { searchParams, origin } = new URL(request.url);
  const callback = searchParams.get("callbackURL");
  const locale = resolveEmailLinkLocale(
    request,
    callback ? URL.parse(callback, origin)?.pathname : undefined
  );
  if (!callback || !searchParams.get("token")) {
    return Promise.resolve(
      redirectToBrokenEmailLinkPage(request, locale, "sign-in")
    );
  }

  return Effect.promise(() => verify(request)).pipe(
    Effect.map((response) =>
      failedWithoutPage(request, response)
        ? redirectFailureToPage(request, response, locale)
        : answerEmailLinkAsPage(request, response, locale, "sign-in")
    ),
    runWorkspaceEffectOrElse("account.auth.sign-in-link", {
      boundary: "route",
      failureCode: "sign_in_link_unavailable",
      orElse: () => redirectToEmailLinkUnavailablePage(request, locale),
    })
  );
};
