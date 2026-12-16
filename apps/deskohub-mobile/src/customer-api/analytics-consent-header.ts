import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { Effect, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import type { AccountConsentCheck } from "../consent/account-consent-check";
import {
  type AnalyticsConsent,
  analyticsConsentStatusOf,
} from "../consent/analytics-consent";
import type { AnalyticsGate } from "../consent/analytics-gate";
import { readConsentCookie } from "../consent/consent-cookie";
import { hasValidNativeAnalyticsGrant } from "../consent/consent-record";
import { CustomerAccountScope } from "./customer-api.service";
import { isForApiOrigin } from "./session-cookie";

/** The only value sent on {@link customerAnalyticsConsentHeader}. */
export const customerAnalyticsConsentValue = String(consentBannerRevision);

/** The part of Better Auth's session snapshot needed to check account match. */
export interface AnalyticsConsentSessionSnapshot {
  readonly data: { readonly user: { readonly id: string } } | null | undefined;
  readonly isPending: boolean;
}

const signedInAccountIdOf = (
  snapshot: AnalyticsConsentSessionSnapshot | undefined
): string | undefined => {
  if (snapshot === undefined || snapshot.isPending) return undefined;
  const id = snapshot.data?.user.id;
  return typeof id === "string" && id !== "" ? id : undefined;
};

const matchesAccountScope = (
  sessionAccountId: string,
  scopeAccountId: string | undefined
): boolean =>
  scopeAccountId === undefined ||
  (scopeAccountId !== "" && scopeAccountId === sessionAccountId);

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
  readonly consent: () => Pick<AnalyticsConsent, "status" | "current">;
  readonly gate: () => Pick<AnalyticsGate, "status">;
  readonly accountCheck: () => Pick<AccountConsentCheck, "account" | "holds">;
  readonly readSession: () => AnalyticsConsentSessionSnapshot | undefined;
}

/**
 * Whether native Customer API transport may convey local analytics consent at
 * send time for the signed-in account. Fails closed while undecided, pending,
 * held, invalid, withdrawn, stale, anonymous, or targeting another account.
 */
export const isNativeAnalyticsConsentedForAccount = (
  { consent, gate, accountCheck, readSession }: NativeAnalyticsConsentInput,
  scopeAccountId?: string
): boolean => {
  const sessionAccountId = signedInAccountIdOf(readSession());
  if (sessionAccountId === undefined) return false;
  if (!matchesAccountScope(sessionAccountId, scopeAccountId)) return false;

  const currentConsent = consent();
  if (gate().status() !== "granted" || currentConsent.status() !== "granted") {
    return false;
  }
  if (!hasValidNativeAnalyticsGrant(currentConsent.current())) {
    return false;
  }

  const check = accountCheck();
  return check.account() === sessionAccountId && !check.holds(sessionAccountId);
};

export interface WebAnalyticsConsentInput {
  readonly gate: () => Pick<AnalyticsGate, "status">;
  readonly readCookie: () => string | undefined;
  readonly readSession: () => AnalyticsConsentSessionSnapshot | undefined;
}

/**
 * Whether PWA/web Customer API transport may convey local analytics consent at
 * send time for the signed-in account. Requires both the page's analytics gate
 * and the live site consent cookie under `consentBannerRevision` to grant
 * analytics; fails closed while undecided, pending, invalid, withdrawn, stale,
 * anonymous, or targeting another account.
 */
export const isWebAnalyticsConsentedForAccount = (
  { gate, readCookie, readSession }: WebAnalyticsConsentInput,
  scopeAccountId?: string
): boolean => {
  const sessionAccountId = signedInAccountIdOf(readSession());
  if (sessionAccountId === undefined) return false;
  if (!matchesAccountScope(sessionAccountId, scopeAccountId)) return false;

  if (gate().status() !== "granted") return false;
  const cookie = readCookie();
  if (cookie === undefined) return false;
  return analyticsConsentStatusOf(readConsentCookie(cookie)) === "granted";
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
