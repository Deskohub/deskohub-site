import "server-only";

import { Effect } from "effect";
import {
  answerEmailLinkAsPage,
  opensEmailLinkAsPage,
  redirectToBrokenEmailLinkPage,
  redirectToEmailLinkUnavailablePage,
  resolveEmailLinkLocale,
} from "@/features/email-links/email-link-problem-response";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";

const signInLinkPath = "/api/auth/magic-link/verify";

/** Whether the request opens the link of a sign-in email as a page. */
export const opensSignInLinkAsPage = (request: Request) =>
  new URL(request.url).pathname === signInLinkPath &&
  opensEmailLinkAsPage(request);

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
      answerEmailLinkAsPage(request, response, locale, "sign-in")
    ),
    runWorkspaceEffectOrElse("account.auth.sign-in-link", {
      boundary: "route",
      failureCode: "sign_in_link_unavailable",
      orElse: () => redirectToEmailLinkUnavailablePage(request, locale),
    })
  );
};
