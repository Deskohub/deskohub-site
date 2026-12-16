import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { apiOrigin, authClient } from "../auth/auth-client.web";
import { appAnalyticsGate } from "../consent/app-analytics-gate.web";
import { readWebAnalyticsConsent } from "./analytics-consent-header";
import { webCustomerApiTransport } from "./platform-transports";

export const customerApiTransportLayer = Layer.merge(
  webCustomerApiTransport({
    apiOrigin,
    readAnalyticsConsent: readWebAnalyticsConsent({
      gate: appAnalyticsGate,
      readCookie: () =>
        typeof document === "undefined" ? undefined : document.cookie,
      readSession: () => authClient.$store.atoms.session?.get(),
    }),
  }),
  FetchHttpClient.layer
);
