import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { apiOrigin, authClient } from "../auth/auth-client";
import { appAccountConsentCheck } from "../consent/account-consent-check";
import { appAnalyticsGate } from "../consent/app-analytics-gate.native";
import { appAnalyticsConsent } from "../consent/use-analytics-consent";
import { androidVersion } from "../updates/android-version";
import { versionedApi } from "../updates/app-version";
import { readNativeAnalyticsConsent } from "./analytics-consent-header";
import { nativeCustomerApiTransport } from "./platform-transports";

/**
 * The Expo auth client keeps the session cookie in SecureStore. A failed read
 * sends the request without it; the API's 401 then re-checks the session.
 */
export const customerApiTransportLayer = Layer.merge(
  nativeCustomerApiTransport({
    apiOrigin,
    ...(androidVersion
      ? { versioned: versionedApi(apiOrigin, androidVersion) }
      : {}),
    readSessionCookie: Effect.tryPromise(() => authClient.getCookie()).pipe(
      Effect.orElseSucceed(() => "")
    ),
    readAnalyticsConsent: readNativeAnalyticsConsent({
      consent: appAnalyticsConsent,
      gate: appAnalyticsGate,
      accountCheck: () => appAccountConsentCheck,
      readSession: () => authClient.$store.atoms.session?.get(),
    }),
  }),
  FetchHttpClient.layer
);
