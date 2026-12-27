import { Match } from "effect";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";
import type { AccountFeatureWithheldError } from "./backend/account-feature-withheld";
import type { CustomerAccountAccessError } from "./customer-account";

/**
 * Words a refused account operation in the action's locale, never naming an
 * action, since every account action uses it. An unavailable account doesn't
 * say whether a change was applied, so it reads as unreachable, not as a
 * failed change; a form settles such an answer with `settleUnclearAction`. A
 * withheld feature reads the same, without naming the feature.
 */
export const accountActionError =
  (locale: Locale) =>
  (
    cause: CustomerAccountAccessError | AccountFeatureWithheldError
  ): PublicSafeActionError =>
    Match.value(cause).pipe(
      Match.tagsExhaustive({
        CustomerAccountAccessError: (access) =>
          new PublicSafeActionError({
            message: accountActionErrorMessage(access, locale),
            cause: access,
          }),
        AccountFeatureWithheldError: () =>
          new PublicSafeActionError({
            message: m.accountUnavailableDescription({}, { locale }),
          }),
      })
    );

const accountActionErrorMessage = (
  cause: CustomerAccountAccessError,
  locale: Locale
) => {
  if (cause.reason === "unauthenticated") {
    return m.accountSessionExpired({}, { locale });
  }
  if (
    cause.reason === "link-required" &&
    cause.linkReason === "deletion-requested"
  ) {
    return m.accountDeletionPendingError({}, { locale });
  }
  return m.accountUnavailableDescription({}, { locale });
};
