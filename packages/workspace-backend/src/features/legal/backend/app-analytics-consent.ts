import { isSupportedLocale as isLocale } from "@deskohub/i18n/locale-registry";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { Effect, Option } from "effect";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import {
  type AccountAnalyticsDecisionForDevice,
  type DeviceAnalyticsChoice,
  mirrorDeviceChoice,
  silentGrantInstant,
  withdrawalToPropagate,
} from "./analytics-consent-decisions";

/** The version of the privacy notice now published in a site locale. */
export const publishedPrivacyNoticeVersion = (locale: string) =>
  isLocale(locale)
    ? getLegalDocumentVersion(locale, "privacy-policy")
    : undefined;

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
