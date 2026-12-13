import type AssistantsRoute from "../../app/(account)/(tabs)/account/assistants";
import type BillingRoute from "../../app/(account)/(tabs)/account/billing";
import type DangerZoneRoute from "../../app/(account)/(tabs)/account/danger";
import type AccountIndexRoute from "../../app/(account)/(tabs)/account/index";
import type InvoicesRoute from "../../app/(account)/(tabs)/account/invoices";
import type LanguageRoute from "../../app/(account)/(tabs)/account/language";
import type LegalRoute from "../../app/(account)/(tabs)/account/legal";
import type PaymentMethodsRoute from "../../app/(account)/(tabs)/account/payment-methods";
import type ProfileRoute from "../../app/(account)/(tabs)/account/profile";
import type ReferralsRoute from "../../app/(account)/(tabs)/account/referrals";
import type SecurityRoute from "../../app/(account)/(tabs)/account/security";
import type SignInRoute from "../../app/sign-in";
import type { AccountIndexControls } from "./account-index-screen";
import type { SignOutButton } from "./sign-out-button";

export type OnboardingRoutes = {
  index: typeof import("../../app/(account)/onboarding/index").default;
  billing: typeof import("../../app/(account)/onboarding/billing").default;
  done: typeof import("../../app/(account)/onboarding/done").default;
};

/**
 * Expo screens and visible controls that implement each account action.
 * Native and PWA share these bindings; invoice export continues on the authenticated Workspace website.
 */
export type AccountBindings = {
  session: {
    signIn: typeof SignInRoute;
    read: typeof AccountIndexRoute;
    signOut: typeof SignOutButton;
  };
  profile: {
    read: typeof AccountIndexRoute;
    complete:
      | typeof import("../../app/(account)/onboarding/_layout").default
      | OnboardingRoutes[keyof OnboardingRoutes];
    update: typeof ProfileRoute;
    uploadAvatar: typeof ProfileRoute;
    removeAvatar: typeof ProfileRoute;
  };
  billing: {
    update: typeof BillingRoute;
    lookupCompany: typeof BillingRoute;
  };
  security: {
    listPasskeys: typeof SecurityRoute;
    addPasskey: typeof SecurityRoute;
    renamePasskey: typeof SecurityRoute;
    removePasskey: typeof SecurityRoute;
  };
  assistants: {
    list: typeof AssistantsRoute;
    disconnect: typeof AssistantsRoute;
  };
  paymentMethods: {
    list: typeof PaymentMethodsRoute;
    startEnrollment: typeof PaymentMethodsRoute;
    remove: typeof PaymentMethodsRoute;
  };
  invoices: {
    list: typeof InvoicesRoute;
    download: typeof InvoicesRoute;
    downloadCorrectiveDocument: typeof InvoicesRoute;
    export: typeof InvoicesRoute;
  };
  language: {
    read: typeof LanguageRoute;
    update: typeof LanguageRoute;
  };
  legal: {
    getMarketingPreferences: typeof LegalRoute;
    saveMarketingPreferences: typeof LegalRoute;
    openMarketingPreferences: typeof LegalRoute;
    unsubscribeOneClick: typeof LegalRoute;
    getAnalyticsPreference: typeof LegalRoute;
    saveAnalyticsPreference: typeof LegalRoute;
    recordDeviceAnalyticsConsent: typeof import("../consent/account-consent-sync").syncAccountAnalyticsConsent;
  };
  referrals: {
    summary: typeof ReferralsRoute;
    acknowledgeSignupNotice: AccountIndexControls["acknowledgeSignupNotice"];
  };
  privacy: {
    exportDataAvailability: typeof DangerZoneRoute;
    exportData: typeof DangerZoneRoute;
    requestDeletion: typeof DangerZoneRoute;
  };
};
