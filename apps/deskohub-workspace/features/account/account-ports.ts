import type { ConsentBanner } from "../cookie-consent/components/consent-banner";
import type { AccountPage } from "./components/account-page";
import type { BillingScreen } from "./components/billing/billing-screen";
import type { InvoiceHistoryPanel } from "./components/billing/invoice-history";
import type { SavedPaymentCards } from "./components/billing/saved-payment-cards";
import type { CustomerAgentConnectionsSection } from "./components/customer-agent-connections/customer-agent-connections-section";
import type { DeleteAccountCard } from "./components/delete-account-card";
import type { AccountDataExport } from "./components/legal/account-data-export";
import type { LegalScreen } from "./components/legal/legal-screen";
import type { SignInSecurityScreen } from "./components/passkeys/sign-in-security-screen";
import type { ProfileScreen } from "./components/profile/profile-screen";
import type { ReferralScreen } from "./components/referral-screen";
import type { SignInRouteCard } from "./components/sign-in-route";
import type { SignOutButton } from "./components/sign-out-button";

/**
 * Website handlers and visible controls that implement each account action.
 * These are type-only references so the inventory does not alter module
 * boundaries or pull server code into client bundles.
 */
export type AccountBindings = {
  session: {
    signIn: typeof SignInRouteCard;
    read: typeof AccountPage;
    signOut: typeof SignOutButton;
  };
  profile: {
    read: typeof AccountPage;
    complete: typeof import("./actions").completeCustomerProfile;
    update: typeof import("./actions").updateCustomerProfile;
    uploadAvatar: typeof import("./avatar-actions").uploadCustomerAvatar;
    removeAvatar: typeof import("./avatar-actions").removeCustomerAvatar;
  };
  billing: {
    update: typeof BillingScreen;
    lookupCompany: typeof import("./actions").lookupAresBusiness;
  };
  security: {
    listPasskeys: typeof SignInSecurityScreen;
    addPasskey: typeof SignInSecurityScreen;
    renamePasskey: typeof SignInSecurityScreen;
    removePasskey: typeof SignInSecurityScreen;
  };
  assistants: {
    list: typeof CustomerAgentConnectionsSection;
    disconnect: typeof CustomerAgentConnectionsSection;
  };
  paymentMethods: {
    list: typeof SavedPaymentCards;
    startEnrollment: typeof import("./saved-card-actions").startSavedCardEnrollment;
    remove: typeof import("./saved-card-actions").removeSavedCard;
  };
  invoices: {
    list: typeof InvoiceHistoryPanel;
    download: typeof import("./customer-invoice-download-route.server").makeCustomerInvoicePdfGet;
    downloadCorrectiveDocument: typeof import("./customer-invoice-download-route.server").makeCustomerCorrectiveDocumentPdfGet;
    export: typeof import("./customer-invoice-download-route.server").makeCustomerInvoiceExportGet;
  };
  language: {
    read: typeof ProfileScreen;
    update: typeof import("./actions").updateLocalePreference;
  };
  legal: {
    getMarketingPreferences: typeof LegalScreen;
    saveMarketingPreferences: typeof LegalScreen;
    openMarketingPreferences: typeof import("../../app/api/email-campaigns/unsubscribe/route").GET;
    unsubscribeOneClick: typeof import("../../app/api/email-campaigns/unsubscribe/route").POST;
    getAnalyticsPreference: typeof LegalScreen;
    saveAnalyticsPreference: typeof LegalScreen;
    recordDeviceAnalyticsConsent: typeof ConsentBanner;
  };
  referrals: {
    summary: typeof ReferralScreen;
    acknowledgeSignupNotice: typeof import("./actions").acknowledgeSignupReferralNotice;
  };
  privacy: {
    exportDataAvailability: typeof AccountDataExport;
    exportData: typeof import("./account-data-export-route.server").makeAccountDataExportGet;
    requestDeletion: typeof DeleteAccountCard;
  };
};
