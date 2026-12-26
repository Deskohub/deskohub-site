import "server-only";

import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  recordBannerChoice,
  recordSignedInDeviceChoice,
  resolveSignedInSilentGrant,
} from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-decisions";
import {
  cookieAnalyticsChoiceOf,
  type DeviceAnalyticsConsent,
} from "@deskohub/workspace-backend/features/legal/backend/device-analytics-consent";
import { publishedPrivacyNoticeVersion } from "@deskohub/workspace-backend/features/legal/backend/published-privacy-notice";
import { Effect, Option } from "effect";
// Registers the flag sources the published notice's release gate reads.
import "@/features/feature-flags/backend/workspace-feature-flag.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { getConsentCookieValuesFromCookie } from "@/shared/utils/consent-cookie";

export type { DeviceAnalyticsChoice } from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-decisions";
export { syncAppAnalyticsConsent } from "@deskohub/workspace-backend/features/legal/backend/app-analytics-consent";
export {
  cookieAnalyticsChoiceOf,
  type DeviceAnalyticsConsent,
  mirrorDeviceAnalyticsConsent,
} from "@deskohub/workspace-backend/features/legal/backend/device-analytics-consent";

export { publishedPrivacyNoticeVersion };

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

/** The version of the privacy notice now published in each site locale. */
export const publishedPrivacyNoticeVersions = Effect.forEach(
  locales,
  (locale) =>
    Effect.map(
      publishedPrivacyNoticeVersion(locale),
      (version) => [locale, version] as const
    )
).pipe(Effect.map(Object.fromEntries<string>));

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
