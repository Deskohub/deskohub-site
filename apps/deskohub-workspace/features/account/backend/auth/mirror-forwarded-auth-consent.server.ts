import "server-only";

import { allowlistCallerCookies } from "@deskohub/workspace-rpc";
import { getSessionCookie } from "better-auth/cookies";
import { Data, Effect } from "effect";
import { decodeCustomerAccountSession } from "@/features/account/backend/customer-authentication.service";
import { auth } from "@/features/account/server/auth.server";
import type { Locale } from "@/features/i18n";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { mirrorDeviceAnalyticsConsent } from "@/features/legal/backend/analytics-consent-mirror";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";
import { getConsentCookieValuesFromCookie } from "@/shared/utils/consent-cookie";

class ForwardedAuthSessionUnavailable extends Data.TaggedError(
  "ForwardedAuthSessionUnavailable"
) {}

/**
 * The consent ledger uses the frontend's published legal documents. A
 * forwarded sign-in verifies any newly issued session before mirroring.
 */
export const mirrorForwardedAuthConsent = Effect.fnUntraced(function* (
  request: Request,
  headers: Headers,
  locale: Locale,
  publicOrigin: string | undefined
) {
  const cookieHeader = request.headers.get("cookie");
  if (
    !cookieHeader ||
    getConsentCookieValuesFromCookie(cookieHeader).length === 0
  )
    return;

  const cookie = allowlistCallerCookies(
    headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ")
  );
  if (cookie === undefined) return;
  const sessionHeaders = new Headers({ cookie });
  const token = getSessionCookie(sessionHeaders);
  if (!token || token === getSessionCookie(request.headers)) return;

  const configuredOrigin =
    publicOrigin === undefined
      ? getWorkspaceRuntimeCallbackOrigin
      : Effect.succeed(new URL(publicOrigin));
  yield* configuredOrigin.pipe(
    Effect.flatMap((origin) => {
      sessionHeaders.set("host", origin.host);
      sessionHeaders.set("origin", origin.origin);
      return Effect.tryPromise({
        try: () =>
          auth.api.getSession({
            headers: sessionHeaders,
            query: { disableRefresh: true, disableCookieCache: true },
          }),
        catch: () => new ForwardedAuthSessionUnavailable(),
      });
    }),
    Effect.flatMap(decodeCustomerAccountSession),
    Effect.flatMap((session) =>
      session?.verifiedSignInAt && !session.deletionRequested
        ? mirrorDeviceAnalyticsConsent({
            accountId: session.accountId,
            cookieHeader,
            locale: session.localePreference ?? locale,
            source: "sign_in_mirror",
          })
        : Effect.succeed(false)
    ),
    Effect.provide(AnalyticsConsentLedger.Live),
    Effect.asVoid,
    Effect.catch(() =>
      Effect.logWarning("Forwarded sign-in consent could not be mirrored.", {
        code: "analytics-consent.sign-in-mirror-failed",
      })
    )
  );
});
