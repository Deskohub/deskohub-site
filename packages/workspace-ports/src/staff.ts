import type { ActionBindings, BrowserActions } from "./handoffs";

/**
 * When a surface uses a browser handoff, the protected Workspace site checks
 * the staff session and authorization. A handoff carries no staff identity and
 * never proves that an operation completed.
 */

const openWorkflow = <Path extends `/admin/${string}`>(
  path: Path,
  instruction: string
) => ({ path, instruction, scope: "navigation" }) as const;

/** CLI maintenance commands shared by MCP guidance and protected web handoffs. */
export const staffBackfillCommands = {
  reservationProductDetails: {
    dryRun: "dhw reservations backfill-product-details --dry-run",
    apply: "dhw reservations backfill-product-details",
  },
  legacyAdministrator: {
    dryRun:
      "dhw administrators backfill-legacy --legacy-username <username> --email <email> --dry-run",
    apply:
      "dhw administrators backfill-legacy --legacy-username <username> --email <email>",
  },
} as const;

const workflows = {
  accessCodes: openWorkflow(
    "/admin/access-codes",
    "Sign in to the Workspace administration site to create or manage access codes."
  ),
  administrators: openWorkflow(
    "/admin/administrators",
    "Sign in to the Workspace administration site to review administrator access."
  ),
  bookings: openWorkflow(
    "/admin/bookings",
    "Sign in to the Workspace administration site to review booking records."
  ),
  cliAuthentication: openWorkflow(
    "/admin/cli/authenticate",
    "To approve a pending CLI login, run dhw auth on that device and open its one-time private approval link. This generic page has no request code and cannot approve a request."
  ),
  cliSessions: openWorkflow(
    "/admin/cli/sessions",
    "Sign in to the Workspace administration site to review and manage CLI sessions."
  ),
  codes: openWorkflow(
    "/admin/codes",
    "Sign in to the Workspace administration site to review discount codes."
  ),
  customers: openWorkflow(
    "/admin/customers",
    "Sign in to the Workspace administration site to review customer records."
  ),
  discounts: openWorkflow(
    "/admin/discounts",
    "Sign in to the Workspace administration site to review and manage discounts."
  ),
  campaigns: openWorkflow(
    "/admin/email-campaigns",
    "Sign in, choose the campaign, then continue its email or automation workflow."
  ),
  audiences: openWorkflow(
    "/admin/email-audiences",
    "Sign in to the Workspace administration site to review and manage email audiences."
  ),
  emailLibrary: openWorkflow(
    "/admin/email-campaigns/library",
    "Sign in to the Workspace administration site to review and manage reusable emails."
  ),
  invoices: openWorkflow(
    "/admin/invoices",
    "Sign in to the Workspace administration site to review and manage invoices."
  ),
  operations: openWorkflow(
    "/admin/operations",
    "Sign in to the Workspace administration site to review payment operations."
  ),
  orders: openWorkflow(
    "/admin/orders",
    "Sign in to the Workspace administration site to review orders and settlement details."
  ),
  passes: openWorkflow(
    "/admin/passes",
    "Sign in to the Workspace administration site to review and manage passes."
  ),
  reservations: openWorkflow(
    "/admin/reservations",
    "Sign in to the Workspace administration site to review and manage reservations."
  ),
  reservationProductDetailsBackfill: openWorkflow(
    "/admin/reservations?workflow=product-details-backfill",
    `Review the reservation product-details backfill. Run ${staffBackfillCommands.reservationProductDetails.dryRun} first, inspect the result, then run ${staffBackfillCommands.reservationProductDetails.apply} and confirm at the CLI prompt.`
  ),
  legacyAdministratorBackfill: openWorkflow(
    "/admin/administrators?workflow=legacy-administrator-backfill",
    `Review the legacy administrator backfill. Run ${staffBackfillCommands.legacyAdministrator.dryRun} first, inspect the result, then run ${staffBackfillCommands.legacyAdministrator.apply} with the same values and confirm at the CLI prompt.`
  ),
  sales: openWorkflow(
    "/admin/sales",
    "Sign in to the Workspace administration site to review sales."
  ),
  vouchers: openWorkflow(
    "/admin/vouchers",
    "Sign in to the Workspace administration site to review and manage vouchers."
  ),
} as const;

export const staffHandoffs = {
  access: {
    "AdminAccess.createStandaloneAccessCode": workflows.accessCodes,
    "administration.createStandaloneAccessCode": workflows.accessCodes,
    "AdminAccess.currentAccess": workflows.administrators,
    "AdminAccess.grantAdministrator": workflows.administrators,
    "AdminAccess.listAdministrators": workflows.administrators,
    "AdminAccess.revokeAdministrator": workflows.administrators,
  },
  campaigns: {
    "AdminCampaigns.listDiscountGroups": workflows.discounts,
    "AdminCampaigns.listPublishedEmails": workflows.campaigns,
    "AdminCampaigns.runOperation": workflows.campaigns,
    "campaigns.listCampaignAudiences": workflows.audiences,
    "campaigns.getCampaignAudience": workflows.audiences,
    "campaigns.createCampaignAudience": workflows.audiences,
    "campaigns.updateCampaignAudience": workflows.audiences,
    "campaigns.archiveCampaignAudience": workflows.audiences,
    "campaigns.unarchiveCampaignAudience": workflows.audiences,
    "campaigns.deleteCampaignAudience": workflows.audiences,
    "campaigns.listCampaignTemplates": workflows.campaigns,
    "campaigns.previewCampaignTemplate": workflows.campaigns,
    "campaigns.listCampaigns": workflows.campaigns,
    "campaigns.getCampaign": workflows.campaigns,
    "campaigns.getCampaignEditorContent": workflows.campaigns,
    "campaigns.createCampaign": workflows.campaigns,
    "campaigns.updateCampaign": workflows.campaigns,
    "campaigns.duplicateCampaign": workflows.campaigns,
    "campaigns.deleteCampaign": workflows.campaigns,
    "campaigns.previewCampaignRecipients": workflows.campaigns,
    "campaigns.getCampaignSettings": workflows.campaigns,
    "campaigns.testSendCampaign": workflows.campaigns,
    "campaigns.sendCampaign": workflows.campaigns,
    "campaigns.retryCampaign": workflows.campaigns,
    "campaigns.getCampaignSendStatus": workflows.campaigns,
  },
  cli: {
    "AdminCli.approveAuthentication": workflows.cliAuthentication,
    "AdminCli.describeApproval": workflows.cliAuthentication,
    "AdminCli.listSessions": workflows.cliSessions,
    "AdminCli.renameSession": workflows.cliSessions,
    "AdminCli.revokeSession": workflows.cliSessions,
    "administration.listSessions": workflows.cliSessions,
    "administration.renameSession": workflows.cliSessions,
    "administration.revokeSession": workflows.cliSessions,
  },
  customers: {
    "AdminCustomers.exportCustomers": workflows.customers,
    "AdminCustomers.getCustomer": workflows.customers,
    "AdminCustomers.getCustomerActivity": workflows.customers,
    "AdminCustomers.getCustomerReservationActivity": workflows.customers,
    "AdminCustomers.listCustomerReservations": workflows.customers,
    "AdminCustomers.listCustomers": workflows.customers,
    "AdminCustomers.searchCustomers": workflows.customers,
    "administration.listCustomers": workflows.customers,
    "administration.searchCustomers": workflows.customers,
    "administration.getCustomer": workflows.customers,
    "administration.getCustomerReservationActivity": workflows.customers,
    "administration.listCustomerReservations": workflows.customers,
  },
  discounts: {
    "AdminDiscounts.codesPage": workflows.codes,
    "AdminDiscounts.customerCodeCreation": workflows.codes,
    "AdminDiscounts.customerSections": workflows.customers,
    "AdminDiscounts.customerVoucherCreation": workflows.vouchers,
    "AdminDiscounts.dashboard": workflows.discounts,
    "AdminDiscounts.getCode": workflows.codes,
    "AdminDiscounts.getVoucher": workflows.vouchers,
    "AdminDiscounts.mutate": workflows.discounts,
    "AdminDiscounts.salesPage": workflows.sales,
    "AdminDiscounts.vouchersPage": workflows.vouchers,
    "administration.getDiscountDashboard": workflows.discounts,
    "administration.listDiscountGroups": workflows.discounts,
    "administration.getDiscountCode": workflows.discounts,
    "administration.getVoucher": workflows.vouchers,
    "administration.mutateDiscounts.create-discount": workflows.discounts,
    "administration.mutateDiscounts.update-discount": workflows.discounts,
    "administration.mutateDiscounts.delete-discount": workflows.discounts,
    "administration.mutateDiscounts.create-code": workflows.codes,
    "administration.mutateDiscounts.create-customer-code": workflows.customers,
    "administration.mutateDiscounts.update-code": workflows.discounts,
    "administration.mutateDiscounts.delete-code": workflows.discounts,
    "administration.mutateDiscounts.add-code-customer": workflows.customers,
    "administration.mutateDiscounts.remove-code-customer": workflows.customers,
    "administration.mutateDiscounts.make-code-unrestricted":
      workflows.discounts,
    "administration.mutateDiscounts.create-voucher": workflows.vouchers,
    "administration.mutateDiscounts.create-customer-voucher":
      workflows.vouchers,
    "administration.mutateDiscounts.update-voucher": workflows.vouchers,
    "administration.mutateDiscounts.delete-voucher": workflows.vouchers,
    "administration.mutateDiscounts.add-voucher-customer": workflows.vouchers,
    "administration.mutateDiscounts.remove-voucher-customer":
      workflows.vouchers,
    "administration.mutateDiscounts.make-voucher-unrestricted":
      workflows.vouchers,
    "administration.mutateDiscounts.set-customer-discount-group":
      workflows.customers,
  },
  emails: {
    "AdminEmails.authorizeImageUpload": workflows.emailLibrary,
    "AdminEmails.createReusableEmail": workflows.emailLibrary,
    "AdminEmails.getReusableEmail": workflows.emailLibrary,
    "AdminEmails.listLibrary": workflows.emailLibrary,
    "AdminEmails.previewDraft": workflows.emailLibrary,
    "AdminEmails.writeReusableEmail": workflows.emailLibrary,
  },
  invoices: {
    "AdminInvoices.archiveInvoice": workflows.invoices,
    "AdminInvoices.cancelInvoice": workflows.invoices,
    "AdminInvoices.createInvoice": workflows.invoices,
    "AdminInvoices.getInvoice": workflows.invoices,
    "AdminInvoices.getInvoiceBreadcrumb": workflows.invoices,
    "AdminInvoices.getInvoiceCorrectiveDocumentPdf": workflows.invoices,
    "AdminInvoices.getInvoiceCreationDefaults": workflows.invoices,
    "AdminInvoices.getInvoicePdf": workflows.invoices,
    "AdminInvoices.getInvoicePreviewPdf": workflows.invoices,
    "AdminInvoices.listInvoices": workflows.invoices,
    "AdminInvoices.previewInvoice": workflows.invoices,
    "AdminInvoices.previewInvoiceCancellation": workflows.invoices,
    "AdminInvoices.resendInvoice": workflows.invoices,
    "AdminInvoices.searchInvoiceCustomers": workflows.invoices,
    "administration.listInvoices": workflows.invoices,
    "administration.getInvoice": workflows.invoices,
    "administration.getInvoicePdf": workflows.invoices,
    "administration.getInvoiceCorrectiveDocumentPdf": workflows.invoices,
    "administration.getInvoiceCreationDefaults": workflows.invoices,
    "administration.previewInvoice": workflows.invoices,
    "administration.createInvoice": workflows.invoices,
    "administration.resendInvoice": workflows.invoices,
    "administration.cancelInvoice": workflows.invoices,
    "administration.archiveInvoice": workflows.invoices,
  },
  operations: {
    "AdminPayments.listOperations": workflows.operations,
    "AdminPayments.loadOperation": workflows.operations,
    "administration.listOperations": workflows.operations,
    "administration.getOperation": workflows.operations,
  },
  orders: {
    "AdminPayments.listOrders": workflows.orders,
    "AdminPayments.loadOrder": workflows.orders,
    "administration.listOrders": workflows.orders,
    "administration.getOrder": workflows.orders,
  },
  payments: {
    "AdminPayments.listFioOrderMovements": workflows.orders,
    "AdminPayments.listFioSettlementQueue": workflows.orders,
    "AdminPayments.recordFioManualRefund": workflows.orders,
  },
  passes: {
    "AdminPasses.changePass": workflows.passes,
    "AdminPasses.getPass": workflows.passes,
    "AdminPasses.listCustomerPasses": workflows.passes,
    "AdminPasses.listHeldChanges": workflows.passes,
    "AdminPasses.listHeldWithdrawals": workflows.passes,
    "AdminPasses.listUnreleased": workflows.passes,
    "AdminPasses.listPasses": workflows.passes,
    "AdminPasses.listReservationPassLinks": workflows.passes,
    "AdminPasses.retryWithdrawal": workflows.passes,
    "administration.listHeldPassChanges": workflows.passes,
    "administration.listHeldPassWithdrawals": workflows.passes,
    "administration.retryPassWithdrawal": workflows.passes,
  },
  reservations: {
    "AdminReservations.cancelReservation": workflows.reservations,
    "AdminReservations.countReservationsNeedingAttention":
      workflows.reservations,
    "AdminReservations.countReservationsNeedingRefund": workflows.reservations,
    "AdminReservations.exportReservations": workflows.reservations,
    "AdminReservations.findReservationId": workflows.reservations,
    "AdminReservations.getBooking": workflows.bookings,
    "AdminReservations.getBookingBreadcrumb": workflows.bookings,
    "AdminReservations.getReservation": workflows.reservations,
    "AdminReservations.getReservationActivity": workflows.reservations,
    "AdminReservations.getReservationOverview": workflows.reservations,
    "AdminReservations.getReservationProduct": workflows.reservations,
    "AdminReservations.listBookings": workflows.bookings,
    "AdminReservations.listReservations": workflows.reservations,
    "AdminReservations.mutateAccess": workflows.reservations,
    "AdminReservations.restoreReservation": workflows.reservations,
    "AdminReservations.settleWithdrawal": workflows.reservations,
    "administration.getReservationActivity": workflows.reservations,
    "administration.listReservations": workflows.reservations,
    "administration.getReservationAudit": workflows.reservations,
    "administration.getReservation": workflows.reservations,
    "administration.cancelReservation": workflows.reservations,
    "administration.restoreReservation": workflows.reservations,
    "administration.retryReservationWithdrawal": workflows.reservations,
    "administration.backfillReservationProductDetails":
      workflows.reservationProductDetailsBackfill,
    "administration.mutateReservationAccess.retry-failed":
      workflows.reservations,
    "administration.mutateReservationAccess.reissue": workflows.reservations,
    "administration.mutateReservationAccess.confirm-provider-credential-removed":
      workflows.reservations,
    "administration.findReservation": workflows.bookings,
    "administration.listBookings": workflows.bookings,
    "administration.getBooking": workflows.bookings,
  },
  automations: {
    "automations.getAutomation": workflows.campaigns,
    "automations.updateAutomationFlow": workflows.campaigns,
    "automations.dryRunAutomation": workflows.campaigns,
    "automations.getAutomationDryRun": workflows.campaigns,
    "automations.activateAutomation": workflows.campaigns,
    "automations.pauseAutomation": workflows.campaigns,
    "automations.resumeAutomation": workflows.campaigns,
    "automations.archiveAutomation": workflows.campaigns,
    "automations.listAutomationVersions": workflows.campaigns,
    "automations.getAutomationVersion": workflows.campaigns,
    "automations.getAutomationRunStats": workflows.campaigns,
    "automations.listAutomationRuns": workflows.campaigns,
    "automations.getAutomationRun": workflows.campaigns,
    "automations.previewCalendarExpression": workflows.campaigns,
    "automations.getAutomationEngineHealth": workflows.campaigns,
  },
  administrators: {
    "administrators.listAdministrators": workflows.administrators,
    "administrators.grantAdministrator": workflows.administrators,
    "administrators.revokeAdministrator": workflows.administrators,
    "administrators.backfillLegacyAdministrator":
      workflows.legacyAdministratorBackfill,
  },
} as const satisfies BrowserActions;

export type StaffPort = {
  readonly [Capability in keyof typeof staffHandoffs]: keyof (typeof staffHandoffs)[Capability] &
    string;
};
export type StaffOperation = StaffPort[keyof StaffPort];

type DirectStaffOperation = Extract<
  StaffOperation,
  `${"administration" | "campaigns" | "automations" | "administrators"}.${string}`
>;

/** RPC names that are already served by the direct authenticated staff API. */
const staffOperationAliases = {
  "AdminAccess.createStandaloneAccessCode":
    "administration.createStandaloneAccessCode",
  "AdminAccess.grantAdministrator": "administrators.grantAdministrator",
  "AdminAccess.listAdministrators": "administrators.listAdministrators",
  "AdminAccess.revokeAdministrator": "administrators.revokeAdministrator",
  "AdminCampaigns.listDiscountGroups": "administration.listDiscountGroups",
  "AdminCustomers.getCustomer": "administration.getCustomer",
  "AdminCustomers.getCustomerReservationActivity":
    "administration.getCustomerReservationActivity",
  "AdminCustomers.listCustomerReservations":
    "administration.listCustomerReservations",
  "AdminCustomers.listCustomers": "administration.listCustomers",
  "AdminCustomers.searchCustomers": "administration.searchCustomers",
  "AdminDiscounts.dashboard": "administration.getDiscountDashboard",
  "AdminDiscounts.getCode": "administration.getDiscountCode",
  "AdminDiscounts.getVoucher": "administration.getVoucher",
  "AdminInvoices.archiveInvoice": "administration.archiveInvoice",
  "AdminInvoices.cancelInvoice": "administration.cancelInvoice",
  "AdminInvoices.createInvoice": "administration.createInvoice",
  "AdminInvoices.getInvoice": "administration.getInvoice",
  "AdminInvoices.getInvoiceCorrectiveDocumentPdf":
    "administration.getInvoiceCorrectiveDocumentPdf",
  "AdminInvoices.getInvoiceCreationDefaults":
    "administration.getInvoiceCreationDefaults",
  "AdminInvoices.getInvoicePdf": "administration.getInvoicePdf",
  "AdminInvoices.listInvoices": "administration.listInvoices",
  "AdminInvoices.previewInvoice": "administration.previewInvoice",
  "AdminInvoices.resendInvoice": "administration.resendInvoice",
  "AdminPasses.listHeldChanges": "administration.listHeldPassChanges",
  "AdminPasses.listHeldWithdrawals": "administration.listHeldPassWithdrawals",
  "AdminPasses.listUnreleased": "administration.listHeldPassChanges",
  "AdminPasses.retryWithdrawal": "administration.retryPassWithdrawal",
  "AdminPayments.listOperations": "administration.listOperations",
  "AdminPayments.loadOperation": "administration.getOperation",
  "AdminPayments.listOrders": "administration.listOrders",
  "AdminPayments.loadOrder": "administration.getOrder",
  "AdminReservations.cancelReservation": "administration.cancelReservation",
  "AdminReservations.findReservationId": "administration.findReservation",
  "AdminReservations.getReservation": "administration.getReservation",
  "AdminReservations.getReservationActivity":
    "administration.getReservationActivity",
  "AdminReservations.getBooking": "administration.getBooking",
  "AdminReservations.listBookings": "administration.listBookings",
  "AdminReservations.listReservations": "administration.listReservations",
  "AdminReservations.restoreReservation": "administration.restoreReservation",
  "AdminReservations.settleWithdrawal":
    "administration.retryReservationWithdrawal",
  "AdminCli.listSessions": "administration.listSessions",
  "AdminCli.renameSession": "administration.renameSession",
  "AdminCli.revokeSession": "administration.revokeSession",
} as const satisfies Partial<Record<StaffOperation, DirectStaffOperation>>;

const directReferences: ReadonlyMap<string, DirectStaffOperation> = new Map(
  Object.entries(staffOperationAliases)
);

export const staffApiReference = <Operation extends string>(
  operation: Operation
): Operation | DirectStaffOperation =>
  directReferences.get(operation) ?? operation;

export type StaffAdapter<Handler> = ActionBindings<
  typeof staffHandoffs,
  Handler
>;
