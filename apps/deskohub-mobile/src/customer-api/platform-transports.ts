import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { withAnalyticsConsent } from "./analytics-consent-header";
import { CustomerApiTransport } from "./customer-api.service";
import { reportEachSend } from "./customer-request-dispatch";
import { retryTransientReads } from "./read-retry";
import { withNativeAuthOrigin, withSessionCookie } from "./session-cookie";

// The fetch adapter reads `RequestInit` from the fiber that sends the
// request, so the client sets it on each request rather than relying on the
// caller's context.
const withCredentials =
  (credentials: RequestCredentials) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    HttpClient.transform(client, (response) =>
      Effect.provideService(response, FetchHttpClient.RequestInit, {
        credentials,
      })
    );

const noAnalyticsConsent = Effect.succeed(false);

const readConsentSafely = (
  readAnalyticsConsent: Effect.Effect<boolean>
): Effect.Effect<boolean> =>
  readAnalyticsConsent.pipe(Effect.catchCause(() => Effect.succeed(false)));

export interface NativeTransportOptions {
  readonly versioned?: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
  readonly apiOrigin: string;
  /** The stored session cookie header, `""` when there is none. */
  readonly readSessionCookie: Effect.Effect<string>;
  /**
   * Whether this device currently consents to analytics for the signed-in
   * account at send time. Fails closed (`false`) when omitted or failing.
   */
  readonly readAnalyticsConsent?: Effect.Effect<boolean>;
}

/**
 * Native requests carry the stored cookie themselves, only to the API origin,
 * so the platform cookie jar is kept out (`credentials: "omit"`). Customer
 * API requests send no origin and convey current local analytics consent when
 * active; Better Auth mutations send the trusted app origin and never touch
 * the consent header. Each send is reported to the running request (read
 * budget, write sent). Needs an `HttpClient`, such as `FetchHttpClient.layer`.
 */
export const nativeCustomerApiTransport = ({
  apiOrigin,
  readSessionCookie,
  readAnalyticsConsent = noAnalyticsConsent,
  versioned,
}: NativeTransportOptions) => {
  const sendWithSessionCookie = (
    client: HttpClient.HttpClient
  ): HttpClient.HttpClient =>
    withCredentials("omit")(
      HttpClient.mapRequestEffect(client, (request) =>
        Effect.map(readSessionCookie, (cookie) =>
          withSessionCookie(apiOrigin, cookie)(request)
        )
      )
    );
  const sendCustomerApi = (
    client: HttpClient.HttpClient
  ): HttpClient.HttpClient =>
    withCredentials("omit")(
      HttpClient.mapRequestEffect(client, (request) =>
        Effect.Do.pipe(
          Effect.bind("cookie", () => readSessionCookie),
          Effect.bind("consented", ({ cookie }) =>
            cookie === ""
              ? noAnalyticsConsent
              : readConsentSafely(readAnalyticsConsent)
          ),
          Effect.map(({ cookie, consented }) =>
            withAnalyticsConsent(
              apiOrigin,
              consented
            )(withSessionCookie(apiOrigin, cookie)(request))
          )
        )
      )
    );
  return Layer.succeed(CustomerApiTransport, {
    apiOrigin,
    customerApi: (client) =>
      retryTransientReads(
        reportEachSend(sendCustomerApi(versioned ? versioned(client) : client))
      ),
    customerAuthApi: (client) =>
      retryTransientReads(
        reportEachSend(
          HttpClient.mapRequest(
            sendWithSessionCookie(client),
            withNativeAuthOrigin(apiOrigin)
          )
        )
      ),
  });
};

export interface WebTransportOptions {
  readonly apiOrigin: string;
  /**
   * Whether this browser currently consents to analytics for the signed-in
   * account at send time. Fails closed (`false`) when omitted or failing.
   */
  readonly readAnalyticsConsent?: Effect.Effect<boolean>;
}

/**
 * The web bundle is served by the Workspace itself, so the browser sends the
 * site's own same-origin cookie and origin. Customer API requests also convey
 * current local analytics consent when active; Better Auth requests are left
 * untouched.
 */
export const webCustomerApiTransport = ({
  apiOrigin,
  readAnalyticsConsent = noAnalyticsConsent,
}: WebTransportOptions) => {
  const send = (client: HttpClient.HttpClient) =>
    retryTransientReads(reportEachSend(withCredentials("same-origin")(client)));
  const withConsent = (client: HttpClient.HttpClient) =>
    HttpClient.mapRequestEffect(client, (request) =>
      Effect.map(readConsentSafely(readAnalyticsConsent), (consented) =>
        withAnalyticsConsent(apiOrigin, consented)(request)
      )
    );
  return Layer.succeed(CustomerApiTransport, {
    apiOrigin,
    customerApi: (client) => send(withConsent(client)),
    customerAuthApi: send,
  });
};
