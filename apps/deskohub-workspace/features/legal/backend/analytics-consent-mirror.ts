import "server-only";

import {
  isSupportedLocale as isLocale,
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  type AccountAnalyticsDecisionForDevice,
  type DeviceAnalyticsChoice,
  mirrorDeviceChoice,
  recordBannerChoice,
  recordSignedInDeviceChoice,
  resolveSignedInSilentGrant,
  silentGrantInstant,
  withdrawalToPropagate,
} from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-decisions";
import { Effect, Option } from "effect";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type {
  AnalyticsConsentDecision,
  AnalyticsConsentMirrorSource,
} from "@/features/legal/analytics-consent-decision";
import { getConsentBannerRevision } from "@/features/legal/consent-banner-revision";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import {
  type ConsentCookieChoice,
  getConsentCookieValuesFromCookie,
  readConsentCookieChoice,
} from "@/shared/utils/consent-cookie";

export type {
  AccountAnalyticsDecisionForDevice,
  DeviceAnalyticsChoice,
} from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-decisions";

/** A signed-in account's request and the device consent cookie it carries. */
export type DeviceAnalyticsConsent = {
  readonly accountId: CustomerAccountId;
  /** The request's `Cookie` header, which holds the device's consent cookie. */
  readonly cookieHeader: string;
  /**
   * The request's site locale, for a choice whose banner language is not a
   * site locale.
   */
  readonly locale: Locale;
};

/**
 * The device's banner choice. A cookie saved under an earlier banner
 * revision, before the current privacy notice or cookie policy, holds none:
 * the banner asks again, so it is never taken as a decision under the
 * current notice.
 */
const deviceChoiceOf = (cookieHeader: string) =>
  readConsentCookieChoice(cookieHeader, {
    revision: getConsentBannerRevision(),
  });

/** The analytics decision a device's banner choice holds. */
const decisionOf = (choice: ConsentCookieChoice): AnalyticsConsentDecision =>
  choice.acceptedCategories.includes("analytics") ? "grant" : "withdraw";

/**
 * The locale of the privacy notice the choice was made under: the banner
 * language of its last save, else the request's.
 */
const noticeLocaleOf = (choice: ConsentCookieChoice, fallback: Locale) =>
  Option.getOrElse(
    Option.filter(choice.languageCode, isLocale),
    () => fallback
  );

/** The analytics choice the request's consent cookie holds, dated at its last save. */
export const cookieAnalyticsChoiceOf = (
  device: Pick<DeviceAnalyticsConsent, "cookieHeader" | "locale">
): Option.Option<DeviceAnalyticsChoice> =>
  Option.map(deviceChoiceOf(device.cookieHeader), (choice) => ({
    decision: decisionOf(choice),
    locale: noticeLocaleOf(choice, device.locale),
    decidedAt: choice.lastConsentAt,
  }));

/**
 * Copies the device's banner choice into the account's ledger, dated at the
 * cookie's last save, unless the account made a decision at that moment or
 * later. A device without a saved choice changes nothing. Reports whether
 * the ledger took the choice.
 */
export const mirrorDeviceAnalyticsConsent = Effect.fn(
  "AnalyticsConsent.mirrorDevice"
)(function* (
  input: DeviceAnalyticsConsent & {
    readonly source: AnalyticsConsentMirrorSource;
  }
) {
  const choice = cookieAnalyticsChoiceOf(input);
  if (Option.isNone(choice)) return false;

  return yield* mirrorDeviceChoice({
    accountId: input.accountId,
    choice: choice.value,
    source: input.source,
  });
});

/**
 * Records the choice the account just saved in the banner as its decision
 * now. A device without a saved choice changes nothing. Reports whether it
 * recorded one.
 */
export const recordBannerAnalyticsConsent = Effect.fn(
  "AnalyticsConsent.recordBanner"
)(function* (input: DeviceAnalyticsConsent) {
  const choice = cookieAnalyticsChoiceOf(input);
  if (Option.isNone(choice)) return false;

  yield* recordBannerChoice(input.accountId, choice.value);
  return true;
});

/** The version of the privacy notice now published in a site locale. */
const publishedPrivacyNoticeVersion = (locale: string) =>
  isLocale(locale)
    ? getLegalDocumentVersion(locale, "privacy-policy")
    : undefined;

/** The version of the privacy notice now published in each site locale. */
export const publishedPrivacyNoticeVersions = () =>
  Object.fromEntries(
    locales.map((locale) => [
      locale,
      getLegalDocumentVersion(locale, "privacy-policy"),
    ])
  );

/** Whether the request's device holds any consent cookie, of any revision. */
export const deviceHoldsConsentCookie = (cookieHeader: string) =>
  getConsentCookieValuesFromCookie(cookieHeader).length > 0;

const requestCookieHeader = Effect.map(
  currentRequestHeaders,
  (headers) => headers.get("cookie") ?? ""
);

/**
 * The signed-in account's grant the request's device takes without asking (a
 * silent grant), as the instant the account gave it: when the device holds
 * no consent cookie at all and the account's current decision is a grant for
 * the current privacy notice. A device holding a cookie, even one saved under
 * an earlier banner revision, is asked again instead, so a change to the
 * privacy notice or the cookie policy reaches every device that saw the old
 * one. None for a signed-out request or an account being deleted. Records
 * nothing: the grant is already the account's decision.
 */
export const resolveSilentAnalyticsGrant = Effect.fnUntraced(function* () {
  const cookieHeader = yield* requestCookieHeader;
  return yield* resolveSignedInSilentGrant({
    deviceHoldsConsentCookie: deviceHoldsConsentCookie(cookieHeader),
    privacyNoticeVersion: publishedPrivacyNoticeVersion,
  });
});

/**
 * Records the request device's choice for the signed-in account: as a
 * decision made now after a banner save, or as a mirror of the saved choice
 * when the session hydrates. On hydration, returns the instant of the
 * account's withdrawal when the device still accepts analytics against it,
 * as when the account opted out on another device, so the device declines
 * too; else none. A signed-out request, or one whose account is being
 * deleted, records nothing.
 */
export const recordSignedInDeviceAnalyticsConsent = Effect.fnUntraced(
  function* ({
    occasion,
    locale,
  }: {
    readonly occasion: "hydration" | "banner_save";
    readonly locale: Locale;
  }) {
    const cookieHeader = yield* requestCookieHeader;
    return yield* recordSignedInDeviceChoice({
      occasion,
      choice: cookieAnalyticsChoiceOf({ cookieHeader, locale }),
    });
  }
);

/**
 * Syncs the native app's own analytics choice with the signed-in account,
 * under the web's rules. A choice is mirrored into the ledger with source
 * `app_mirror`, dated when the app made it, so the most recent decision
 * wins. Returns the account's decision the app takes over its own: its
 * withdrawal when the app's choice accepts analytics and didn't outrank it,
 * as on the web's hydration; its grant for the current privacy notice when
 * the app holds no choice yet, as a web device without a consent cookie
 * takes it silently; else none. A grant is never returned to an app that
 * holds a choice. Fails as an account access failure when no one is signed
 * in or the account is being deleted, which records nothing.
 */
export const syncAppAnalyticsConsent = Effect.fn("AnalyticsConsent.syncApp")(
  function* ({
    choice,
  }: {
    readonly choice: Option.Option<DeviceAnalyticsChoice>;
  }) {
    const current = yield* CurrentCustomerAccount;
    const { accountId } = yield* current.requireActive;

    if (Option.isNone(choice)) {
      return Option.map(
        yield* silentGrantInstant(accountId, publishedPrivacyNoticeVersion),
        (decidedAt): AccountAnalyticsDecisionForDevice => ({
          decision: "grant",
          decidedAt,
        })
      );
    }

    const mirrored = yield* mirrorDeviceChoice({
      accountId,
      choice: choice.value,
      source: "app_mirror",
    });
    return Option.map(
      yield* withdrawalToPropagate(accountId, choice, mirrored),
      (decidedAt): AccountAnalyticsDecisionForDevice => ({
        decision: "withdraw",
        decidedAt,
      })
    );
  }
);
