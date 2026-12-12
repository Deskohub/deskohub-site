/**
 * Safe customer-account destinations for surfaces that cannot hold a
 * Workspace browser session. These handoffs contain no account data and
 * never claim that a customer action completed.
 */
const handoff = (path: `/${string}`, instruction: string) => ({
  path,
  instruction,
  scope: "navigation" as const,
});

export const accountHandoffs = {
  session: {
    signIn: handoff(
      "/auth/sign-in?returnTo=%2Faccount/profile",
      "Sign in to your Deskohub Workspace account."
    ),
    read: handoff(
      "/account/profile",
      "Sign in to review your account profile and session."
    ),
    signOut: handoff(
      "/account/profile",
      "Review your account and sign out on the Workspace website."
    ),
  },
  profile: {
    read: handoff(
      "/account/profile",
      "Sign in to review your profile on the Workspace website."
    ),
    complete: handoff(
      "/account/profile",
      "Sign in and complete your profile on the Workspace website."
    ),
    update: handoff(
      "/account/profile",
      "Sign in and update your profile on the Workspace website."
    ),
    uploadAvatar: handoff(
      "/account/profile",
      "Sign in and manage your profile photo on the Workspace website."
    ),
    removeAvatar: handoff(
      "/account/profile",
      "Sign in and manage your profile photo on the Workspace website."
    ),
  },
  billing: {
    update: handoff(
      "/account/billing",
      "Sign in and review your billing details on the Workspace website."
    ),
    lookupCompany: handoff(
      "/account/billing",
      "Sign in and look up your business details on the Workspace website."
    ),
  },
  security: {
    listPasskeys: handoff(
      "/account/security",
      "Sign in and review your passkeys on the Workspace website."
    ),
    addPasskey: handoff(
      "/account/security",
      "Sign in and add a passkey on the Workspace website."
    ),
    renamePasskey: handoff(
      "/account/security",
      "Sign in and rename your passkey on the Workspace website."
    ),
    removePasskey: handoff(
      "/account/security",
      "Sign in and remove your passkey on the Workspace website."
    ),
  },
  assistants: {
    list: handoff(
      "/account/assistants",
      "Sign in and review the assistants connected to your account."
    ),
    disconnect: handoff(
      "/account/assistants",
      "Sign in and disconnect an assistant from your account."
    ),
  },
  paymentMethods: {
    list: handoff(
      "/account/billing",
      "Sign in to review your saved payment methods on the Workspace website."
    ),
    startEnrollment: handoff(
      "/account/billing",
      "Sign in to add a payment method on the Workspace website."
    ),
    remove: handoff(
      "/account/billing",
      "Sign in to review and remove a saved payment method on the Workspace website."
    ),
  },
  invoices: {
    list: handoff(
      "/account/billing",
      "Sign in to review your invoices on the Workspace website."
    ),
    download: handoff(
      "/account/billing",
      "Sign in, choose an invoice and download its PDF on the Workspace website."
    ),
    downloadCorrectiveDocument: handoff(
      "/account/billing",
      "Sign in, choose a cancelled invoice and download its credit note on the Workspace website."
    ),
    export: handoff(
      "/account/billing",
      "Sign in and export your invoice list as a CSV on the Workspace website."
    ),
  },
  language: {
    read: handoff(
      "/account/profile",
      "Sign in and review your saved language on the Workspace website."
    ),
    update: handoff(
      "/account/profile",
      "Sign in and change your saved language on the Workspace website."
    ),
  },
  legal: {
    getMarketingPreferences: handoff(
      "/account/legal",
      "Sign in and review your marketing email choices on the Workspace website."
    ),
    saveMarketingPreferences: handoff(
      "/account/legal",
      "Sign in and change your marketing email choices on the Workspace website."
    ),
    openMarketingPreferences: handoff(
      "/account/legal",
      "Sign in and review your marketing email choices on the Workspace website."
    ),
    unsubscribeOneClick: handoff(
      "/account/legal",
      "Use Unsubscribe in your email or turn off marketing emails in your account. Never share the personal email link."
    ),
    getAnalyticsPreference: handoff(
      "/account/legal",
      "Sign in and review your account analytics choice on the Workspace website."
    ),
    saveAnalyticsPreference: handoff(
      "/account/legal",
      "Sign in and change your account analytics choice on the Workspace website."
    ),
    recordDeviceAnalyticsConsent: handoff(
      "/account/legal",
      "Review your device analytics choice on the Workspace website."
    ),
  },
  referrals: {
    summary: handoff(
      "/account/referrals",
      "Sign in to review your referral code and rewards on the Workspace website."
    ),
    acknowledgeSignupNotice: handoff(
      "/account/referrals",
      "Sign in to review your referral notice on the Workspace website."
    ),
  },
  privacy: {
    exportDataAvailability: handoff(
      "/account/danger",
      "Sign in to review the personal data export available for your account."
    ),
    exportData: handoff(
      "/account/danger",
      "Sign in and request a copy of your personal data on the Workspace website."
    ),
    requestDeletion: handoff(
      "/account/danger",
      "Sign in and review the account deletion information on the Workspace website."
    ),
  },
} as const;

export type AccountCapability = keyof typeof accountHandoffs;
export type AccountOperation<Capability extends AccountCapability> =
  keyof (typeof accountHandoffs)[Capability];
