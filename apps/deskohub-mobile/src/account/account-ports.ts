import type { SignInScreen } from "../auth/sign-in-screen";
import type { AccountIndexScreen } from "./account-index-screen";
import type { AssistantsScreen } from "./assistants/assistants-screen";
import type { BillingScreen } from "./billing/billing-screen";
import type { DangerZoneScreen } from "./danger/danger-zone-screen";
import type { InvoicesScreen } from "./invoices/invoices-screen";
import type { LanguageScreen } from "./language/language-screen";
import type { LegalScreen } from "./legal/legal-screen";
import type { PaymentMethodsHandoffScreen } from "./payment-methods-handoff";
import type { ProfileScreen } from "./profile/profile-screen";
import type { ReferralsScreen } from "./referrals/referrals-screen";
import type { SecurityScreen } from "./security/security-screen";
import type { SignOutButton } from "./sign-out-button";

/**
 * Expo screens and visible controls that implement each account action.
 * Native and PWA share these bindings; browser-only card handling and invoice
 * export continue on the authenticated Workspace website through handoffs.
 */
export type AccountBindings = {
  session: {
    signIn: typeof SignInScreen;
    read: typeof AccountIndexScreen;
    signOut: typeof SignOutButton;
  };
  profile: {
    read: typeof AccountIndexScreen;
    complete: typeof AccountIndexScreen;
    update: typeof ProfileScreen;
    uploadAvatar: typeof ProfileScreen;
    removeAvatar: typeof ProfileScreen;
  };
  billing: {
    update: typeof BillingScreen;
    lookupCompany: typeof BillingScreen;
  };
  security: {
    listPasskeys: typeof SecurityScreen;
    addPasskey: typeof SecurityScreen;
    renamePasskey: typeof SecurityScreen;
    removePasskey: typeof SecurityScreen;
  };
  assistants: {
    list: typeof AssistantsScreen;
    disconnect: typeof AssistantsScreen;
  };
  paymentMethods: {
    list: typeof PaymentMethodsHandoffScreen;
    startEnrollment: typeof PaymentMethodsHandoffScreen;
    remove: typeof PaymentMethodsHandoffScreen;
  };
  invoices: {
    list: typeof InvoicesScreen;
    download: typeof InvoicesScreen;
    downloadCorrectiveDocument: typeof InvoicesScreen;
    export: typeof InvoicesScreen;
  };
  language: {
    read: typeof LanguageScreen;
    update: typeof LanguageScreen;
  };
  legal: {
    getMarketingPreferences: typeof LegalScreen;
    saveMarketingPreferences: typeof LegalScreen;
    openMarketingPreferences: typeof LegalScreen;
    unsubscribeOneClick: typeof LegalScreen;
    getAnalyticsPreference: typeof LegalScreen;
    saveAnalyticsPreference: typeof LegalScreen;
    recordDeviceAnalyticsConsent: typeof import("../consent/account-consent-sync").syncAccountAnalyticsConsent;
  };
  referrals: {
    summary: typeof ReferralsScreen;
    acknowledgeSignupNotice: typeof ReferralsScreen;
  };
  privacy: {
    exportDataAvailability: typeof DangerZoneScreen;
    exportData: typeof DangerZoneScreen;
    requestDeletion: typeof DangerZoneScreen;
  };
};
