/**
 * Registered customer transports assigned to the account capability ports.
 * Local Server Actions remain in the website binding and have no RPC tag.
 */
export type AccountJourneys = {
  "customer.paymentMethods.list": "SavedCards.list" | "account.getSavedCards";
  "customer.paymentMethods.startEnrollment":
    | "SavedCards.startEnrollment"
    | "SavedCards.settleEnrollment"
    | "account.startSavedCardEnrollment"
    | "account.verifySavedCardEnrollment";
  "customer.paymentMethods.remove":
    | "SavedCards.remove"
    | "account.removeSavedCard";
  "customer.session.read":
    | "auth.getSession"
    | "Account.isSignedIn"
    | "Account.agentSession";
  "customer.session.signIn": "auth.googleSignInStatus";
  "customer.session.signOut": "auth.signOut";
  "customer.profile.read":
    | "Account.customerLink"
    | "account.getAccount"
    | "Account.page"
    | "Account.storedProfile"
    | "Account.reservationCheckout";
  "customer.profile.complete":
    | "Account.completeProfile"
    | "account.completeProfile";
  "customer.profile.update": "Account.updateProfile" | "account.updateProfile";
  "customer.profile.uploadAvatar":
    | "Avatar.prepareUpload"
    | "Avatar.commitUpload"
    | "account.uploadAvatar";
  "customer.profile.removeAvatar": "Avatar.remove" | "account.removeAvatar";
  "customer.billing.lookupCompany":
    | "Account.lookupAresBusiness"
    | "companies.lookupCompany";
  "customer.security.listPasskeys": "account.listPasskeys";
  "customer.security.renamePasskey": "auth.updatePasskey";
  "customer.security.removePasskey": "auth.deletePasskey";
  "customer.assistants.list":
    | "account.listAssistantConnections"
    | "Account.agentConsent";
  "customer.assistants.disconnect": "auth.deleteConsent";
  "customer.invoices.list": "CustomerInvoices.list" | "invoices.listInvoices";
  "customer.invoices.download":
    | "CustomerInvoices.invoice"
    | "invoices.getInvoicePdf";
  "customer.invoices.downloadCorrectiveDocument":
    | "CustomerInvoices.correctiveDocument"
    | "CustomerInvoices.partialCreditDocument"
    | "invoices.getCorrectiveDocumentPdf"
    | "invoices.getPartialCreditPdf";
  "customer.language.read": "Account.savedLocalePreference";
  "customer.language.update":
    | "Account.updateLocalePreference"
    | "account.updateLocale";
  "customer.legal.openMarketingPreferences": "EmailPreferences.openPreferences";
  "customer.legal.getMarketingPreferences":
    | "Legal.marketingPreferences"
    | "account.getMarketingPreferences";
  "customer.legal.unsubscribeOneClick": "EmailPreferences.unsubscribeOneClick";
  "customer.legal.saveMarketingPreferences":
    | "Legal.clearMarketingManagement"
    | "Legal.confirmMarketingManagement"
    | "Legal.saveMarketingPreferences"
    | "account.saveMarketingPreferences";
  "customer.legal.getAnalyticsPreference":
    | "Legal.analyticsPreference"
    | "account.getAnalyticsPreference";
  "customer.legal.saveAnalyticsPreference":
    | "Legal.saveAnalyticsPreference"
    | "account.saveAnalyticsPreference";
  "customer.legal.recordDeviceAnalyticsConsent":
    | "Legal.recordDeviceAnalyticsConsent"
    | "account.syncAnalyticsConsent";
  "customer.referrals.summary":
    | "Referrals.accountSummary"
    | "account.getReferrals";
  "customer.referrals.acknowledgeSignupNotice":
    | "Referrals.acknowledgeSignupNotice"
    | "account.acknowledgeSignupReferral";
  "customer.privacy.exportDataAvailability": "AccountDataExport.availability";
  "customer.privacy.exportData":
    | "AccountDataExport.snapshot"
    | "account.getDataExport";
  "customer.privacy.requestDeletion":
    | "Account.deleteAccount"
    | "account.requestDeletion";
};
