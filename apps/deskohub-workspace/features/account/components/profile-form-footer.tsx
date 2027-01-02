"use client";

import type { ProfileFormSection } from "@/features/account/components/profile-form-model";
import { type Locale, m } from "@/features/i18n";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { Button } from "@/shared/components/ui/button";

/** The latest profile save's result, as `useWorkspaceAction` reports it. */
type ProfileSaveResult = {
  readonly data?: {
    readonly status: string;
    readonly reason?: string | undefined;
  };
  readonly validationErrors?: object;
};

type ProfileFormFooterProps = {
  readonly locale: Locale;
  readonly isComplete: boolean;
  readonly section: ProfileFormSection;
  readonly result: ProfileSaveResult;
  readonly isExecuting: boolean;
  readonly isRefreshPending: boolean;
};

/**
 * Why the latest save isn't known to be stored: invalid fields, a profile
 * read again without the details, or one that couldn't be read. At most one
 * shows.
 */
const profileSaveFailureMessage = (
  { data, validationErrors }: ProfileSaveResult,
  isComplete: boolean,
  locale: Locale
) => {
  if (validationErrors && Object.keys(validationErrors).length > 0) {
    return m.accountProfileValidationError({}, { locale });
  }
  if (data?.status === "not-saved") {
    return isComplete
      ? m.accountCompletionNotSaved({}, { locale })
      : m.accountProfileNotSaved({}, { locale });
  }
  if (data?.status === "unconfirmed") {
    // A reason brings its own next step, so the copy after it adds none.
    if (data.reason) {
      const unconfirmed = isComplete
        ? m.accountCompletionUnconfirmedAfterReason({}, { locale })
        : m.accountProfileUnconfirmedAfterReason({}, { locale });
      return `${data.reason} ${unconfirmed}`;
    }
    return isComplete
      ? m.accountCompletionUnconfirmed({}, { locale })
      : m.accountProfileUnconfirmed({}, { locale });
  }
  return undefined;
};

/** The save feedback region and the submit button below the form. */
export function ProfileFormFooter({
  locale,
  isComplete,
  section,
  result,
  isExecuting,
  isRefreshPending,
}: ProfileFormFooterProps) {
  const failureMessage = profileSaveFailureMessage(result, isComplete, locale);
  const isSaved =
    result.data !== undefined &&
    result.data.status !== "referral-code-unavailable" &&
    failureMessage === undefined;
  return (
    <>
      <div
        aria-live="polite"
        className="min-h-5 text-sm"
        id="account-profile-feedback"
      >
        {isSaved && (
          <p className="text-success-ink">
            {isComplete
              ? m.accountCompletionSaved({}, { locale })
              : m.accountProfileSaved({}, { locale })}
          </p>
        )}
        {failureMessage && (
          <p className="text-account-danger">{failureMessage}</p>
        )}
      </div>

      <ProfileFormSubmitButton
        isComplete={isComplete}
        isExecuting={isExecuting}
        isRefreshPending={isRefreshPending}
        locale={locale}
        section={section}
      />
    </>
  );
}

function ProfileFormSubmitButton({
  loading,
  locale,
  isComplete,
  section,
  isExecuting,
  isRefreshPending,
}: Omit<ProfileFormFooterProps, "result"> & {
  readonly loading?: boolean;
}) {
  const isReady = useClientReady();
  const { shape, size, label } = isComplete
    ? ({
        shape: "pill",
        size: "default",
        label: m.accountCompletionSubmit,
      } as const)
    : ({ shape: "rounded", size: "sm", label: m.accountProfileSave } as const);
  return (
    <Button
      loading={loading}
      caps={!isComplete}
      disabled={!isReady || isExecuting || isRefreshPending}
      id="account-profile-submit"
      shape={shape}
      size={size}
      tone={
        !isComplete && section === "billing" ? "navy-blue" : "burned-orange"
      }
      type="submit"
    >
      {isExecuting
        ? m.accountProfileSaving({}, { locale })
        : label({}, { locale })}
    </Button>
  );
}
