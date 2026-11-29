import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  AnalyticsConsentDecision,
  AnalyticsConsentMirrorSource,
} from "@deskohub/workspace-domain/features/legal/analytics-consent-decision";
import { Effect, Option } from "effect";
import { CustomerAuthentication } from "../../account/backend/customer-authentication.service";
import { AnalyticsConsentLedger } from "./analytics-consent-ledger";

/**
 * A device's own analytics choice, whatever holds it: the web's consent
 * cookie or the native app's stored consent.
 */
export type DeviceAnalyticsChoice = {
  readonly decision: AnalyticsConsentDecision;
  /** The locale of the privacy notice the choice was made under. */
  readonly locale: Locale;
  /** When the device made it; none when the device holds no valid date. */
  readonly decidedAt: Option.Option<Temporal.Instant>;
};

/**
 * The account's decision a device takes over its own choice, at the
 * instant the account made it, so the device's copy never outranks a later
 * decision.
 */
export type AccountAnalyticsDecisionForDevice = {
  readonly decision: AnalyticsConsentDecision;
  readonly decidedAt: Temporal.Instant;
};

/**
 * The version of the privacy notice now published in a locale; undefined
 * for a locale without one.
 */
export type PrivacyNoticeVersion = (locale: Locale) => string | undefined;

/** The analytics preference account preferences show. */
export type AnalyticsPreferenceState =
  | { readonly status: "signed-out" }
  | { readonly status: "available"; readonly granted: boolean };

/** The signed-in account this request may record a decision for. */
const activeSession = Effect.gen(function* () {
  const authentication = yield* CustomerAuthentication;
  const session = yield* authentication.currentUser;
  return session && !session.deletionRequested
    ? Option.some(session)
    : Option.none();
});

/**
 * Copies the device's choice into the account's ledger, dated when the
 * device made it, unless the account made a decision at that moment or
 * later. Reports whether the ledger took the choice.
 */
export const mirrorDeviceChoice = Effect.fn(
  "AnalyticsConsent.mirrorDeviceChoice"
)(function* ({
  accountId,
  choice,
  source,
}: {
  readonly accountId: CustomerAccountId;
  readonly choice: DeviceAnalyticsChoice;
  readonly source: AnalyticsConsentMirrorSource;
}) {
  const ledger = yield* AnalyticsConsentLedger;
  return yield* ledger.mirror({ accountId, ...choice, source });
});

/**
 * Records the choice the account just saved in the banner as its decision
 * now.
 */
export const recordBannerChoice = Effect.fn(
  "AnalyticsConsent.recordBannerSave"
)(function* (accountId: CustomerAccountId, choice: DeviceAnalyticsChoice) {
  const ledger = yield* AnalyticsConsentLedger;
  yield* ledger.record({
    accountId,
    decision: choice.decision,
    locale: choice.locale,
    source: "banner",
  });
});

/**
 * The account's grant a device holding no choice at all takes without asking
 * (a silent grant), as the instant the account gave it: when the account's
 * current decision is a grant for the privacy notice now published in its
 * locale. None for a grant for an earlier notice, a withdrawal, or no
 * decision.
 */
export const silentGrantInstant = Effect.fn(
  "AnalyticsConsent.silentGrantInstant"
)(function* (
  accountId: CustomerAccountId,
  privacyNoticeVersion: PrivacyNoticeVersion
) {
  const ledger = yield* AnalyticsConsentLedger;
  return Option.map(
    Option.filter(
      yield* ledger.currentDecision(accountId),
      (current) =>
        current.decision === "grant" &&
        current.documentHash === privacyNoticeVersion(current.locale)
    ),
    (grant) => grant.decidedAt
  );
});

/**
 * The account's withdrawal the device must take: when the device's choice
 * accepts analytics and the account's current decision is a withdrawal the
 * choice didn't outrank, as the ledger's ordering rule decided when it
 * mirrored the choice. A grant is never propagated to a device that holds a
 * choice.
 */
export const withdrawalToPropagate = Effect.fn(
  "AnalyticsConsent.withdrawalToPropagate"
)(function* (
  accountId: CustomerAccountId,
  choice: Option.Option<DeviceAnalyticsChoice>,
  mirrored: boolean
) {
  if (mirrored || Option.isNone(choice) || choice.value.decision !== "grant") {
    return Option.none();
  }

  const ledger = yield* AnalyticsConsentLedger;
  return Option.map(
    Option.filter(
      yield* ledger.currentDecision(accountId),
      (current) => current.decision === "withdraw"
    ),
    (withdrawal) => withdrawal.decidedAt
  );
});

/**
 * Records the device's choice for the signed-in account: as a decision made
 * now after a banner save, or as a mirror of the saved choice when the
 * session hydrates. On hydration, returns the instant of the account's
 * withdrawal when the device still accepts analytics against it, as when the
 * account opted out on another device, so the device declines too; else
 * none. A device without a saved choice records nothing, and neither does a
 * signed-out request or one whose account is being deleted.
 */
export const recordSignedInDeviceChoice = Effect.fn(
  "AnalyticsConsent.recordSignedInDevice"
)(function* ({
  occasion,
  choice,
}: {
  readonly occasion: "hydration" | "banner_save";
  readonly choice: Option.Option<DeviceAnalyticsChoice>;
}) {
  const session = yield* activeSession;
  if (Option.isNone(session)) return Option.none<Temporal.Instant>();
  const { accountId } = session.value;

  if (occasion === "banner_save") {
    if (Option.isSome(choice))
      yield* recordBannerChoice(accountId, choice.value);
    return Option.none<Temporal.Instant>();
  }

  const mirrored = Option.isNone(choice)
    ? false
    : yield* mirrorDeviceChoice({
        accountId,
        choice: choice.value,
        source: "hydration_mirror",
      });
  return yield* withdrawalToPropagate(accountId, choice, mirrored);
});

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
export const resolveSignedInSilentGrant = Effect.fn(
  "AnalyticsConsent.resolveSilentGrant"
)(function* ({
  deviceHoldsConsentCookie,
  privacyNoticeVersion,
}: {
  readonly deviceHoldsConsentCookie: boolean;
  readonly privacyNoticeVersion: PrivacyNoticeVersion;
}) {
  const session = yield* activeSession;
  if (Option.isNone(session) || deviceHoldsConsentCookie) {
    return Option.none<Temporal.Instant>();
  }
  return yield* silentGrantInstant(
    session.value.accountId,
    privacyNoticeVersion
  );
});

/**
 * The signed-in account's analytics preference: granted when its current
 * decision is a grant, under any privacy notice. Signed out for a visitor
 * without a session or an account being deleted.
 */
export const readAnalyticsPreference = Effect.fn(
  "AnalyticsConsent.readPreference"
)(function* () {
  const session = yield* activeSession;
  if (Option.isNone(session)) {
    return { status: "signed-out" } satisfies AnalyticsPreferenceState;
  }

  const ledger = yield* AnalyticsConsentLedger;
  const current = yield* ledger.currentDecision(session.value.accountId);
  return {
    status: "available",
    granted: Option.exists(current, ({ decision }) => decision === "grant"),
  } satisfies AnalyticsPreferenceState;
});

/**
 * Records the signed-in account's analytics preference as its decision now,
 * from account preferences, and returns the account it was recorded for with
 * the instant the ledger stored. A withdrawal's anonymisation of the
 * account's PostHog person is the caller's to request. None for a signed-out
 * request or an account being deleted, which records nothing.
 */
export const recordAnalyticsPreference = Effect.fn(
  "AnalyticsConsent.savePreference"
)(function* ({
  granted,
  locale,
}: {
  readonly granted: boolean;
  readonly locale: Locale;
}) {
  const session = yield* activeSession;
  if (Option.isNone(session)) return Option.none();
  const { accountId } = session.value;

  const ledger = yield* AnalyticsConsentLedger;
  const decidedAt = yield* ledger.record({
    accountId,
    decision: granted ? "grant" : "withdraw",
    locale,
    source: "preference",
  });
  return Option.some({ accountId, decidedAt });
});
