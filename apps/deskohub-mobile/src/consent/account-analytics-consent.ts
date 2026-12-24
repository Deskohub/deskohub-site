import type { AccountConsentCheck } from "./account-consent-check";
import {
  type AnalyticsConsent,
  analyticsConsentStatusOf,
} from "./analytics-consent";
import type { AnalyticsGate } from "./analytics-gate";
import { readConsentCookie } from "./consent-cookie";
import { hasValidNativeAnalyticsGrant } from "./consent-record";

/**
 * Whether this device's analytics consent counts for an account: `held` while
 * storage loads, a carried answer applies, or the native account consent
 * check is pending or rechecking; otherwise settled.
 */
export type AccountAnalyticsConsent = "held" | "granted" | "not-granted";

export interface NativeAccountConsentSource {
  readonly consent: Pick<AnalyticsConsent, "status" | "current">;
  readonly check: Pick<AccountConsentCheck, "account" | "holds">;
}

/** In the native app: a valid stored grant that the account's check settled. */
export const nativeAccountAnalyticsConsent = (
  { consent, check }: NativeAccountConsentSource,
  accountId: string
): AccountAnalyticsConsent => {
  if (accountId === "") return "not-granted";
  if (consent.status() === "loading" || check.holds(accountId)) return "held";
  return consent.status() === "granted" &&
    hasValidNativeAnalyticsGrant(consent.current()) &&
    check.account() === accountId
    ? "granted"
    : "not-granted";
};

export interface WebAccountConsentSource {
  readonly gate: Pick<AnalyticsGate, "status">;
  readonly readCookie: () => string | undefined;
}

/**
 * On the web: the page's analytics gate grants, and so does the site's live
 * consent cookie under `consentBannerRevision`.
 */
export const webAccountAnalyticsConsent = (
  { gate, readCookie }: WebAccountConsentSource,
  accountId: string
): AccountAnalyticsConsent => {
  if (accountId === "") return "not-granted";
  const status = gate.status();
  if (status === "loading") return "held";
  if (status !== "granted") return "not-granted";
  const cookie = readCookie();
  return cookie !== undefined &&
    analyticsConsentStatusOf(readConsentCookie(cookie)) === "granted"
    ? "granted"
    : "not-granted";
};
