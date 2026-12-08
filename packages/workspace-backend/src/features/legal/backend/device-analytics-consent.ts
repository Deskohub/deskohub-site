import {
  isSupportedLocale as isLocale,
  type SupportedLocale as Locale,
} from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  AnalyticsConsentDecision,
  AnalyticsConsentMirrorSource,
} from "@deskohub/workspace-domain/features/legal/analytics-consent-decision";
import { getConsentBannerRevision } from "@deskohub/workspace-domain/features/legal/consent-banner-revision";
import {
  type ConsentCookieChoice,
  readConsentCookieChoice,
} from "@deskohub/workspace-domain/shared/utils/consent-cookie";
import { Effect, Option } from "effect";
import {
  type DeviceAnalyticsChoice,
  mirrorDeviceChoice,
} from "./analytics-consent-decisions";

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
