import "server-only";

import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { pathnameHasLocale } from "@deskohub/i18n/pathname";
import { Effect } from "effect";
import {
  answerEmailLinkAsPage,
  emailLinkUnavailablePage,
  opensEmailLinkAsPage,
  redirectToBrokenEmailLinkPage,
  resolveEmailLinkLocale,
} from "@/features/email-links/email-link-problem-response";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { isUnmatchedLocalePath } from "@/shared/utils/locale-routes";

const signInLinkPath = "/api/auth/magic-link/verify";

/** Whether the request opens the link of a sign-in email as a page. */
export const opensSignInLinkAsPage = (request: Request) =>
  new URL(request.url).pathname === signInLinkPath &&
  opensEmailLinkAsPage(request);

/** The page the link continues to, unless the link was cut off before its end. */
const findContinuation = ({ searchParams, origin }: URL) => {
  const [callback, duplicate] = searchParams.getAll("callbackURL");
  if (!callback || duplicate !== undefined) return undefined;
  const pathname = URL.parse(callback, origin)?.pathname;
  if (!pathname) return undefined;
  const isWhole =
    pathname.startsWith("/app/") ||
    (pathnameHasLocale(pathname, supportedLocales) &&
      !isUnmatchedLocalePath(pathname));
  return isWhole ? pathname : undefined;
};

/**
 * Opens a sign-in link for a person. Verifying uses the link up, so one that
 * was cut off is refused before that: the whole link in the email still works.
 */
export const openSignInLinkAsPage = (
  request: Request,
  verify: (request: Request) => Promise<Response>
): Promise<Response> => {
  const url = new URL(request.url);
  const continuation = findContinuation(url);
  const locale = resolveEmailLinkLocale(request, continuation);
  if (!continuation || !url.searchParams.get("token")) {
    return Promise.resolve(
      redirectToBrokenEmailLinkPage(request, locale, "sign-in")
    );
  }

  return Effect.promise(() => verify(request)).pipe(
    Effect.map((response) =>
      answerEmailLinkAsPage(request, response, locale, "sign-in")
    ),
    runWorkspaceEffectOrElse("account.auth.sign-in-link", {
      boundary: "route",
      failureCode: "sign_in_link_unavailable",
      orElse: () => emailLinkUnavailablePage(locale),
    })
  );
};
