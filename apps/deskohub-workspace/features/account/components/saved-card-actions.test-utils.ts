const unavailable = () => Promise.resolve({ serverError: "unused" });

export const unavailableSavedCardActions = () =>
  ({
    startSavedCardEnrollment: unavailable,
    removeSavedCard: unavailable,
    replaceUnlimitedRenewalCard: unavailable,
    verifyUnlimitedRenewalCardReplacement: unavailable,
  }) satisfies typeof import("@/features/account/saved-card-actions");
