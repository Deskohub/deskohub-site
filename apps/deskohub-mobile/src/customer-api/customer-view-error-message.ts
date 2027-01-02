import { DateTime, Match, Option } from "effect";
import type { AppLocale } from "../i18n/app-locale";
import { formatInstant, parseInstant } from "../i18n/date-time-format";
import { m } from "../i18n/messages";
import type { CustomerViewError } from "./customer-view-error";

// The message names a minute, and retrying at its start must work.
const roundedUpToMinute = (at: DateTime.Utc) =>
  DateTime.startOf(DateTime.add(at, { milliseconds: 59_999 }), "minute");

/**
 * The shared sentence for a failure every screen words the same way, or
 * `undefined` for one only the screen can explain (a missing reservation, a
 * refused avatar, an unreleased feature): the screen passes its own copy.
 */
export const sharedViewErrorMessage = (
  error: CustomerViewError,
  locale: AppLocale
): string | undefined =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      SessionRequired: () => m.account_error_session({}, { locale }),
      RateLimited: ({ retryAt }) =>
        Option.match(
          Option.flatMap(Option.fromUndefinedOr(retryAt), parseInstant),
          {
            onNone: () => m.account_error_rate_limited({}, { locale }),
            onSome: (at) =>
              m.account_error_rate_limited_until(
                { time: formatInstant(roundedUpToMinute(at), locale, "time") },
                { locale }
              ),
          }
        ),
      Unavailable: () => m.account_error_unavailable({}, { locale }),
      TimedOut: () => m.account_error_timeout({}, { locale }),
      Unconfirmed: () => m.account_save_unconfirmed({}, { locale }),
      NotSaved: () => m.account_save_not_saved({}, { locale }),
      SaveUnknown: () => m.account_save_unknown({}, { locale }),
      Unexpected: () => m.account_error_unexpected({}, { locale }),
      LinkRequired: ({ reason }) =>
        ({
          "profile-missing": () =>
            m.account_notice_completion_required({}, { locale }),
          "support-required": () =>
            m.account_notice_support_required({}, { locale }),
          "deletion-pending": () =>
            m.account_notice_deletion_pending({}, { locale }),
        })[reason](),
      FeatureUnavailable: () => undefined,
      NotFound: () => undefined,
      AccessCodeUnavailable: () => undefined,
      InvoiceNotIssued: () => undefined,
      AvatarRejected: () => undefined,
      MarketingPreferencesStale: () => undefined,
      AuthRejected: () => undefined,
    })
  );
