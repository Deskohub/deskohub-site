import type { WorkspaceAdminCliOperationReference } from "@deskohub/workspace-admin-api";
import type {
  CustomerAuthApi,
  WorkspaceCustomerApiWithTeamTable,
} from "@deskohub/workspace-customer-api";
import type { WorkspaceAdapter } from "@deskohub/workspace-ports";
import type { WorkspaceRpcs } from "@deskohub/workspace-rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

type Routes<Groups> = {
  [Group in keyof Groups & string]: Groups[Group] extends {
    readonly endpoints: infer Endpoints;
  }
    ? `${Group}.${keyof Endpoints & string}`
    : never;
}[keyof Groups & string];

type InboundOperation =
  | RpcGroup.Rpcs<typeof WorkspaceRpcs>["_tag"]
  | Routes<typeof WorkspaceCustomerApiWithTeamTable.groups>
  | Routes<typeof CustomerAuthApi.groups>
  | WorkspaceAdminCliOperationReference;

type Operations = WorkspaceAdapter<unknown>;
type Journey = {
  [Audience in keyof Operations]: {
    [Capability in keyof Operations[Audience] &
      string]: `${Audience}.${Capability}.${keyof Operations[Audience][Capability] & string}`;
  }[keyof Operations[Audience] & string];
}[keyof Operations];

/**
 * An application use case can have several transports, or none (e.g. a
 * local server action). A new route needs a destination in the shared
 * contract even during the migration. Keep the pre-migration set shrinking.
 */
type Bind<
  Bindings extends {
    [Key in keyof Bindings]: Key extends Journey ? InboundOperation : never;
  },
> = Bindings;
type Migrated = Bind<{
  "public.discovery.offerings": "booking.listOfferings";
  "public.discovery.availability":
    | "booking.getAvailability"
    | "ReservationAvailability.query";
  "public.discovery.quote":
    | "booking.getQuote"
    | "ReservationPricing.advertisement";
  "customer.savedCards.manage":
    | "account.getSavedCards"
    | "account.startSavedCardEnrollment"
    | "account.verifySavedCardEnrollment"
    | "account.removeSavedCard";
  "customer.subscriptions.start": "PassesCheckout.beginUnlimited";
  "customer.subscriptions.status":
    | "Passes.accountUnlimitedPasses"
    | "passes.getUnlimitedAutoRenewals";
  "customer.subscriptions.cancelRenewal":
    | "Passes.cancelUnlimitedAutoRenewal"
    | "passes.cancelUnlimitedAutoRenewal";
  "administration.dashboard.overview":
    | "AdminReservations.getOverview"
    | "administration.getOverview";
}>;

type Infrastructure =
  | `AnalyticsWarehouse.${"dotyposCustomers"}`
  | `Capabilities.${"exchange"}`
  | `Checkout.${"processMockPaymentWebhook" | "processNexiWebhook"}`
  | `EdgeGateway.${"forward" | "forwardStream"}`
  | `EmailWebhooks.${"receivePostHog" | "receiveResend"}`
  | `Mobile.${"publish"}`;

type ExistingRpc =
  | `Account.${"completeProfile" | "customerLink" | "deleteAccount" | "lookupAresBusiness" | "savedLocalePreference" | "updateLocalePreference" | "updateProfile"}`
  | `AccountDataExport.${"availability" | "snapshot"}`
  | `AdminAccess.${"createStandaloneAccessCode" | "currentAccess" | "grantAdministrator" | "listAdministrators" | "revokeAdministrator"}`
  | `AdminCampaigns.${"listDiscountGroups" | "listPublishedEmails" | "runOperation"}`
  | `AdminCli.${"approveAuthentication" | "describeApproval" | "listSessions" | "renameSession" | "revokeSession"}`
  | `AdminCustomers.${"exportCustomers" | "getCustomer" | "getCustomerActivity" | "getCustomerReservationActivity" | "listCustomerReservations" | "listCustomers" | "searchCustomers"}`
  | `AdminDiscounts.${"codesPage" | "customerCodeCreation" | "customerSections" | "customerVoucherCreation" | "dashboard" | "getCode" | "getVoucher" | "mutate" | "salesPage" | "vouchersPage"}`
  | `AdminEmails.${"authorizeImageUpload" | "createReusableEmail" | "getReusableEmail" | "listLibrary" | "previewDraft" | "writeReusableEmail"}`
  | `AdminInvoices.${"archiveInvoice" | "cancelInvoice" | "createInvoice" | "getInvoice" | "getInvoiceBreadcrumb" | "getInvoiceCorrectiveDocumentPdf" | "getInvoiceCreationDefaults" | "getInvoicePdf" | "getInvoicePreviewPdf" | "listInvoices" | "previewInvoice" | "previewInvoiceCancellation" | "resendInvoice" | "searchInvoiceCustomers"}`
  | `AdminPasses.${"changePass" | "getPass" | "listCustomerPasses" | "listPasses" | "listReservationPassLinks"}`
  | `AdminPayments.${"listFioOrderMovements" | "listFioSettlementQueue" | "listOperations" | "listOrders" | "loadOperation" | "loadOrder" | "recordFioManualRefund"}`
  | `AdminReservations.${"cancelReservation" | "countReservationsNeedingRefund" | "exportReservations" | "findReservationId" | "getBooking" | "getBookingBreadcrumb" | "getReservation" | "getReservationActivity" | "getReservationOverview" | "getReservationProduct" | "listBookings" | "listReservations" | "mutateAccess" | "restoreReservation" | "settleWithdrawal"}`
  | `Avatar.${"commitUpload" | "prepareUpload" | "remove"}`
  | `Checkout.${"applyDiscountCode" | "authorizeMockPayment" | "clearDiscountCode" | "continueReservationPayment" | "decideMockPayment" | "openPayState" | "paymentReturnDestination" | "preparePayState" | "preparePaymentRetry" | "refreshReservationStatus" | "reissuePayState" | "reopenPaymentPage" | "submitReservation"}`
  | `Contact.${"submit"}`
  | `CustomerInvoices.${"correctiveDocument" | "invoice" | "list"}`
  | `EmailPreferences.${"openPreferences" | "unsubscribeOneClick"}`
  | `Gallery.${"images"}`
  | `Legal.${"analyticsPreference" | "clearMarketingManagement" | "confirmMarketingManagement" | "marketingPreferences" | "recordDeviceAnalyticsConsent" | "resolveSilentAnalyticsGrant" | "saveAnalyticsPreference" | "saveMarketingPreferences"}`
  | `Mobile.${"androidRelease" | "androidReleaseVersions" | "latestAndroidRelease" | "manifest"}`
  | `Passes.${"accountEntryPacks" | "resendEntryPackInvitation" | "resolveEntryPackGiftInvitation" | "unlimitedStartDates"}`
  | `PassesCheckout.${"beginEntryPack" | "pay" | "refreshPurchaseStatus" | "reprice"}`
  | `Referrals.${"accountSummary" | "acknowledgeSignupNotice"}`
  | `ReservationAccess.${"state" | "unlimitedState"}`
  | `ReservationAvailability.${"activeReservations" | "calendarLimitations" | "faqOccupancy" | "meetingDates" | "meetingStartTimes" | "officeSeatCapacity" | "tableSlots" | "tables"}`
  | `ReservationInvitees.${"add" | "resend"}`
  | `ReservationInvoice.${"manage" | "state"}`
  | `ReservationPricing.${"calendarDiscounts" | "previewCode"}`
  | `WebMcp.${"prepareQuote"}`
  | `Withdrawals.${"quote" | "record"}`;

type ExistingCustomerHttp =
  | `account.${"getAccount" | "updateProfile" | "updateLocale" | "completeProfile" | "uploadAvatar" | "removeAvatar" | "listPasskeys" | "listAssistantConnections" | "getMarketingPreferences" | "saveMarketingPreferences" | "syncAnalyticsConsent" | "getAnalyticsPreference" | "saveAnalyticsPreference" | "getReferrals" | "acknowledgeSignupReferral" | "getDataExport" | "requestDeletion"}`
  | `reservations.${"listReservations" | "listInvitedReservations" | "getEstablishment" | "getReservationStatus" | "reopenPaymentPage" | "retryPayment" | "getWithdrawalQuote" | "withdrawFromReservation" | "getReservationAccess" | "resendInvitation" | "getReservationInvoice"}`
  | `booking.${"getMeetingRoomStartTimes" | "getMeetingRoomUnavailableDates" | "listLegalDocuments" | "createCheckout" | "applyCheckoutDiscountCode" | "clearCheckoutDiscountCode" | "acceptCheckoutPriceChange" | "submitCheckout"}`
  | `invoices.${"listInvoices" | "getInvoicePdf" | "getCorrectiveDocumentPdf"}`
  | `companies.${"lookupCompany"}`
  | `passes.${"listPassOffers" | "listPasses" | "getPassBookingOptions" | "getUnlimitedAccess" | "getReservationPassFunding" | "resendPassInvitation" | "getUnlimitedStartDates" | "beginPassPurchase" | "getPassPurchaseStatus" | "submitPassPurchase" | "updatePassPurchasePrice"}`
  | `teamTable.${"listOfferings" | "getAvailability" | "getSlots" | "getQuote" | "createCheckout" | "getStatus" | "addInvitees"}`
  | `auth.${"getSession" | "signOut" | "updatePasskey" | "deletePasskey" | "deleteConsent"}`;

type ExistingStaffHttp =
  | `administration.${"getReservationActivity" | "listReservations" | "getReservationAudit" | "getReservation" | "cancelReservation" | "restoreReservation" | "retryReservationWithdrawal" | "backfillReservationProductDetails" | "mutateReservationAccess.retry-failed" | "mutateReservationAccess.reissue" | "mutateReservationAccess.confirm-provider-credential-removed" | "findReservation" | "listBookings" | "getBooking" | "listOrders" | "getOrder" | "listOperations" | "getOperation" | "listCustomers" | "searchCustomers" | "getCustomer" | "getCustomerReservationActivity" | "listCustomerReservations" | "getDiscountDashboard" | "listDiscountGroups" | "getDiscountCode" | "getVoucher" | "listInvoices" | "getInvoice" | "getInvoicePdf" | "getInvoiceCorrectiveDocumentPdf" | "getInvoiceCreationDefaults" | "previewInvoice" | "createInvoice" | "createStandaloneAccessCode" | "resendInvoice" | "cancelInvoice" | "archiveInvoice" | "listSessions" | "mutateDiscounts.create-discount" | "mutateDiscounts.update-discount" | "mutateDiscounts.delete-discount" | "mutateDiscounts.create-code" | "mutateDiscounts.create-customer-code" | "mutateDiscounts.update-code" | "mutateDiscounts.delete-code" | "mutateDiscounts.add-code-customer" | "mutateDiscounts.remove-code-customer" | "mutateDiscounts.make-code-unrestricted" | "mutateDiscounts.create-voucher" | "mutateDiscounts.create-customer-voucher" | "mutateDiscounts.update-voucher" | "mutateDiscounts.delete-voucher" | "mutateDiscounts.add-voucher-customer" | "mutateDiscounts.remove-voucher-customer" | "mutateDiscounts.make-voucher-unrestricted" | "mutateDiscounts.set-customer-discount-group" | "renameSession" | "revokeSession"}`
  | `campaigns.${"listCampaignAudiences" | "getCampaignAudience" | "createCampaignAudience" | "updateCampaignAudience" | "archiveCampaignAudience" | "unarchiveCampaignAudience" | "deleteCampaignAudience" | "listCampaignTemplates" | "previewCampaignTemplate" | "listCampaigns" | "getCampaign" | "getCampaignEditorContent" | "createCampaign" | "updateCampaign" | "duplicateCampaign" | "deleteCampaign" | "previewCampaignRecipients" | "getCampaignSettings" | "testSendCampaign" | "sendCampaign" | "retryCampaign" | "getCampaignSendStatus"}`
  | `automations.${"getAutomation" | "updateAutomationFlow" | "dryRunAutomation" | "getAutomationDryRun" | "activateAutomation" | "pauseAutomation" | "resumeAutomation" | "archiveAutomation" | "listAutomationVersions" | "getAutomationVersion" | "getAutomationRunStats" | "listAutomationRuns" | "getAutomationRun" | "previewCalendarExpression" | "getAutomationEngineHealth"}`
  | `administrators.${"listAdministrators" | "grantAdministrator" | "revokeAdministrator" | "backfillLegacyAdministrator"}`;

type Remaining = ExistingRpc | ExistingCustomerHttp | ExistingStaffHttp;
type Classified = Infrastructure | Remaining | Migrated[keyof Migrated];
type RequireEmpty<Missing extends never> = Missing;

/** Adding, removing or double-counting an operation is a compilation error. */
export type UnclassifiedOperation = RequireEmpty<
  Exclude<InboundOperation, Classified>
>;
export type RetiredOperation = RequireEmpty<
  Exclude<Classified, InboundOperation>
>;
type MultipleJourneys = {
  [Key in keyof Migrated]: Extract<
    Migrated[Key],
    Migrated[Exclude<keyof Migrated, Key>]
  >;
}[keyof Migrated];
export type DuplicateOperation = RequireEmpty<
  | Extract<Remaining, Migrated[keyof Migrated] | Infrastructure>
  | Extract<Infrastructure, Migrated[keyof Migrated]>
  | MultipleJourneys
>;
