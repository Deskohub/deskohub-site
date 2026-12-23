import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { Effect, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import {
  type NativeAccountConsentSource,
  nativeAccountAnalyticsConsent,
  type WebAccountConsentSource,
  webAccountAnalyticsConsent,
} from "../consent/account-analytics-consent";
import { CustomerAccountScope } from "./customer-api.service";
import { isForApiOrigin } from "./session-cookie";

/** The only value sent on {@link customerAnalyticsConsentHeader}. */
export const customerAnalyticsConsentValue = String(consentBannerRevision);

/** The part of Better Auth's session snapshot needed to check account match. */
export interface AnalyticsConsentSessionSnapshot {
  readonly data: { readonly user: { readonly id: string } } | null | undefined;
  readonly isPending: boolean;
}

/**
 * The signed-in account a request may convey consent for: none while the
 * session is loading, signed out, or another account than the request's.
 */
const requestAccountIdOf = (
  snapshot: AnalyticsConsentSessionSnapshot | undefined,
  scopeAccountId: string | undefined
): string | undefined => {
  if (snapshot === undefined || snapshot.isPending) return undefined;
  const id = snapshot.data?.user.id;
  if (typeof id !== "string" || id === "") return undefined;
  return scopeAccountId === undefined || scopeAccountId === id ? id : undefined;
};

/**
 * Attaches `x-deskohub-analytics-consent: <consentBannerRevision>` to a
 * Customer API request for the configured Workspace API origin when local
 * analytics consent is active, and strips it otherwise. Never sends any user,
 * PostHog, session, locale, timestamp, or other identifier, and never sends
 * the header to another origin.
 */
export const withAnalyticsConsent =
  (apiOrigin: string, consented: boolean) =>
  (
    request: HttpClientRequest.HttpClientRequest
  ): HttpClientRequest.HttpClientRequest =>
    consented && isForApiOrigin(request, apiOrigin)
      ? HttpClientRequest.setHeader(
          request,
          customerAnalyticsConsentHeader,
          customerAnalyticsConsentValue
        )
      : HttpClientRequest.removeHeader(request, customerAnalyticsConsentHeader);

export interface NativeAnalyticsConsentInput {
  readonly consent: () => NativeAccountConsentSource["consent"];
  readonly accountCheck: () => NativeAccountConsentSource["check"];
  readonly readSession: () => AnalyticsConsentSessionSnapshot | undefined;
}

/**
 * Whether native Customer API transport may convey local analytics consent at
 * send time for the signed-in account. Fails closed while undecided, pending,
 * held, invalid, withdrawn, stale, anonymous, or targeting another account.
 */
export const isNativeAnalyticsConsentedForAccount = (
  { consent, accountCheck, readSession }: NativeAnalyticsConsentInput,
  scopeAccountId?: string
): boolean => {
  const accountId = requestAccountIdOf(readSession(), scopeAccountId);
  return (
    accountId !== undefined &&
    nativeAccountAnalyticsConsent(
      { consent: consent(), check: accountCheck() },
      accountId
    ) === "granted"
  );
};

export interface WebAnalyticsConsentInput {
  readonly gate: () => WebAccountConsentSource["gate"];
  readonly readCookie: WebAccountConsentSource["readCookie"];
  readonly readSession: () => AnalyticsConsentSessionSnapshot | undefined;
}

/**
 * Whether PWA/web Customer API transport may convey local analytics consent at
 * send time for the signed-in account. Fails closed while undecided, pending,
 * invalid, withdrawn, stale, anonymous, or targeting another account.
 */
export const isWebAnalyticsConsentedForAccount = (
  { gate, readCookie, readSession }: WebAnalyticsConsentInput,
  scopeAccountId?: string
): boolean => {
  const accountId = requestAccountIdOf(readSession(), scopeAccountId);
  return (
    accountId !== undefined &&
    webAccountAnalyticsConsent({ gate: gate(), readCookie }, accountId) ===
      "granted"
  );
};

const readScopeAccountId = Effect.serviceOption(CustomerAccountScope).pipe(
  Effect.map(
    Option.match({
      onNone: () => undefined,
      onSome: (scope) => scope.accountId,
    })
  )
);

/** Reads native local analytics consent at send time, failing closed on error. */
export const readNativeAnalyticsConsent = (
  input: NativeAnalyticsConsentInput
): Effect.Effect<boolean> =>
  readScopeAccountId.pipe(
    Effect.flatMap((scopeAccountId) =>
      Effect.try(() =>
        isNativeAnalyticsConsentedForAccount(input, scopeAccountId)
      )
    ),
    Effect.orElseSucceed(() => false)
  );

/** Reads web local analytics consent at send time, failing closed on error. */
export const readWebAnalyticsConsent = (
  input: WebAnalyticsConsentInput
): Effect.Effect<boolean> =>
  readScopeAccountId.pipe(
    Effect.flatMap((scopeAccountId) =>
      Effect.try(() => isWebAnalyticsConsentedForAccount(input, scopeAccountId))
    ),
    Effect.orElseSucceed(() => false)
  );
