import { describe, expect, test } from "bun:test";
import { AdministrationCorrectiveDocumentId } from "@deskohub/workspace-admin-api/identifiers";
import {
  Cause,
  Effect,
  Exit,
  Option,
  Predicate,
  Redacted,
  Schema,
  SchemaAST,
} from "effect";
import { Headers } from "effect/http";
import { Rpc, RpcMessage, RpcSerialization } from "effect/rpc";
import { readAccountBaseline } from "./fixtures/account-baseline";
import accountRecorded from "./fixtures/account-baseline.json" with {
  type: "json",
};
import { readAccountDataExportBaseline } from "./fixtures/account-data-export-baseline";
import accountDataExportRecorded from "./fixtures/account-data-export-baseline.json" with {
  type: "json",
};
import { readAccountDeletionBaseline } from "./fixtures/account-deletion-baseline";
import accountDeletionRecorded from "./fixtures/account-deletion-baseline.json" with {
  type: "json",
};
import { readAdminAccessBaseline } from "./fixtures/admin-access-baseline";
import adminAccessRecorded from "./fixtures/admin-access-baseline.json" with {
  type: "json",
};
import { readAdminCampaignsBaseline } from "./fixtures/admin-campaigns-baseline";
import adminCampaignsRecorded from "./fixtures/admin-campaigns-baseline.json" with {
  type: "json",
};
import { readAdminCustomersBaseline } from "./fixtures/admin-customers-baseline";
import adminCustomersRecorded from "./fixtures/admin-customers-baseline.json" with {
  type: "json",
};
import { readAdminDiscountsBaseline } from "./fixtures/admin-discounts-baseline";
import adminDiscountsRecorded from "./fixtures/admin-discounts-baseline.json" with {
  type: "json",
};
import { readAdminEmailsBaseline } from "./fixtures/admin-emails-baseline";
import adminEmailsRecorded from "./fixtures/admin-emails-baseline.json" with {
  type: "json",
};
import { readAdminInvoicesBaseline } from "./fixtures/admin-invoices-baseline";
import adminInvoicesRecorded from "./fixtures/admin-invoices-baseline.json" with {
  type: "json",
};
import { readAdminPassesBaseline } from "./fixtures/admin-passes-baseline";
import adminPassesRecorded from "./fixtures/admin-passes-baseline.json" with {
  type: "json",
};
import { readAdminPaymentsBaseline } from "./fixtures/admin-payments-baseline";
import adminPaymentsRecorded from "./fixtures/admin-payments-baseline.json" with {
  type: "json",
};
import { readAdminReservationsBaseline } from "./fixtures/admin-reservations-baseline";
import adminReservationsRecorded from "./fixtures/admin-reservations-baseline.json" with {
  type: "json",
};
import { readAnalyticsWarehouseBaseline } from "./fixtures/analytics-warehouse-baseline";
import analyticsWarehouseRecorded from "./fixtures/analytics-warehouse-baseline.json" with {
  type: "json",
};
import { readAvatarBaseline } from "./fixtures/avatar-baseline";
import avatarRecorded from "./fixtures/avatar-baseline.json" with {
  type: "json",
};
import { readBaseline, readCacheBaseline } from "./fixtures/baseline-reader";
import { readCheckoutBaseline } from "./fixtures/checkout-baseline";
import checkoutRecorded from "./fixtures/checkout-baseline.json" with {
  type: "json",
};
import { readCheckoutDiscountBaseline } from "./fixtures/checkout-discount-baseline";
import checkoutDiscountRecorded from "./fixtures/checkout-discount-baseline.json" with {
  type: "json",
};
import { readCheckoutStatusBaseline } from "./fixtures/checkout-status-baseline";
import checkoutStatusRecorded from "./fixtures/checkout-status-baseline.json" with {
  type: "json",
};
import { readCheckoutWebhookBaseline } from "./fixtures/checkout-webhook-baseline";
import checkoutWebhookRecorded from "./fixtures/checkout-webhook-baseline.json" with {
  type: "json",
};
import { readContactBaseline } from "./fixtures/contact-baseline";
import contactRecorded from "./fixtures/contact-baseline.json" with {
  type: "json",
};
import { readCustomerInvoicesBaseline } from "./fixtures/customer-invoices-baseline";
import customerInvoicesRecorded from "./fixtures/customer-invoices-baseline.json" with {
  type: "json",
};
import {
  type EdgeGatewayStreamSampleKind,
  readEdgeGatewayStreamBaseline,
} from "./fixtures/edge-gateway-stream-baseline";
import edgeGatewayStreamRecorded from "./fixtures/edge-gateway-stream-baseline.json" with {
  type: "json",
};
import { readGalleryBaseline } from "./fixtures/gallery-baseline";
import galleryRecorded from "./fixtures/gallery-baseline.json" with {
  type: "json",
};
import { readLegalBaseline } from "./fixtures/legal-baseline";
import legalRecorded from "./fixtures/legal-baseline.json" with {
  type: "json",
};
import { readMobileBaseline } from "./fixtures/mobile-baseline";
import mobileRecorded from "./fixtures/mobile-baseline.json" with {
  type: "json",
};
import openPayStateSample from "./fixtures/open-pay-state-sample.json" with {
  type: "json",
};
import { readPassesCheckoutBaseline } from "./fixtures/passes-checkout-baseline";
import passesCheckoutRecorded from "./fixtures/passes-checkout-baseline.json" with {
  type: "json",
};
import { readPassesReadsBaseline } from "./fixtures/passes-reads-baseline";
import passesReadsRecorded from "./fixtures/passes-reads-baseline.json" with {
  type: "json",
};
import { readPaymentReturnBaseline } from "./fixtures/payment-return-baseline";
import paymentReturnRecorded from "./fixtures/payment-return-baseline.json" with {
  type: "json",
};
import { readPreparePayStateBaseline } from "./fixtures/prepare-pay-state-baseline";
import preparePayStateRecorded from "./fixtures/prepare-pay-state-baseline.json" with {
  type: "json",
};
import { readPreparePaymentRetryBaseline } from "./fixtures/prepare-payment-retry-baseline";
import preparePaymentRetryRecorded from "./fixtures/prepare-payment-retry-baseline.json" with {
  type: "json",
};
import { readProtectedReservationBaseline } from "./fixtures/protected-reservation-reads-baseline";
import protectedReservationReadsRecorded from "./fixtures/protected-reservation-reads-baseline.json" with {
  type: "json",
};
import { readReferralsBaseline } from "./fixtures/referrals-baseline";
import referralsRecorded from "./fixtures/referrals-baseline.json" with {
  type: "json",
};
import remainingWebhooksRecorded from "./fixtures/remaining-webhooks-baseline.json" with {
  type: "json",
};
import { readReopenPaymentPageBaseline } from "./fixtures/reopen-payment-page-baseline";
import reopenPaymentPageRecorded from "./fixtures/reopen-payment-page-baseline.json" with {
  type: "json",
};
import { readReservationInviteesBaseline } from "./fixtures/reservation-invitees-baseline";
import reservationInviteesRecorded from "./fixtures/reservation-invitees-baseline.json" with {
  type: "json",
};
import { readReservationInvoiceManageBaseline } from "./fixtures/reservation-invoice-manage-baseline";
import reservationInvoiceManageRecorded from "./fixtures/reservation-invoice-manage-baseline.json" with {
  type: "json",
};
import { readReservationPaymentBaseline } from "./fixtures/reservation-payment-baseline";
import reservationPaymentRecorded from "./fixtures/reservation-payment-baseline.json" with {
  type: "json",
};
import reservationReadsRecorded from "./fixtures/reservation-reads-baseline.json" with {
  type: "json",
};
import { readSavedCardsBaseline } from "./fixtures/saved-cards-baseline";
import savedCardsRecorded from "./fixtures/saved-cards-baseline.json" with {
  type: "json",
};
import { readWebMcpBaseline } from "./fixtures/web-mcp-baseline";
import webMcpRecorded from "./fixtures/web-mcp-baseline.json" with {
  type: "json",
};
import recorded from "./fixtures/wire-baseline.json" with { type: "json" };
import { readWithdrawalsBaseline } from "./fixtures/withdrawals-baseline";
import withdrawalsRecorded from "./fixtures/withdrawals-baseline.json" with {
  type: "json",
};
import {
  AdminCampaignsUnavailable,
  AdminCliUnavailable,
  AdminCustomerExportUnavailable,
  AdminCustomersUnavailable,
  AdminDiscountMutationRefused,
  AdminDiscountsUnavailable,
  AdminEmailImageUploadUnavailable,
  AdminEmailNotFound,
  AdminEmailsUnavailable,
  AdminInvoiceArchiveRejected,
  AdminInvoiceCancellationRejected,
  AdminInvoiceCustomerRejected,
  AdminInvoiceNotFound,
  AdminInvoicePaymentRejected,
  AdminInvoiceReservationCancellationRejected,
  AdminInvoicesUnavailable,
  AdministrationAccessUnavailable,
  AdministratorAccountNotFound,
  AdministratorRosterUnavailable,
  AdministratorSelfRevocation,
  AdminPassChangeRefused,
  AdminPassesUnavailable,
  AdminPassWithdrawalNotFound,
  AdminPaymentsUnavailable,
  AdminReservationAccessRefused,
  AdminReservationExportUnavailable,
  AdminReservationMutationRefused,
  AdminReservationsUnavailable,
  AdminReservationWithdrawalNotFound,
  CallerHeaders,
  CampaignUnsubscribeRejected,
  CapabilityExchangeRejected,
  CheckoutStatusUnavailable,
  CliApprovalUnavailable,
  EdgeGatewayRpcs,
  EmailWebhookRefused,
  FioRefundUnavailable,
  GatewaySurfaceRejected,
  HttpExchangeChunk,
  InvalidCallerHeaders,
  MockPaymentUnavailable,
  MockPaymentWebhookRefused,
  Mutation,
  NexiWebhookRefused,
  PayStateRejected,
  ReservationAccessUnavailable,
  ReservationAvailabilityUnavailable,
  ReservationInvitationUnavailable,
  ReservationPricingUnavailable,
  StandaloneAccessCodeUnavailable,
  WorkspaceCacheTag,
  WorkspaceRpcSerialization,
  WorkspaceRpcs,
  workspaceCacheTags,
} from "./src";
import { AccountAccessRefused } from "./src/account";
import { AccountDataExportUnavailable } from "./src/account-data-export";
import { DotyposCustomerExportBudgetSpent } from "./src/analytics-warehouse";
import { AvatarUnavailable } from "./src/avatar";
import { encodeCallerHeaders } from "./src/caller";
import { ContactSubmissionUnavailable } from "./src/contact";
import { CustomerInvoicesUnavailable } from "./src/customer-invoices";
import { GalleryUnavailable } from "./src/gallery";
import { LegalUnavailable } from "./src/legal";
import { MobileUnavailable, MobileUpdateRejected } from "./src/mobile";
import { PassesUnavailable } from "./src/passes";
import { PassCheckoutRefused } from "./src/passes-checkout";
import {
  ReferralNoticeAccessRefused,
  ReferralsUnavailable,
} from "./src/referrals";
import { ReservationInvoiceUnavailable } from "./src/reservation-invoice";
import { SavedCardRefused } from "./src/saved-cards";
import { WebMcpCustomerUnauthorized } from "./src/web-mcp";
import { WithdrawalUnavailable } from "./src/withdrawals";

const baseline: Readonly<Record<string, string>> = {
  ...recorded,
  ...remainingWebhooksRecorded,
  ...referralsRecorded,
  ...legalRecorded,
  ...accountRecorded,
  ...accountDeletionRecorded,
  ...avatarRecorded,
  ...savedCardsRecorded,
  ...galleryRecorded,
  ...webMcpRecorded,
  ...analyticsWarehouseRecorded,
  ...mobileRecorded,
  ...adminAccessRecorded,
  ...adminEmailsRecorded,
  ...adminCampaignsRecorded,
  ...adminPaymentsRecorded,
  ...adminCustomersRecorded,
  ...adminReservationsRecorded,
  ...adminPassesRecorded,
  ...adminDiscountsRecorded,
  ...adminInvoicesRecorded,
  ...checkoutRecorded,
  ...preparePayStateRecorded,
  ...reopenPaymentPageRecorded,
  ...checkoutWebhookRecorded,
  ...preparePaymentRetryRecorded,
  ...reservationPaymentRecorded,
  ...checkoutDiscountRecorded,
  ...reservationReadsRecorded,
  ...checkoutStatusRecorded,
  ...protectedReservationReadsRecorded,
  ...customerInvoicesRecorded,
  ...accountDataExportRecorded,
  ...passesReadsRecorded,
  ...passesCheckoutRecorded,
  ...withdrawalsRecorded,
  ...reservationInviteesRecorded,
  ...paymentReturnRecorded,
  ...reservationInvoiceManageRecorded,
  ...contactRecorded,
};

const requestId = "17";
const streamTag = "EdgeGateway.forwardStream";
const agentSessionTag = "Account.agentSession";
const agentConsentTag = "Account.agentConsent";
const webhookAttempt = {
  id: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
  workspaceReservationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  provider: "nexi",
  amount: { value: 35_000, exponent: 2, currency: "CZK" },
} as const;
const webhookAt = "2099-07-01T09:30:00Z";

/** The fields a typed error carries across the wire. */
const errorFields = (error: { readonly _tag: string }) => {
  if (
    error instanceof ReferralNoticeAccessRefused ||
    error instanceof AccountAccessRefused ||
    error instanceof AvatarUnavailable
  )
    return { _tag: error._tag, reason: error.reason };
  if (error instanceof SavedCardRefused)
    return { _tag: error._tag, code: error.code };
  if (error instanceof CustomerInvoicesUnavailable) {
    const { _tag, reason, linkReason } = error;
    return { _tag, reason, ...(linkReason && { linkReason }) };
  }
  if (error instanceof DotyposCustomerExportBudgetSpent)
    return { _tag: error._tag, retryAfterSeconds: error.retryAfterSeconds };
  if (error instanceof EmailWebhookRefused) {
    const { _tag, status, code, logsOnly } = error;
    return logsOnly === undefined
      ? { _tag, status, code }
      : { _tag, status, code, logsOnly };
  }
  if (
    error instanceof NexiWebhookRefused ||
    error instanceof MockPaymentWebhookRefused
  ) {
    const { _tag, failure, eventId, orderId, analytics } = error;
    return { _tag, failure, eventId, orderId, analytics };
  }
  return { _tag: error._tag };
};
const baselineHeaders = {
  "x-deskohub-correlation-id": "72823c14-d2de-4a19-94ec-8b70ad590242",
  "x-deskohub-locale": "cs-CZ",
  "x-deskohub-client-address": "192.0.2.20",
  "x-deskohub-user-agent": "RGVza29odWIgV2lyZSBGaXh0dXJlLzEuMA",
} as const;
const caller = {
  correlationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  locale: "cs-CZ",
  clientAddress: Option.some("192.0.2.20"),
  userAgent: Option.some("Deskohub Wire Fixture/1.0"),
} as const;
const protectedCookie = [
  "better-auth.session_token=synthetic-session",
  `__Host-deskohub-reservation-access-${"a".repeat(43)}=synthetic-access`,
  `__Host-deskohub-reservation-invitation-${"b".repeat(43)}=synthetic-invitation`,
  `__Host-deskohub-unlimited-access-${"c".repeat(43)}=synthetic-pass`,
].join("; ");
const isProtectedRead = (tag: string) =>
  tag.startsWith("ReservationAccess.") || tag === "ReservationInvoice.state";
const campaignRequest = { token: "synthetic-campaign-token" };
const capabilityRequest = {
  kind: "reservation-access",
  token: "c3ludGhldGlj.Zml4dHVyZQ",
  locale: "cs-CZ",
  orderId: "synthetic-reservation",
};
const capabilityCookie = {
  name: `__Host-deskohub-reservation-access-${"a".repeat(43)}`,
  value: "Y29va2ll.Zml4dHVyZQ",
  httpOnly: true,
  maxAge: 86400,
  path: "/",
  sameSite: "lax",
  secure: true,
  expiresAt: 1800000000000,
};

const gatewayRequest = {
  surface: "better-auth",
  method: "POST",
  pathAndQuery: "/api/auth/example?token=synthetic",
  headers: [["content-type", "application/json"]],
  body: new TextEncoder().encode("{}"),
};

const limitationsRequest = { from: "2026-06-10", to: "2026-06-11" };
const activeReservationsRequest = {
  startsAt: "2026-06-10T00:00:00.000Z",
  endsAt: "2026-06-12T00:00:00.000Z",
};
const calendarSale = {
  calendarId: "sales-calendar",
  eventReference: "calendar-event",
  occurrenceReference: "calendar-occurrence",
  occurrenceDate: "2026-06-10",
  discountId: "summer",
  startsAt: "2026-06-09T22:00:00Z",
  expiresAt: "2026-06-11T22:00:00Z",
  countdownStartsAt: "2026-06-09T22:00:00Z",
  lastDay: "2026-06-11",
} as const;
const calendarDefinition = {
  id: "summer",
  labels: { "cs-CZ": "Léto", "en-US": "Summer" },
  adjustment: { kind: "percentage", basisPoints: 2000 },
  products: [{ kind: "cowork", tier: "open-space" }],
} as const;
const calendarDiscountRequest = { bookingDate: "2026-06-10" };

const dynamicDate = "2026-06-10";
const dynamicGates = { coworkPasses: true, teamTable: true };
const dynamicRange = { from: dynamicDate, to: "2026-06-11" };
const dynamicRequests = {
  "ReservationAvailability.query": {
    ...dynamicGates,
    query: {
      kind: "cowork",
      ...dynamicRange,
      date: dynamicDate,
      entryTier: "open-space",
    },
    replacementToken: "synthetic.header.ciphertext.tag",
    requireReplacementLookup: true,
  },
  "ReservationAvailability.meetingStartTimes": {
    ...dynamicGates,
    query: {
      kind: "meeting-room",
      mode: "start-times",
      date: dynamicDate,
      duration: "hour:1",
    },
  },
  "ReservationAvailability.tableSlots": {
    ...dynamicGates,
    query: { kind: "table", mode: "table-slots", date: dynamicDate, seats: 4 },
  },
  "ReservationAvailability.meetingDates": {
    ...dynamicGates,
    query: dynamicRange,
  },
};

const listedSubtotal = { value: 35000, exponent: 2, currency: "CZK" };
const listedProduct = {
  kind: "meeting-room",
  duration: { unit: "hour", amount: 1 },
};
const clearPriceQuote = {
  product: listedProduct,
  discountableSubtotal: listedSubtotal,
  discountedSubtotal: listedSubtotal,
  totalDiscount: { ...listedSubtotal, value: 0 },
  discounts: [],
};
const previewApplication = {
  discount: {
    id: "synthetic-code-discount",
    label: "Code discount",
    adjustment: { kind: "percentage", basisPoints: 2000 },
  },
  subtotalBefore: listedSubtotal,
  subtotalAfter: { ...listedSubtotal, value: 28000 },
  amount: { ...listedSubtotal, value: 7000 },
};
const advertisementRequest = {
  product: listedProduct,
  discountableSubtotal: listedSubtotal,
  lastServiceDate: dynamicDate,
  bookedAt: "2026-06-10T06:00:00Z",
  calendarSource: { sales: [], complete: true },
};
const promotionPreviewRequest = {
  baseQuote: clearPriceQuote,
  firstServiceDate: dynamicDate,
  submittedCode: "SYNTHETIC",
};

const checkoutDiscountRequest = {
  payStateToken: "synthetic.iv.ciphertext.tag",
};
const freshDiscountPayState = {
  freshPayUrl: "/cs-CZ/checkout/pay?payState=fresh.iv.ciphertext.tag",
  freshPayStateToken: "fresh.iv.ciphertext.tag",
  expiresAt: "2099-01-01T00:00:00Z",
};

const preparePayStateRequest = {
  submission: {
    locale: "cs-CZ",
    checkoutSessionId: "prepare-session",
    checkoutAttemptId: "prepare-attempt",
    advertisedPriceToken: "synthetic.iv.ciphertext.tag",
    reservation: {
      kind: "cowork",
      entryTier: "open-space",
      name: "Fixture Visitor",
      email: ["visitor", "example.test"].join(String.fromCharCode(64)),
      phone: "+420777555222",
      date: "2026-06-10",
      coffee: false,
      billing: { purpose: "personal", invoice: "none" },
    },
  },
  analyticsConsent: {
    decision: "withdraw",
    locale: "cs-CZ",
    decidedAt: "2026-06-09T12:00:00Z",
    documentHash: "a".repeat(64),
  },
};

const preparedPayState = {
  orderId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  redirectUrl: "/cs-CZ/checkout/pay?payState=fresh.iv.ciphertext.tag",
  payStateToken: "fresh.iv.ciphertext.tag",
  expiresAt: "2026-06-10T09:30:00Z",
};

const passOrderId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const passStartDates = ["2026-06-10", "2026-06-11"];
const passMoney = (value: number) =>
  ({ value, exponent: 2, currency: "CZK" }) as const;
const passPrice = {
  fingerprint: "a".repeat(64),
  subtotal: passMoney(450_000),
  total: passMoney(405_000),
  appliedDiscountCode: "SYNTHETIC",
  discounts: [
    { id: "synthetic-discount", label: "Synthetic", amount: passMoney(45_000) },
  ],
} as const;
const passDisclosure = {
  locale: "cs-CZ",
  earlyStartRequired: true,
  renewal: {
    amount: passMoney(450_000),
    nextRenewalOn: "2026-07-10",
    termsHash: "b".repeat(64),
    termsPath: "/cs-CZ/legal/terms-and-conditions#section-16",
  },
} as const;
const passDocument = (path: string) => ({ path, hash: "c".repeat(64) });
const passCheckoutContext = {
  terms: [
    {
      locale: "cs-CZ",
      termsAndConditions: passDocument("/cs-CZ/legal/terms-and-conditions"),
      operatingRules: passDocument("/cs-CZ/legal/operating-rules"),
    },
  ],
} as const;
const passPaymentEffects = {
  analytics: [
    {
      kind: "started",
      attempt: { ...webhookAttempt, workspaceReservationId: null },
      timestamp: "2026-06-10T08:00:00Z",
    },
  ],
  fulfillments: [passOrderId],
} as const;

const marketingManagement = {
  pending: "synthetic-pending-credential",
  session: "synthetic-session-credential",
};
const analyticsGrantedAt = "2026-06-10T09:30:00.123Z";

const syntheticProfile = {
  firstName: "Fixture",
  lastName: "Visitor",
  phone: "+420777555222",
  billing: {
    kind: "business",
    companyName: "Fixture s.r.o.",
    companyId: "27074358",
    vatId: "CZ27074358",
    city: "Praha",
  },
};

const paymentDocuments = {
  termsAndConditions: {
    path: "/cs-CZ/terms-and-conditions",
    hash: "a".repeat(64),
  },
  operatingRules: { path: "/cs-CZ/operating-rules", hash: "b".repeat(64) },
};

const paymentContext = {
  provider: "nexi",
  documents: paymentDocuments,
};

const withdrawalQuote = {
  contractId: passOrderId,
  contractLabel: "Fixture pass",
  customerName: null,
  receiptEmail: "fixture-recipient",
  paidAmount: { value: 120_000, exponent: 2, currency: "CZK" },
  refundAmount: { value: 80_000, exponent: 2, currency: "CZK" },
  refundBasis: { kind: "partial", unit: "day", unstarted: 20, total: 30 },
  refundTermsKey: "fixture-terms",
  periodEndsAt: "2026-06-15T08:00:00Z",
} as const;

const adminEmail = ["operator", "example.test"].join(String.fromCharCode(64));
const adminAccountId = "synthetic-administrator";
const cliCode = "A".repeat(43);
const cliSessionId = "0190a3c4-1111-7aaa-8bbb-0123456789ab";
const accessAttemptId = "0190a3c4-2222-7aaa-8bbb-0123456789ab";
const cliApproval = {
  id: "0190a3c4-3333-7aaa-8bbb-0123456789ab",
  clientName: "Synthetic laptop",
  cliVersion: "1.2.3",
  buildTarget: "linux-x64-baseline",
  createdAt: "2026-09-10T09:00:00.000Z",
  expiresAt: "2026-09-10T09:05:00.000Z",
  state: "pending",
} as const;
const accessCodeResult = {
  attemptId: accessAttemptId,
  providerCredentialId: "synthetic-credential",
  name: "Synthetic guest",
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
  issuedAt: "2026-09-10T09:00:00.000Z",
} as const;
const avatarToken = "0b6c3f7e-2a59-4c1e-9d6b-1f0a4e3c2b10";
const reusableEmailId = "019a7c1e-5b2d-7f3a-9c4e-2d8b6a1f0e37";
const reusableEmailDraft = {
  purpose: "marketing",
  templateKey: "workspace",
} as const;

const statusTimes = {
  reservedFrom: "2026-06-10T08:00:00Z",
  reservedUntil: "2026-06-10T16:00:00Z",
};
const statusPrice = { value: 45000, exponent: 2, currency: "CZK" };
const statusPeople = {
  contactAttends: true,
  resendable: true,
  invitees: [
    {
      id: "synthetic-invitee",
      email: "invitee-placeholder",
      invitationSentAt: "2026-06-09T10:00:00Z",
      resendAvailableAt: "2026-06-09T10:01:00Z",
    },
  ],
};

const fioSettlementId = "0199a6f0-0000-7000-8000-000000000001";
const fioSettlement = {
  id: fioSettlementId,
  orderId: "synthetic-reservation",
  paymentAttemptId: "synthetic-payment-attempt",
  accountKey: "synthetic-account",
  movementId: "synthetic-movement",
  variableSymbol: "1234567890",
  amountValue: 125_000,
  currency: "CZK",
  decimalAmount: null,
  bookingDate: "2026-09-10",
  observedAt: "2026-09-10T08:00:00.000Z",
  disposition: "refund_required",
  discrepancyReason: null,
  refundedAt: null,
  refundTargetValue: 125_000,
} as const;
const staffOperation = {
  orderId: "synthetic-order",
  operationId: "synthetic-operation",
  channel: "synthetic-channel",
  operationType: "AUTHORIZATION",
  operationResult: "EXECUTED",
  operationTime: "2026-09-10 08:00:00.0",
  amount: "125000",
  currency: "CZK",
} as const;
const syntheticMoney = { value: 125_000, exponent: 2, currency: "CZK" };
const staffOrder = {
  orderId: "synthetic-order",
  provider: {
    orderId: "synthetic-order",
    amount: "125000",
    currency: "CZK",
    authorizedAmount: "125000",
    capturedAmount: "125000",
    lastOperationTime: "2026-09-10 08:00:00.0",
    lastOperationType: "AUTHORIZATION",
    operations: [staffOperation],
  },
  providerAvailable: true,
  providerStatus: "available",
  link: {
    paymentAttemptId: "synthetic-payment-attempt",
    reservationId: "synthetic-reservation",
    state: "paid",
    refundState: "refunded",
    stateLabel: "Paid",
    failureCode: null,
    amount: syntheticMoney,
    refundTarget: syntheticMoney,
    refundedAmount: syntheticMoney,
    refundedAt: "2026-09-11T08:00:00.000Z",
    attemptCreatedAt: "2026-09-10T07:55:00.000Z",
    providerOrderCreatedAt: null,
    providerOrderCreatedAtEstimated: true,
    updatedAt: "2026-09-11T08:00:00.000Z",
  },
} as const;
const adminCustomer = {
  id: "customer-synthetic",
  displayName: "Synthetic Customer",
  hasName: true,
  lifecycle: "active",
  email: null,
  phone: "+420000000000",
} as const;
const adminCustomerSummary = {
  customer: adminCustomer,
  customerId: "customer-synthetic",
  marketingConsent: "active",
  reservationCount: 3,
  lastActivityAt: "2026-09-10T09:00:00.000Z",
} as const;
const adminMoney = { value: 125_000, exponent: 2, currency: "CZK" };
const adminPaymentAttempt = {
  id: "synthetic-payment-attempt",
  state: "paid",
  refundState: "required",
  providerOrderId: "synthetic-order",
  provider: "nexi",
  providerLabel: "Nexi",
  stateLabel: "Paid",
  failureCode: null,
  amount: adminMoney,
  refundTarget: adminMoney,
  refundedAmount: null,
  refundedAt: null,
  createdAt: "2026-09-01T09:00:00.000Z",
  providerOrderCreatedAt: null,
  updatedAt: "2026-09-01T09:05:00.000Z",
} as const;
const adminReservation = {
  id: "synthetic-reservation",
  withdrawal: {
    refundAmount: adminMoney,
    refundAmountDue: adminMoney,
    settlement: "in_progress",
  },
  dotyposReservationId: "dotypos-synthetic",
  customerId: "customer-synthetic",
  customer: adminCustomer,
  liveDetailsAvailable: true,
  startsAt: "2026-09-10T08:00:00.000Z",
  endsAt: "2026-09-10T16:00:00.000Z",
  setupStartsAt: null,
  date: "2026-09-10",
  type: "cowork",
  product: { kind: "cowork", tier: "open-space" },
  typeLabel: "Cowork Open-space",
  purpose: "business",
  status: {
    group: "attention",
    code: "refund_required",
    label: "Refund required",
  },
  statusNote: "Needs refund",
  statusNoteCode: "needs_refund",
  createdAt: "2026-09-01T09:00:00.000Z",
  latestPayment: adminPaymentAttempt,
  updatedAt: "2026-09-01T09:05:00.000Z",
} as const;

const adminReservationMetric = {
  completed: 2,
  unavailable: false,
  value: 5,
} as const;
const adminReservationOverview = {
  ranges: {
    today: { from: "2026-09-10", to: "2026-09-10" },
    upcoming: { from: "2026-09-11", to: "2026-10-10" },
    lastSevenDays: { from: "2026-09-04", to: "2026-09-10" },
  },
  today: adminReservationMetric,
  upcoming: { completed: 0, unavailable: true, value: 0 },
  lastSevenDays: adminReservationMetric,
} as const;
const adminOverviewCustomerMetric = {
  customers: [
    { customer: adminCustomer, customerId: "customer-synthetic" },
    { customer: null, customerId: "customer-other-synthetic" },
  ],
  unavailable: false,
  value: 2,
} as const;
const adminBookingSummary = {
  id: "booking-synthetic",
  customerId: "customer-synthetic",
  customer: adminCustomer,
  startsAt: "2026-09-10T08:00:00.000Z",
  endsAt: "2026-09-10T16:00:00.000Z",
  seats: "4",
  status: "CONFIRMED",
  statusLabel: "Confirmed",
  tableId: "table-synthetic",
  tableName: "Desk 4",
  tableLocation: "Main hall",
  linkedReservation: {
    id: "synthetic-reservation",
    label: "Cowork Open-space",
    product: { kind: "cowork", tier: "open-space" },
  },
  createdAt: "2026-09-01T09:00:00.000Z",
  updatedAt: null,
} as const;
const adminBookingDetail = {
  booking: adminBookingSummary,
  references: {
    bookingId: "booking-synthetic",
    customerId: "customer-synthetic",
    workspaceReservationId: "synthetic-reservation",
  },
} as const;
const adminReservationDetail = {
  author: {
    kind: "account",
    customerId: "customer-synthetic",
    email: adminEmail,
    displayName: "Synthetic Customer",
    hasName: true,
    lifecycle: "active",
  },
  canCancel: false,
  withdrawal: {
    refundAmount: adminMoney,
    settlement: "in_progress",
    submittedAt: "2026-09-02T09:00:00.000Z",
    paidAmount: adminMoney,
    refundBasis: { kind: "partial", unit: "day", unstarted: 2, total: 3 },
    steps: [
      {
        step: "receipt",
        status: "done",
        doneAt: "2026-09-02T09:01:00.000Z",
        attempts: 1,
        failureCode: null,
        retryAt: null,
      },
      {
        step: "contract_cancellation",
        status: "failed",
        doneAt: null,
        attempts: 3,
        failureCode: "synthetic-failure",
        retryAt: "2026-09-02T10:00:00.000Z",
      },
    ],
  },
  canRestore: true,
  restoration: {
    cancellationEmailRecorded: true,
    issuesNewAccess: true,
    issuesNewInvoice: true,
    clearsRefundRequirement: false,
    refundedPayment: { amount: adminMoney, coverage: "partial" },
  },
  invoice: {
    id: "00000000-0000-4000-8000-000000000005",
    invoiceNumber: "2026/0001",
    state: "cancelled",
    cancellationCause: "reservation_cancellation",
    archived: false,
    customerNotice: "owed",
  },
  reservation: adminReservation,
  booking: adminBookingSummary,
  lifecycle: {
    currentStage: "paid",
    condition: "payment_received",
    label: "Payment received",
    reachedStages: ["started", "held", "paid"],
    tone: "positive",
  },
  operatorNotice: { kind: "payment_review", status: "warning" },
  timeline: [
    {
      id: "timeline-reservation",
      event: { source: "reservation", kind: "reservation_held" },
      title: "Held",
      description: "The reservation was held.",
      occurredAt: "2026-09-01T09:00:00.000Z",
      tone: "neutral",
    },
    {
      id: "timeline-payment",
      event: {
        source: "payment",
        kind: "operationReported",
        outcome: "authorized",
        operationType: "AUTHORIZATION",
        operationResult: "EXECUTED",
        channel: "synthetic-channel",
      },
      title: "Authorized",
      description: "Nexi authorized the payment.",
      occurredAt: "2026-09-01T09:03:00.000Z",
      tone: "positive",
      href: "#payment-synthetic",
    },
    {
      id: "timeline-attempt",
      event: {
        source: "payment",
        kind: "attemptStarted",
        attemptId: "synthetic-payment-attempt",
        provider: "nexi",
      },
      title: "Payment started",
      description: "A payment attempt started.",
      occurredAt: "2026-09-01T09:02:00.000Z",
      tone: "neutral",
    },
    {
      id: "timeline-ended",
      event: {
        source: "payment",
        kind: "attemptEnded",
        outcome: "unsuccessful",
      },
      title: "Payment ended",
      description: "The attempt ended.",
      occurredAt: "2026-09-01T09:04:00.000Z",
      tone: "warning",
    },
    {
      id: "timeline-order",
      event: { source: "payment", kind: "orderCreated", estimated: true },
      title: "Order created",
      description: "Nexi created the order.",
      occurredAt: "2026-09-01T09:02:30.000Z",
      tone: "neutral",
    },
    {
      id: "timeline-refund",
      event: { source: "payment", kind: "refundRecorded" },
      title: "Refunded",
      description: "A refund was recorded.",
      occurredAt: "2026-09-11T08:00:00.000Z",
      tone: "positive",
    },
  ],
  paymentAttempts: [adminPaymentAttempt],
  orders: [staffOrder],
  discounts: [
    {
      id: "discount-application-synthetic",
      label: "Synthetic discount",
      amount: adminMoney,
    },
  ],
  accessGrant: {
    id: "access-grant-synthetic",
    state: "issued",
    provider: "igloohome",
    credentialType: "pin",
    deviceId: "device-synthetic",
    providerCredentialId: null,
    accessName: "Synthetic access",
    scheduledStartsAt: "2026-09-10T07:55:00.000Z",
    startsAt: "2026-09-10T08:00:00.000Z",
    endsAt: "2026-09-10T16:00:00.000Z",
    provisioningStartedAt: "2026-09-10T07:50:00.000Z",
    issuedAt: "2026-09-10T07:51:00.000Z",
    failedAt: null,
    failureCode: null,
    createdAt: "2026-09-01T09:05:00.000Z",
    updatedAt: "2026-09-10T07:51:00.000Z",
  },
  otherCustomerReservations: [adminReservation],
  sameDateReservations: [],
  references: {
    workspaceReservationId: "synthetic-reservation",
    dotyposReservationId: "dotypos-synthetic",
    customerId: "customer-synthetic",
  },
} as const;
const adminReservationPage = {
  items: [adminReservation],
  page: 2,
  pageCount: 3,
  total: 25,
  dateFilterUnavailable: false,
  dateSortUnavailable: true,
} as const;

const adminPassId = "00000000-0000-4000-8000-000000000003";
const adminPassSummary = {
  id: adminPassId,
  product: "entry-pack",
  tier: "open-space",
  entryCount: 10,
  entriesLeft: 7,
  status: "active",
  validFrom: "2026-09-01",
  validUntil: "2027-09-01",
  accessEndsOn: null,
  day: null,
  complimentary: false,
  claimed: true,
  holder: {
    customerId: "customer-synthetic",
    name: {
      displayName: "Synthetic Customer",
      hasName: true,
      lifecycle: "active",
    },
    email: null,
    deleted: false,
  },
  buyer: null,
  paid: adminMoney,
} as const;
const adminPassWithdrawal = {
  passId: adminPassId,
  product: "unlimited",
  submittedAt: "2026-09-10T08:00:00Z",
  refundAmount: adminMoney,
  settlement: "needs_attention",
  steps: [
    {
      step: "receipt",
      status: "done",
      doneAt: "2026-09-10T08:01:00Z",
      attempts: 1,
      failureCode: null,
      retryAt: null,
    },
    {
      step: "contract_cancellation",
      status: "failed",
      doneAt: null,
      attempts: 3,
      failureCode: "unlimited_pass_release_pending",
      retryAt: "2026-09-10T10:00:00Z",
    },
  ],
  isHeldUp: true,
  blocker: null,
  days: [
    {
      date: "2026-09-11",
      reason: "moved-to-kept-day",
      bookedOn: ["2026-09-09"],
    },
    {
      date: "2026-09-12",
      reason: "two-bookings",
      bookedOn: ["2026-09-12", "2026-09-20"],
    },
  ],
  givenAwayDays: [{ date: "2026-09-13", bookedOn: [] }],
} as const;
const adminPassDetail = {
  pass: {
    ...adminPassSummary,
    product: "unlimited",
    entryCount: null,
    entriesLeft: null,
    day: 3,
  },
  storedStatus: "active",
  today: "2026-09-12",
  accessEndsOn: null,
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  activePaymentAttemptId: "synthetic-payment-attempt",
  createdAt: "2026-09-09T08:00:00Z",
  paidAt: "2026-09-09T08:02:00.5Z",
  coffee: true,
  monitor: "2x27-qhd",
  attempts: [
    {
      id: "synthetic-payment-attempt",
      state: "paid",
      provider: "nexi",
      providerOrderId: "synthetic-order",
      refundState: "not_required",
      refundTargetValue: null,
      refundedAmountValue: null,
      refundedAt: null,
      value: 125_000,
      exponent: 2,
      currency: "CZK",
      createdAt: "2026-09-09T08:01:00Z",
    },
  ],
  consent: [
    {
      id: "synthetic-evidence",
      documentKey: "terms",
      documentPath: "/terms",
      accepted: true,
      acceptedAt: "2026-09-09T08:00:30Z",
      acknowledgements: { unlimitedPassEarlyStartRequested: true },
    },
  ],
  withdrawal: {
    submittedAt: "2026-09-10T08:00:00Z",
    cancelledAt: null,
    value: 0,
    currency: "CZK",
    exponent: 2,
  },
  claims: [
    {
      date: "2026-09-10",
      reservationId: "reservation-synthetic",
      status: "consumed",
    },
  ],
  days: [
    {
      id: "reservation-synthetic",
      date: "2026-09-10",
      tableId: "table-synthetic",
      accessIssued: true,
      status: "confirmed",
    },
  ],
  moves: [
    {
      id: "synthetic-move",
      date: "2026-09-10",
      sourceTableId: "table-synthetic",
      targetTableId: "table-synthetic-2",
      requestedAt: "2026-09-10T07:00:00Z",
      attachedAt: "2026-09-10T07:00:05Z",
      ambiguousAt: null,
      settledAt: null,
    },
  ],
  deskLabels: [{ tableId: "table-synthetic", label: "Desk 1" }],
} as const;

const adminDiscountId = "00000000-0000-4000-8000-000000000004";
const adminDiscountLabels = {
  "en-US": "Synthetic sale",
  "cs-CZ": "Synteticka sleva",
};
const adminDiscount = {
  id: adminDiscountId,
  labels: adminDiscountLabels,
  adjustment: { kind: "percentage", basisPoints: 1500 },
  products: [
    { kind: "cowork", tier: "open-space" },
    { kind: "entry-pack", tier: "reserved-desk", size: 10 },
    { kind: "unlimited" },
  ],
  codeCount: 1,
  createdAt: "2026-09-01T08:00:00Z",
  updatedAt: "2026-09-02T08:00:00.5Z",
} as const;
const adminDiscountCode = {
  id: "code-synthetic",
  discountId: adminDiscountId,
  code: "SYNTHETIC15",
  enabled: true,
  validFrom: "2026-09-01T00:00:00Z",
  validUntil: null,
  maxUses: 10,
  maxUsesPerCustomer: null,
  audienceSize: 1,
  audienceCustomerIds: ["customer-synthetic"],
  reservedUses: 1,
  redeemedUses: 2,
  releasedUses: 0,
  remainingUses: 7,
  createdAt: "2026-09-01T08:00:00Z",
  updatedAt: "2026-09-01T08:00:00Z",
  serviceDateFrom: "2026-09-10",
  serviceDateUntil: "2026-09-20",
} as const;
const adminVoucher = {
  id: "voucher-synthetic",
  issuedCredit: adminMoney,
  remainingCredit: { ...adminMoney, value: 25_000 },
  code: "CREDIT-SYNTHETIC",
  enabled: true,
  validFrom: null,
  validUntil: "2027-09-01T00:00:00Z",
  audienceSize: 0,
  audienceCustomerIds: [],
  reservedUses: 0,
  redeemedUses: 1,
  releasedUses: 1,
  createdAt: "2026-09-01T08:00:00Z",
  updatedAt: "2026-09-03T08:00:00Z",
} as const;
const adminDiscountClaim = {
  dotyposCustomerId: "customer-synthetic",
  state: "released",
  paymentAttemptId: "synthetic-payment-attempt",
  workspaceReservationId: null,
  appliedAmount: adminMoney,
  reservationExpiresAt: "2026-09-10T08:15:00Z",
  reservedAt: "2026-09-10T08:00:00Z",
  redeemedAt: null,
  releasedAt: "2026-09-10T08:16:00Z",
  releaseReason: "expired",
} as const;
const adminDiscountCustomer = {
  ...adminCustomer,
  discountGroupId: "discount-group-synthetic",
} as const;
const adminCalendarSales = {
  events: [
    {
      eventReference: "event-synthetic",
      title: "Synthetic sale",
      description: `discount:${adminDiscountId}`,
      start: "2026-09-10",
      end: "2026-09-11",
      status: "confirmed",
      eventUrl: "https://calendar.invalid/event-synthetic",
      association: {
        kind: "associated",
        discountId: adminDiscountId,
        discountLabel: "Synthetic sale",
      },
    },
    {
      title: "Untagged sale",
      description: "",
      start: "2026-09-12",
      end: "2026-09-13",
      status: "tentative",
      eventUrl: "https://calendar.invalid/event-untagged",
      association: { kind: "missing-description" },
    },
  ],
  unavailable: false,
  calendarUrl: "https://calendar.invalid",
  from: "2026-09-01",
  to: "2026-10-01",
} as const;
const emptyCalendarSales = {
  events: [],
  unavailable: true,
  calendarUrl: "https://calendar.invalid",
  from: "2026-09-01",
  to: "2026-10-01",
} as const;

const adminInvoiceId = "4f0c6a52-9d2e-4b7a-8c1e-2a3b4c5d6e7f";
const adminInvoiceReplacementId = "5a1d7b63-0e3f-4c8b-9d2f-3b4c5d6e7f80";
const adminInvoiceNotices = {
  customer: "accepted",
  internal: "not_owed",
  needsAttention: false,
} as const;
const adminInvoiceCancellation = {
  cancelledAt: "2026-09-12T09:00:00.000Z",
  cause: "invoice_cancellation",
  source: "admin-ui",
  actor: adminEmail,
  correctiveDocumentNumber: "WS-2099-900001",
  correctiveDocumentIssuedAt: "2026-09-12T09:00:00.000Z",
  correctiveDocumentPdfUrl:
    "/admin/invoices/00000000-0000-4000-8000-000000000001/corrective-document",
  notices: adminInvoiceNotices,
} as const;
const adminInvoiceListItem = {
  id: adminInvoiceId,
  invoiceNumber: "WS-2099-000001",
  issuedAt: "2026-09-10T09:00:00.000Z",
  customerId: "customer-synthetic",
  customerName: "Synthetic Customer",
  reservationId: "synthetic-reservation",
  total: "1250.00",
  currency: "CZK",
  paymentStatus: "paid",
  source: "admin-ui",
  actor: adminEmail,
  delivery: { customer: "accepted", internal: "processing" },
  needsAttention: false,
  cancellation: null,
  archivedAt: null,
  replacesInvoiceId: null,
  replacedByInvoiceId: adminInvoiceReplacementId,
} as const;
const adminInvoiceAddress = {
  line1: "Synthetic Street 1",
  city: "Praha",
  postalCode: "11000",
  country: "CZ",
} as const;
const adminInvoiceCustomerDetails = {
  kind: "person",
  email: adminEmail,
  address: adminInvoiceAddress,
  firstName: "Synthetic",
  lastName: "Customer",
} as const;
const adminInvoiceCreateInput = {
  invoiceId: adminInvoiceId,
  customer: {
    kind: "existing",
    customerId: "customer-synthetic",
    details: adminInvoiceCustomerDetails,
  },
  locale: "cs-CZ",
  serviceDate: "2026-09-10",
  payment: { status: "due", date: "2026-09-24" },
  currency: "CZK",
  variableSymbol: "2099000001",
  lines: [{ description: "Synthetic service", price: "1250.00" }],
} as const;
const adminInvoicePdf = {
  fileName: "WS-2099-000001.pdf",
  bytes: new TextEncoder().encode("%PDF-1.7 synthetic"),
} as const;
const adminInvoiceDetail = {
  ...adminInvoiceListItem,
  cancellationPlan: {
    customerNotice: "owed",
    reservation: "cancels_reservation",
  },
  locale: "cs-CZ",
  serviceDate: "2026-09-10",
  dueDate: "2026-09-24",
  paidOn: "2026-09-11",
  variableSymbol: "2099000001",
  lines: [{ description: "Synthetic service", price: "1250.00" }],
  buyer: {
    kind: "person",
    legalName: "Synthetic Customer",
    address: adminInvoiceAddress,
  },
  pdfUrl: "/admin/invoices/00000000-0000-4000-8000-000000000001/pdf",
} as const;

const successValues = {
  "AdminDiscounts.dashboard": [
    { discounts: [], codes: [], vouchers: [], calendar: emptyCalendarSales },
    {
      discounts: [adminDiscount],
      codes: [adminDiscountCode],
      vouchers: [adminVoucher],
      calendar: adminCalendarSales,
    },
  ],
  "AdminDiscounts.codesPage": [
    { codes: [], discounts: [] },
    { codes: [adminDiscountCode], discounts: [adminDiscount] },
  ],
  "AdminDiscounts.salesPage": [
    { calendar: emptyCalendarSales, discounts: [] },
    { calendar: adminCalendarSales, discounts: [adminDiscount] },
  ],
  "AdminDiscounts.vouchersPage": [
    { vouchers: [] },
    { vouchers: [adminVoucher] },
  ],
  "AdminDiscounts.getCode": [
    { kind: "absent" },
    {
      kind: "found",
      record: {
        code: adminDiscountCode,
        discountLabel: "Synthetic sale",
        discountLabels: adminDiscountLabels,
        customers: [
          { customerId: "customer-synthetic", customer: adminDiscountCustomer },
          { customerId: "customer-gone", customer: null },
        ],
        claims: [
          {
            id: "code-claim-synthetic",
            codeId: "code-synthetic",
            ...adminDiscountClaim,
          },
        ],
      },
    },
  ],
  "AdminDiscounts.getVoucher": [
    { kind: "absent" },
    {
      kind: "found",
      record: {
        voucher: adminVoucher,
        customers: [],
        claims: [
          {
            id: "voucher-claim-synthetic",
            voucherId: "voucher-synthetic",
            ...adminDiscountClaim,
            state: "redeemed",
            workspaceReservationId: "reservation-synthetic",
            redeemedAt: "2026-09-10T08:05:00Z",
            releasedAt: null,
            releaseReason: null,
          },
        ],
      },
    },
  ],
  "AdminDiscounts.customerCodeCreation": [
    { kind: "absent" },
    {
      kind: "found",
      record: {
        customer: adminDiscountCustomer,
        discounts: [{ id: adminDiscountId, labels: adminDiscountLabels }],
      },
    },
  ],
  "AdminDiscounts.customerVoucherCreation": [
    { kind: "absent" },
    {
      kind: "found",
      record: { customer: { ...adminDiscountCustomer, discountGroupId: null } },
    },
  ],
  "AdminDiscounts.customerSections": [
    {
      discountGroups: [],
      codes: [],
      claims: [],
      vouchers: [],
      voucherClaims: [],
    },
    {
      discountGroups: [
        {
          id: "discount-group-synthetic",
          name: "Synthetic group",
          basisPoints: 1000,
        },
      ],
      codes: [
        {
          ...adminDiscountCode,
          discountAdjustment: {
            kind: "fixed",
            amount: { value: 10_000, exponent: 2, currency: "CZK" },
          },
          discountLabel: "Synthetic sale",
          discountLabels: adminDiscountLabels,
          eligible: true,
        },
      ],
      claims: [
        {
          id: "code-claim-synthetic",
          codeId: "code-synthetic",
          ...adminDiscountClaim,
        },
      ],
      vouchers: [{ ...adminVoucher, eligible: false }],
      voucherClaims: [
        {
          id: "voucher-claim-synthetic",
          voucherId: "voucher-synthetic",
          ...adminDiscountClaim,
        },
      ],
    },
  ],
  "AdminDiscounts.mutate": [
    {
      result: {
        kind: "create-discount",
        createdDiscountId: adminDiscountId,
        createdCodeId: null,
        createdVoucherId: null,
      },
      invalidated: [],
    },
    {
      result: {
        kind: "add-code-customer",
        createdDiscountId: null,
        createdCodeId: null,
        createdVoucherId: null,
      },
      invalidated: [],
    },
  ],
  "AdminPasses.getAvailability": [true, false],
  "AdminPasses.listPasses": [
    { passes: [], total: 0, hasNextPage: false, searchIncomplete: true },
    {
      passes: [adminPassSummary],
      total: 26,
      hasNextPage: true,
      searchIncomplete: false,
    },
  ],
  "AdminPasses.getPass": [
    { kind: "absent" },
    { kind: "found", pass: adminPassDetail },
    {
      kind: "found",
      pass: { ...adminPassDetail, withdrawalProgress: adminPassWithdrawal },
    },
  ],
  "AdminPasses.listCustomerPasses": [
    { held: [], boughtForOthers: [], spent: [] },
    {
      held: [adminPassSummary],
      boughtForOthers: [adminPassSummary],
      spent: [adminMoney],
    },
  ],
  "AdminPasses.listReservationPassLinks": [
    [],
    [
      {
        reservationId: "reservation-synthetic",
        product: "unlimited",
        passId: adminPassId,
      },
    ],
  ],
  "AdminPasses.changePass": [
    { passId: adminPassId, status: "completed" },
    { passId: adminPassId, status: "pending" },
  ],
  "AdminPasses.listHeldChanges": [
    { total: 0, changes: [] },
    {
      total: 12,
      changes: [
        {
          passId: adminPassId,
          product: "unlimited",
          change: "validity",
          requestedAt: "2026-09-10T08:00:00Z",
          lastAttemptAt: "2026-09-10T09:00:00Z",
          isBeingUndone: true,
          days: ["2026-09-12"],
          undecidedBookings: [],
        },
        {
          passId: adminPassId,
          product: "entry-pack",
          change: "cancel",
          requestedAt: "2026-09-10T08:00:00Z",
          lastAttemptAt: null,
          isBeingUndone: false,
          days: [],
          undecidedBookings: [
            { reservationId: "reservation-1", day: "2026-09-13" },
          ],
        },
      ],
    },
  ],
  "AdminPasses.listUnreleased": [
    { total: 0, passes: [] },
    {
      total: 11,
      passes: [
        {
          passId: adminPassId,
          validFrom: "2026-09-08",
          days: [
            {
              date: "2026-09-14",
              reason: "two-bookings",
              bookedOn: ["2026-09-14", "2026-09-17"],
            },
            { date: "2026-09-15", reason: "not-cancelled", bookedOn: [] },
          ],
        },
      ],
    },
  ],
  "AdminPasses.listHeldWithdrawals": [
    { total: 0, withdrawals: [] },
    {
      total: 12,
      withdrawals: [
        {
          passId: adminPassId,
          product: "unlimited",
          submittedAt: "2026-09-10T08:00:00Z",
        },
      ],
    },
  ],
  "AdminPasses.retryWithdrawal": [
    {
      result: { outcome: "failed", withdrawal: adminPassWithdrawal },
      invalidated: [],
    },
  ],
  "AdminInvoices.listInvoices": [
    { items: [], total: 0, page: 1, pageSize: 25, pageCount: 1 },
    {
      items: [
        { ...adminInvoiceListItem, actorName: "Synthetic Operator" },
        {
          ...adminInvoiceListItem,
          id: adminInvoiceReplacementId,
          reservationId: null,
          paymentStatus: "overdue",
          source: "legacy",
          actor: null,
          actorName: null,
          cancellation: adminInvoiceCancellation,
          archivedAt: "2026-09-13T09:00:00.000Z",
          replacesInvoiceId: adminInvoiceId,
          replacedByInvoiceId: null,
        },
        {
          documentUnavailable: true,
          id: adminInvoiceId,
          invoiceNumber: "WS-2099-000002",
          issuedAt: "2026-09-10T09:00:00.000Z",
          cancelledAt: null,
          archivedAt: null,
          replacesInvoiceId: null,
          replacedByInvoiceId: null,
        },
      ],
      total: 53,
      page: 2,
      pageSize: 25,
      pageCount: 3,
    },
  ],
  "AdminInvoices.getInvoice": [
    {
      ...adminInvoiceDetail,
      settlement: { _tag: "Paid", paidOn: "2026-09-11", variableSymbol: null },
    },
    {
      ...adminInvoiceDetail,
      cancellationPlan: null,
      paidOn: null,
      buyer: {
        kind: "business",
        legalName: "Synthetic Company s.r.o.",
        companyId: "00000000",
        vatId: "CZ00000000",
        address: { ...adminInvoiceAddress, line2: "Floor 2" },
      },
      settlement: {
        _tag: "PaymentRequested",
        dueDate: "2026-09-24",
        variableSymbol: "2099000001",
      },
    },
    {
      ...adminInvoiceDetail,
      locale: "en-US",
      settlement: { _tag: "NothingDue", statedDueDate: null },
    },
  ],
  "AdminInvoices.getInvoicePdf": [adminInvoicePdf],
  "AdminInvoices.getInvoiceCorrectiveDocumentPdf": [
    { ...adminInvoicePdf, fileName: "WS-2099-900001.pdf" },
  ],
  "AdminInvoices.getInvoicePartialCreditPdf": [
    { ...adminInvoicePdf, fileName: "WS-OD-2099-000002.pdf" },
  ],
  "AdminInvoices.creditInvoice": [
    {
      result: {
        invoiceId: adminInvoiceId,
        outcome: "credited",
        partialCredit: {
          id: AdministrationCorrectiveDocumentId.make(
            "01960000-0000-7000-8000-000000000002"
          ),
          documentNumber: "WS-OD-2099-000002",
          issuedAt: "2026-09-12T10:00:00.000Z",
          creditedAmount: "250.00",
          currency: "CZK",
          cause: "partial_credit",
          source: "admin-ui",
          actor: adminEmail,
          pdfUrl: `/admin/invoices/${adminInvoiceId}/credit-notes/01960000-0000-7000-8000-000000000002/pdf`,
          notices: {
            customer: "accepted",
            internal: "accepted",
            needsAttention: false,
          },
        },
      },
      invalidated: [],
    },
  ],
  "AdminInvoices.getInvoicePreviewPdf": [
    { ...adminInvoicePdf, fileName: "preview.pdf" },
  ],
  "AdminInvoices.getInvoiceCreationDefaults": [
    {
      currencies: [
        { code: "CZK", exponent: 2, name: "Czech koruna" },
        { code: "EUR", exponent: 2, name: "Euro" },
      ],
      defaultCurrency: "CZK",
      defaultServiceDate: "2026-09-10",
      defaultDueDate: "2026-09-24",
      suggestedVariableSymbol: "2099000001",
    },
  ],
  "AdminInvoices.previewInvoice": [adminInvoicePdf.bytes],
  "AdminInvoices.getInvoiceBreadcrumb": [
    { invoiceNumber: "2026000001" },
    { invoiceNumber: null },
  ],
  "AdminInvoices.createInvoice": [
    {
      result: {
        invoiceId: adminInvoiceId,
        invoiceNumber: "WS-2099-000001",
        changed: true,
        needsAttention: false,
      },
      invalidated: [],
    },
  ],
  "AdminInvoices.searchInvoiceCustomers": [
    [],
    [
      {
        id: "customer-synthetic",
        displayName: "Synthetic Customer",
        hasName: true,
        lifecycle: "active",
        email: adminEmail,
        details: adminInvoiceCustomerDetails,
      },
      {
        id: "customer-company",
        displayName: "Synthetic Company",
        hasName: false,
        lifecycle: "expired",
        email: null,
        details: {
          kind: "business",
          email: adminEmail,
          phone: "+420000000000",
          address: adminInvoiceAddress,
          companyName: "Synthetic Company s.r.o.",
          companyId: "00000000",
        },
      },
      {
        id: "customer-incomplete",
        displayName: "Unnamed customer",
        hasName: false,
        lifecycle: "active",
        email: null,
        details: {
          kind: "person",
          email: "",
          firstName: "",
          lastName: "",
          address: {
            line1: "",
            city: "",
            postalCode: "",
            country: "CZ",
          },
        },
      },
    ],
  ],
  "AdminInvoices.resendInvoice": [
    {
      result: {
        invoiceId: adminInvoiceId,
        changed: true,
        needsAttention: false,
        notices: adminInvoiceNotices,
        reservationId: "synthetic-reservation",
      },
      invalidated: [],
    },
    {
      result: {
        invoiceId: adminInvoiceId,
        changed: false,
        needsAttention: true,
        notices: null,
        reservationId: null,
      },
      invalidated: [],
    },
  ],
  "AdminInvoices.previewInvoiceCancellation": [
    { state: "cancelled" },
    {
      state: "live",
      invoiceNumber: "WS-2099-000001",
      customerNotice: "not_owed",
      reservation: null,
    },
    {
      state: "live",
      invoiceNumber: "WS-2099-000001",
      customerNotice: "owed",
      reservation: {
        reservationId: "synthetic-reservation",
        type: "cowork",
        product: { kind: "cowork", tier: "open-space" },
        date: "2026-09-10",
        startsAt: "2026-09-10T08:00:00.000Z",
        endsAt: "2026-09-10T16:00:00.000Z",
      },
    },
  ],
  "AdminInvoices.cancelInvoice": [
    {
      result: {
        invoiceId: adminInvoiceId,
        outcome: "cancelled",
        cancellation: adminInvoiceCancellation,
        reservation: {
          reservationId: "synthetic-reservation",
          outcome: "cancelled",
          email: "sent",
        },
      },
      invalidated: [],
    },
    {
      result: {
        invoiceId: adminInvoiceId,
        outcome: "already_cancelled",
        cancellation: adminInvoiceCancellation,
        reservation: null,
      },
      invalidated: [],
    },
  ],
  "AdminInvoices.archiveInvoice": [
    {
      result: {
        invoiceId: adminInvoiceId,
        archivedAt: "2026-09-13T09:00:00.000Z",
        changed: true,
      },
      invalidated: [],
    },
  ],
  "AdminInvoices.markInvoicePaid": [
    {
      result: {
        invoiceId: adminInvoiceId,
        paidOn: "2026-09-12",
        changed: true,
      },
      invalidated: [],
    },
  ],
  "AdminCustomers.listCustomers": [
    {
      dateFilterUnavailable: true,
      items: [],
      page: 1,
      pageCount: 1,
      total: 0,
    },
    {
      dateFilterUnavailable: false,
      items: [
        adminCustomerSummary,
        { ...adminCustomerSummary, customer: null, marketingConsent: "absent" },
      ],
      page: 2,
      pageCount: 3,
      total: 50,
    },
  ],
  "AdminCustomers.searchCustomers": [
    { kind: "not-found", customers: [] },
    { kind: "matched", customers: [adminCustomer] },
  ],
  "AdminCustomers.getCustomer": [
    { kind: "absent" },
    {
      kind: "found",
      customer: {
        ...adminCustomer,
        discountGroupId: "discount-group-synthetic",
      },
    },
  ],
  "AdminCustomers.getCustomerActivity": [
    {
      reservations: [adminReservation],
      reservationHistoryTruncated: true,
      transactions: [
        {
          attempt: adminPaymentAttempt,
          reservation: {
            id: "synthetic-reservation",
            typeLabel: "Meeting Room",
            product: { kind: "meeting-room" },
          },
        },
      ],
      transactionHistoryTruncated: false,
      stats: {
        reservationCount: 1,
        favoriteProduct: "Cowork Open-space",
        favoriteReservationProduct: { kind: "cowork", tier: "open-space" },
        revenue: [adminMoney],
        discountSavings: [],
      },
      marketingConsent: {
        documentHash: "synthetic-hash",
        locale: "cs-CZ",
        grantedAt: "2026-08-01T09:00:00.000Z",
        withdrawnAt: null,
      },
    },
  ],
  "AdminCustomers.getCustomerReservationActivity": [
    { from: "2025-09-11", to: "2026-09-10", dates: null },
    {
      from: "2025-09-11",
      to: "2026-09-10",
      dates: [{ date: "2026-09-10", count: 2, category: "cowork-open-space" }],
    },
  ],
  "AdminCustomers.listCustomerReservations": [
    { items: [adminReservation], page: 1, pageCount: 1, total: 1 },
  ],
  "AdminCustomers.exportCustomers": [[], [adminCustomerSummary]],
  "AdminReservations.getOverview": [
    {
      ...adminReservationOverview,
      uniqueCustomers: adminOverviewCustomerMetric,
      newCustomers: {
        customers: [],
        unavailable: true,
        value: 0,
      },
    },
  ],
  "AdminReservations.getReservationOverview": [adminReservationOverview],
  "AdminReservations.countReservationsNeedingAttention": [0, 4],
  "AdminReservations.countReservationsNeedingRefund": [0, 4],
  "AdminReservations.getReservationActivity": [
    { from: "2025-09-11", to: "2026-09-10", dates: null },
    {
      from: "2025-09-11",
      to: "2026-09-10",
      dates: [{ date: "2026-09-10", count: 3 }],
    },
  ],
  "AdminReservations.listReservations": [
    {
      items: [],
      page: 1,
      pageCount: 1,
      total: 0,
      dateFilterUnavailable: true,
      dateSortUnavailable: false,
    },
    adminReservationPage,
  ],
  "AdminReservations.exportReservations": [[], [adminReservation]],
  "AdminReservations.getReservation": [null, adminReservationDetail],
  "AdminReservations.getReservationProduct": [
    null,
    { kind: "cowork", tier: "open-space" },
    { kind: "meeting-room" },
  ],
  "AdminReservations.findReservationId": [null, "synthetic-reservation"],
  "AdminReservations.listBookings": [
    { items: [], page: 1, pageCount: 1, total: 0 },
    { items: [adminBookingSummary], page: 2, pageCount: 3, total: 21 },
  ],
  "AdminReservations.getBooking": [null, adminBookingDetail],
  "AdminReservations.getBookingBreadcrumb": [
    null,
    { startsAt: "2026-09-10T08:00:00.000Z", tableName: "Desk 4" },
    { startsAt: "2026-09-10T08:00:00.000Z", tableName: null },
  ],
  "AdminReservations.cancelReservation": [
    {
      result: {
        outcome: "already_cancelled",
        email: "not_requested",
        invoice: null,
      },
      invalidated: [],
    },
    {
      result: {
        outcome: "cancelled",
        email: "sent",
        invoice: {
          outcome: "cancelled",
          invoiceId: "00000000-0000-4000-8000-000000000001",
          invoiceNumber: "2026-0001",
          correctiveDocumentNumber: "D2026-0001",
          notices: {
            customer: "processing",
            internal: "accepted",
            needsAttention: false,
          },
        },
      },
      invalidated: ["workspace-availability-reservations"],
    },
  ],
  "AdminReservations.restoreReservation": [
    {
      result: {
        outcome: "already_confirmed",
        email: "not_available",
        access: "not_needed",
        invoice: null,
      },
      invalidated: [],
    },
    {
      result: {
        outcome: "restored",
        email: "sent",
        access: "issued",
        invoice: {
          outcome: "retrying",
          invoiceId: null,
          invoiceNumber: null,
        },
      },
      invalidated: [
        "workspace-availability-reservations",
        "workspace-reservation-records",
      ],
    },
  ],
  "AdminReservations.settleWithdrawal": [
    {
      result: {
        outcome: "failed",
        withdrawal: adminReservationDetail.withdrawal,
      },
      invalidated: [],
    },
  ],
  "AdminReservations.mutateAccess": [
    { result: { grantState: "issued" }, invalidated: [] },
    { result: { grantState: "failed" }, invalidated: [] },
  ],
  "Avatar.prepareUpload": [
    {
      token: avatarToken,
      url: "https://api.cloudinary.invalid/v1_1/synthetic/image/upload",
      fields: {
        allowed_formats: "jpg,jpeg,png,webp",
        folder: "avatars/production-staging/synthetic-account",
        format: "webp",
        public_id: avatarToken,
        transformation: "c_limit,w_512,h_512",
        signature: "synthetic-signature",
      },
    },
  ],
  "Avatar.commitUpload": [
    {
      result: {
        status: "uploaded",
        avatar: {
          url: "https://res.cloudinary.invalid/image/upload/v7/avatars/production/synthetic-account",
          version: 7,
        },
      },
      invalidated: [],
    },
    {
      result: { status: "rejected", reason: "image-dimensions-too-large" },
      invalidated: [],
    },
    { result: { status: "retryable" }, invalidated: [] },
  ],
  "Avatar.remove": [
    { result: { status: "removed" }, invalidated: [] },
    { result: { status: "retryable" }, invalidated: [] },
  ],
  "SavedCards.list": [
    [],
    [
      { contractId: "dh000000000001", circuit: "VISA", suffix: "4242" },
      { contractId: "dh000000000002" },
    ],
  ],
  "SavedCards.startEnrollment": [
    {
      result: { hostedPage: "https://hpp.invalid/synthetic-verification" },
      invalidated: [],
    },
  ],
  "SavedCards.startReplacement": [
    {
      result: { hostedPage: "https://hpp.invalid/synthetic-verification" },
      invalidated: [],
    },
  ],
  "SavedCards.verifyReplacement": [
    { result: { status: "confirmed" }, invalidated: [] },
    { result: { status: "pending" }, invalidated: [] },
    { result: { status: "cancelled" }, invalidated: [] },
    { result: { status: "failed" }, invalidated: [] },
    { result: { status: "not_found" }, invalidated: [] },
  ],
  "SavedCards.settleEnrollment": [
    { result: { status: "confirmed" }, invalidated: [] },
    { result: { status: "pending" }, invalidated: [] },
    { result: { status: "cancelled" }, invalidated: [] },
    { result: { status: "failed" }, invalidated: [] },
    { result: { status: "not_found" }, invalidated: [] },
  ],
  "SavedCards.remove": [{ result: { status: "removed" }, invalidated: [] }],
  "SavedCards.checkoutCards": [
    [],
    [{ contractId: "dh000000000001", circuit: "VISA", suffix: "4242" }],
  ],
  "Checkout.statusPage": [
    { result: { kind: "pass-purchase" }, invalidated: [] },
    {
      result: {
        kind: "reservation",
        status: {
          orderId: preparedPayState.orderId,
          status: "reservation_cancelled",
          paymentStatus: "paid",
          returnOutcome: "success",
        },
        analytics: [],
        signInRequired: false,
        forgetReferral: true,
        recordedRefund: { value: 12100, exponent: 2, currency: "CZK" },
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        kind: "reservation",
        status: {
          orderId: preparedPayState.orderId,
          status: "not_found",
          returnOutcome: "success",
        },
        analytics: [],
        signInRequired: true,
      },
      invalidated: [],
    },
  ],
  "Checkout.refreshReservationStatus": [
    {
      result: {
        authorized: true,
        status: {
          orderId: preparedPayState.orderId,
          returnOutcome: "success",
          table: { mode: "assigned", name: "Desk 4" },
          tableMap: {
            assignedTableId: "4",
            roomName: "Open Space",
            tables: [
              {
                id: "4",
                _cloudId: "1",
                name: "Desk 4",
                locationName: "Open Space",
                positionX: "10",
                positionY: "20",
                type: "SQUARE",
                tags: ["cowork"],
              },
            ],
          },
          status: "paid_waiting_fulfillment",
          paymentStatus: "paid",
          fulfillmentStatus: "processing",
          supportContactPrefill: { name: "Synthetic Customer" },
          bookedSelectionSource: {
            details: {
              kind: "cowork",
              entryTier: "reserved-desk",
              coffee: true,
              monitorOption: "2x27-qhd",
            },
            seats: 1,
            ...statusTimes,
          },
          kind: "cowork",
          summary: {
            ...statusTimes,
            price: statusPrice,
            kind: "cowork",
            entryTier: "reserved-desk",
            coffee: true,
            monitorOption: "2x27-qhd",
          },
        },
        analytics: [
          {
            kind: "completed",
            attempt: {
              id: preparedPayState.orderId,
              workspaceReservationId: preparedPayState.orderId,
              provider: "nexi",
              amount: statusPrice,
            },
            timestamp: preparedPayState.expiresAt,
          },
        ],
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        authorized: true,
        status: {
          orderId: preparedPayState.orderId,
          returnOutcome: "unknown",
          status: "payment_failed",
          paymentStatus: "failed",
          fulfillmentStatus: "not_started",
          retrySelectionSource: {
            details: { kind: "table", seats: 2, durationMinutes: 60 },
            seats: 2,
            ...statusTimes,
          },
          kind: "table",
          summary: {
            ...statusTimes,
            price: statusPrice,
            kind: "table",
            seats: 2,
            durationMinutes: 60,
          },
          people: statusPeople,
          inviteeAdditionEndsAt: statusTimes.reservedUntil,
        },
        analytics: [],
      },
      invalidated: [],
    },
    {
      result: {
        authorized: true,
        status: {
          orderId: preparedPayState.orderId,
          returnOutcome: "cancelled",
          status: "pending",
          paymentStatus: "pending",
          fulfillmentStatus: "not_started",
          paymentPageReopenable: true,
          kind: "office",
          summary: {
            ...statusTimes,
            price: statusPrice,
            kind: "office",
            seats: 4,
            dayCount: 1,
          },
          people: { ...statusPeople, resendable: false },
        },
        analytics: [],
      },
      invalidated: [],
    },
    {
      result: {
        authorized: true,
        status: {
          orderId: preparedPayState.orderId,
          returnOutcome: "success",
          status: "fulfilled",
          paymentStatus: "paid",
          fulfillmentStatus: "fulfilled",
          kind: "meeting-room",
          summary: {
            ...statusTimes,
            price: statusPrice,
            kind: "meeting-room",
            earlySetup: true,
            setupFrom: "2026-06-10T07:45:00Z",
          },
        },
        analytics: [],
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        authorized: false,
        status: {
          orderId: preparedPayState.orderId,
          returnOutcome: "unknown",
          status: "not_found",
        },
        analytics: [],
      },
      invalidated: [],
    },
  ],
  "Withdrawals.quote": [
    { status: "available", quote: withdrawalQuote },
    { status: "refused", reason: "period_ended" },
  ],
  "Withdrawals.record": [
    {
      result: {
        status: "withdrawn",
        recorded: true,
        receipt: {
          withdrawalId: "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11",
          submittedAt: "2026-06-02T08:00:00Z",
          refundAmount: withdrawalQuote.refundAmount,
          receiptEmail: withdrawalQuote.receiptEmail,
        },
      },
      invalidated: [],
    },
    {
      result: {
        status: "refund_changed",
        quote: { ...withdrawalQuote, refundBasis: { kind: "full" } },
      },
      invalidated: [],
    },
    {
      result: { status: "refused", reason: "already_withdrawn" },
      invalidated: [],
    },
    { result: { status: "name_required" }, invalidated: [] },
  ],
  "Passes.coworkBookingPasses": [
    {
      bookingPasses: { packs: [], claimedDates: [] },
      passPurchaseOffered: true,
    },
    {
      bookingPasses: {
        packs: [
          {
            id: passOrderId,
            tier: "open-space",
            entryCount: 10,
            entriesLeft: 4,
            validFrom: "2026-06-01",
            validUntil: "2026-12-01",
            unavailableDates: ["2026-06-20"],
          },
        ],
        claimedDates: ["2026-07-01"],
      },
      passPurchaseOffered: false,
    },
  ],
  "Passes.accountEntryPacks": [
    {
      result: {
        held: [
          {
            orderId: passOrderId,
            tier: "open-space",
            entryCount: 10,
            entriesLeft: 4,
            boughtAt: "2026-06-01T08:00:00Z",
            validUntil: "2026-12-01",
            status: "active",
            bookable: true,
            canViewOrderStatus: true,
            gift: { buyerName: "Fixture Buyer" },
          },
        ],
        boughtForOthers: [
          {
            orderId: passOrderId,
            invitation: "sent",
            claimed: false,
            canResend: true,
            maskedHolderEmail: "h\u2022\u2022\u2022",
            product: { kind: "entry-pack", tier: "reserved-desk", size: 5 },
          },
          {
            orderId: passOrderId,
            invitation: "not_sent",
            claimed: true,
            canResend: false,
            product: { kind: "unlimited", tier: "open-space" },
          },
        ],
      },
      invalidated: [],
    },
    { result: "unavailable", invalidated: [] },
  ],
  "Passes.accountUnlimitedPasses": [
    {
      result: [
        {
          orderId: passOrderId,
          tier: "reserved-desk",
          boughtAt: "2026-06-01T08:00:00Z",
          boughtForYou: false,
          firstDay: "2026-06-01",
          lastDay: "2026-06-30",
          seating: { kind: "assigned", name: "Desk 4" },
          canViewOrderStatus: true,
          renewable: true,
          status: "active",
          day: 3,
          totalDays: 30,
          daysLeft: 28,
        },
        {
          orderId: passOrderId,
          tier: "open-space",
          boughtForYou: true,
          firstDay: "2026-07-01",
          lastDay: "2026-07-30",
          seating: { kind: "shared" },
          canViewOrderStatus: false,
          renewable: false,
          status: "upcoming",
        },
        {
          orderId: passOrderId,
          tier: "open-space",
          boughtForYou: false,
          firstDay: "2026-01-01",
          lastDay: "2026-01-30",
          seating: { kind: "shared" },
          canViewOrderStatus: true,
          renewable: false,
          status: "expired",
        },
      ],
      invalidated: [],
    },
    {
      result: [
        {
          orderId: passOrderId,
          tier: "open-space",
          boughtAt: "2026-06-01T08:00:00Z",
          boughtForYou: false,
          firstDay: "2026-06-01",
          lastDay: "2026-06-30",
          seating: { kind: "shared" },
          canViewOrderStatus: true,
          renewable: false,
          autoRenewal: {
            status: "pending",
            nextRenewalOn: "2026-07-01",
            amount: { value: 450000, exponent: 2, currency: "CZK" },
          },
          status: "active",
          day: 3,
          totalDays: 30,
          daysLeft: 28,
        },
        {
          orderId: passOrderId,
          tier: "open-space",
          boughtForYou: false,
          firstDay: "2026-01-01",
          lastDay: "2026-01-30",
          seating: { kind: "shared" },
          canViewOrderStatus: true,
          renewable: false,
          autoRenewal: { status: "unavailable" },
          status: "expired",
        },
        {
          orderId: passOrderId,
          tier: "open-space",
          boughtForYou: false,
          firstDay: "2025-12-01",
          lastDay: "2025-12-30",
          seating: { kind: "shared" },
          canViewOrderStatus: true,
          renewable: false,
          autoRenewal: { status: "cancelled" },
          status: "ended",
        },
      ],
      invalidated: [],
    },
  ],
  "Passes.unlimitedStartDates": [
    { status: "unavailable" },
    {
      status: "ready",
      today: "2026-06-10",
      lastStartDate: "2026-08-10",
      starts: {
        "open-space": passStartDates,
        "reserved-desk": [],
        "reserved-desk-workstation": {
          "2x27-qhd": passStartDates,
          "2x32-qhd": [],
          "2x27-4k": [],
          "2x32-4k": ["2026-06-12"],
        },
      },
    },
  ],
  "Passes.resolveEntryPackGiftInvitation": [
    null,
    {
      orderId: passOrderId,
      email: "synthetic-holder",
      holderAccountId: "synthetic-account",
    },
  ],
  "Passes.entryPackGiftSignIn": [
    null,
    { orderId: passOrderId, email: adminEmail, alreadySignedIn: false },
    { orderId: passOrderId, email: adminEmail, alreadySignedIn: true },
  ],
  "Passes.resendEntryPackInvitation": ["queued", "unavailable"],
  "Passes.cancelUnlimitedAutoRenewal": ["cancelled", "unavailable"],
  "PassesCheckout.readPage": [
    { result: { kind: "order-locale", locale: "en-US" }, invalidated: [] },
    {
      result: { kind: "unlimited", buyer: { kind: "signed-out" } },
      invalidated: [],
    },
    {
      result: { kind: "entry-pack", buyer: { kind: "unavailable" } },
      invalidated: [],
    },
    { result: { kind: "unlimited-continuation" }, invalidated: [] },
    { result: { kind: "unlimited-renewal" }, invalidated: [] },
  ],
  "PassesCheckout.beginEntryPack": [
    {
      result: {
        checkout: {
          status: "ready",
          product: { kind: "entry-pack", tier: "open-space", size: 10 },
          price: passPrice,
          validFrom: "2026-06-10",
          lastUsableDate: "2026-12-09",
          disclosure: { locale: "cs-CZ", earlyStartRequired: true },
        },
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "terms_changed", disclosure: passDisclosure },
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "purchase_error", reason: "quote-expired" },
      },
      invalidated: [],
    },
    { result: { checkout: { status: "signed_out" } }, invalidated: [] },
  ],
  "PassesCheckout.beginUnlimited": [
    {
      result: {
        checkout: {
          status: "ready",
          selection: {
            startDate: "2026-06-10",
            tier: "reserved-desk-workstation",
            monitorOption: "2x27-4k",
          },
          autoRenew: true,
          price: passPrice,
          validFrom: "2026-06-10",
          lastUsableDate: "2026-07-09",
          disclosure: passDisclosure,
          retiredPredecessorOrderIds: [passOrderId],
        },
      },
      invalidated: [workspaceCacheTags.reservations],
    },
    {
      result: {
        checkout: {
          status: "capacity_unavailable",
          blockingDates: passStartDates,
          handoff: {
            token: "synthetic-handoff",
            orderId: passOrderId,
            predecessorOrderIds: [passOrderId],
          },
          retiredPredecessorOrderIds: [],
        },
      },
      invalidated: [],
    },
    {
      result: {
        checkout: {
          status: "handoff_updated",
          handoff: {
            token: "synthetic-handoff",
            orderId: passOrderId,
            predecessorOrderIds: [],
          },
        },
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "status", statusPath: "/cs-CZ/reservation/status" },
      },
      invalidated: [],
    },
  ],
  "PassesCheckout.reprice": [
    {
      result: { checkout: { status: "pricing_changed", price: passPrice } },
      invalidated: [],
    },
    {
      result: { checkout: { status: "code_unavailable" } },
      invalidated: [],
    },
  ],
  "PassesCheckout.pay": [
    {
      result: {
        checkout: {
          status: "hosted",
          statusUrl: "/cs-CZ/reservation/status",
          redirectUrl: "https://payments.example/hosted",
        },
        ...passPaymentEffects,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "paid", statusUrl: "/cs-CZ/reservation/status" },
        analytics: [],
        fulfillments: [passOrderId],
      },
      invalidated: [workspaceCacheTags.reservations],
    },
  ],
  "PassesCheckout.refreshPurchaseStatus": [
    {
      result: {
        status: {
          orderId: passOrderId,
          tier: "open-space",
          entryCount: 10,
          status: "paid",
          paidAt: "2026-06-10T08:00:00Z",
          validFrom: "2026-06-10",
          validUntil: "2026-12-10",
          gift: {
            invitation: "pending",
            claimed: false,
            maskedHolderEmail: "h\u2022\u2022\u2022",
          },
        },
        ...passPaymentEffects,
      },
      invalidated: [],
    },
    {
      result: {
        status: {
          orderId: passOrderId,
          tier: "reserved-desk",
          entryCount: null,
          status: "failed",
          retryPath: "/cs-CZ/passes/unlimited",
          priorPaymentAttemptId: webhookAttempt.id,
        },
        analytics: [],
        fulfillments: [],
      },
      invalidated: [],
    },
    {
      result: {
        status: { status: "sign_in" },
        analytics: [],
        fulfillments: [],
      },
      invalidated: [],
    },
    {
      result: {
        status: {
          status: "refunded",
          orderId: passOrderId,
          tier: "reserved-desk",
          entryCount: null,
        },
        recordedRefund: passMoney(32_000),
        analytics: [],
        fulfillments: [],
      },
      invalidated: [],
    },
  ],
  "Account.updateProfile": [
    {
      result: { status: "updated" },
      invalidated: [workspaceCacheTags.reservations],
    },
  ],
  "Account.completeProfile": [
    {
      result: {
        completion: { status: "completed", referral: { status: "applied" } },
        forgetRememberedReferral: true,
      },
      invalidated: [],
    },
    {
      result: {
        completion: { status: "referral-code-unavailable" },
        forgetRememberedReferral: false,
      },
      invalidated: [],
    },
  ],
  "Account.updateLocalePreference": [
    { result: { status: "saved" }, invalidated: [] },
  ],
  "Account.lookupAresBusiness": [
    {
      status: "found",
      company: {
        companyName: "Fixture s.r.o.",
        companyId: "27074358",
        country: "CZ",
      },
    },
    { status: "not-found" },
  ],
  "Account.deleteAccount": [
    {
      result: {
        deletion: { status: "deleted" },
        setCookies: [
          "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
        ],
        personAnonymisation: {
          reason: "deleted-account",
          accountId: "synthetic-account",
        },
      },
      invalidated: [],
    },
    {
      result: {
        deletion: { status: "reauthentication-required" },
        setCookies: [],
        personAnonymisation: null,
      },
      invalidated: [],
    },
  ],
  "Account.customerLink": [
    { accountId: "synthetic-account", dotyposCustomerId: "synthetic-customer" },
    { accountId: null, dotyposCustomerId: null },
  ],
  "Account.savedLocalePreference": ["en-US", null],
  "Account.isSignedIn": [true, false],
  [agentSessionTag]: ["signed-out", "signed-in", "deletion-pending"] as const,
  [agentConsentTag]: [
    {
      client: {
        status: "found",
        client: { name: "Example Agent", host: "agent.example" },
      },
      administrator: false,
    },
    {
      client: {
        status: "found",
        client: { name: "Local Agent" },
      },
      administrator: true,
    },
    {
      client: { status: "unknown" },
      administrator: false,
    },
    {
      client: { status: "unavailable" },
      administrator: "unavailable",
    },
  ] as const,
  "Account.reservationCheckout": [
    { result: { status: "signed-out" }, invalidated: [] },
    {
      result: {
        status: "linked",
        customer: {
          contact: { name: "Synthetic Buyer", email: adminEmail, phone: null },
          hasMarketingConsent: false,
          lastReservation: { kind: "table", seats: 4 },
        },
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: { status: "profile-missing", email: adminEmail },
      invalidated: [],
    },
    {
      result: {
        status: "review-account",
        contact: { name: "Synthetic Buyer", email: adminEmail, phone: null },
      },
      invalidated: [],
    },
    { result: { status: "support-required" }, invalidated: [] },
    { result: { status: "unavailable" }, invalidated: [] },
  ],
  "Account.page": [
    { result: { kind: "unauthenticated" }, invalidated: [] },
    { result: { kind: "unavailable" }, invalidated: [] },
    {
      result: {
        kind: "linked",
        email: adminEmail,
        profile: {
          firstName: "Fixture",
          lastName: null,
          phone: null,
          billing: null,
        },
        avatar: { kind: "hidden" },
        deletion: "offered",
        referralsEnabled: false,
        localePreference: "cs-CZ",
        history: {
          kind: "available",
          groups: {
            current: [
              {
                id: "fixture-visit",
                product: { kind: "table" },
                status: "confirmed",
                startsAt: "2099-03-04T15:00:00Z",
                endsAt: "2099-03-04T18:00:00Z",
                seats: 4,
                settlement: "paid",
                withdrawal: {
                  eligible: true,
                  periodEndsAt: "2099-03-04T14:00:00Z",
                },
              },
            ],
            past: [],
            unavailable: [],
          },
        },
      },
      invalidated: [],
    },
  ],
  "Account.storedProfile": [
    { profile: null },
    {
      profile: {
        firstName: "Fixture",
        lastName: null,
        phone: null,
        billing: null,
      },
    },
  ],
  "AccountDataExport.availability": [undefined],
  "AccountDataExport.snapshot": [
    {
      generatedAt: "2099-03-04T05:06:07Z",
      sections: {
        "identity.json": { accountId: "synthetic-account" },
        "dotypos-profile.json": null,
        "reservation-history.json": [],
        "workspace-reservations.json": [],
        "payments.json": { payments: [], latePaymentRecoveries: [] },
        "discount-applications.json": [],
        "invoices.json": { invoices: [], customerEmailDeliveries: [] },
        "consents.json": { marketingConsent: null, legalEvidenceEvents: [] },
        "access-grants.json": { accessGrants: [] },
        "withdrawals.json": [],
      },
    },
  ],
  "CustomerInvoices.list": [
    [{ id: "synthetic-invoice", invoiceNumber: "WS-2099-000001" }],
    [],
  ],
  "CustomerInvoices.invoice": [
    { id: "synthetic-invoice", cancellation: null, archivedAt: null },
  ],
  "CustomerInvoices.correctiveDocument": [
    { documentKind: "invoice-cancellation", lines: [{ amount: "-350" }] },
  ],
  "CustomerInvoices.partialCreditDocument": [
    { documentKind: "invoice-partial-credit", lines: [{ amount: "-150" }] },
  ],
  "Checkout.submitReservation": [
    {
      result: {
        checkout: {
          status: "redirect",
          redirectUrl: "https://payment.example.test/hosted",
        },
        analytics: [
          {
            kind: "started",
            attempt: {
              id: preparedPayState.orderId,
              workspaceReservationId: preparedPayState.orderId,
              provider: "nexi",
              amount: { value: 25000, exponent: 2, currency: "CZK" },
            },
            timestamp: preparedPayState.expiresAt,
          },
        ],
        forgetReferral: false,
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        checkout: {
          status: "qr_pending",
          statusUrl: "/cs-CZ/reservation/status/sample",
        },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: {
          status: "pricing_changed",
          freshPayUrl: preparedPayState.redirectUrl,
          freshSummary: {
            sections: [],
            total: { value: 0, exponent: 2, currency: "CZK" },
          },
          changedKeys: { sectionKeys: [], itemKeys: [] },
        },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "in_progress" },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "rejected", reason: "legal_consent_required" },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: {
          status: "spot_unavailable",
          date: "2026-06-10",
          reservation: { kind: "cowork", entryTier: "open-space" },
        },
        analytics: [],
        forgetReferral: false,
      },
      invalidated: [],
    },
    {
      result: {
        checkout: {
          status: "redirect",
          redirectUrl: "/cs-CZ/reservation/status/sample",
          paid: true,
        },
        analytics: [
          {
            kind: "failed",
            attempt: {
              id: preparedPayState.orderId,
              workspaceReservationId: preparedPayState.orderId,
              provider: "nexi",
              amount: { value: 25000, exponent: 2, currency: "CZK" },
            },
            timestamp: preparedPayState.expiresAt,
            failureReason: "nexi_hpp_create_unconfirmed",
          },
        ],
        forgetReferral: true,
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
  ],
  "Legal.marketingPreferences": [
    {
      result: {
        status: "active",
        source: "link",
        context: "synthetic-context",
        dismissalContext: "synthetic-dismissal",
      },
      invalidated: [],
    },
    {
      result: {
        status: "absent",
        source: "account",
        context: "synthetic-context",
      },
      invalidated: [workspaceCacheTags.reservations],
    },
    {
      result: {
        status: "pending-link",
        context: "synthetic-context",
        dismissalContext: "synthetic-dismissal",
      },
      invalidated: [],
    },
    {
      result: {
        status: "invalid-link",
        dismissalContext: "synthetic-dismissal",
      },
      invalidated: [],
    },
    { result: { status: "unavailable" }, invalidated: [] },
  ],
  "Legal.saveMarketingPreferences": [
    { result: { status: "saved" }, invalidated: [] },
    {
      result: { status: "rejected", reason: "pending-confirmation-required" },
      invalidated: [],
    },
  ],
  "Legal.confirmMarketingManagement": [
    {
      result: {
        outcome: { status: "confirmed" },
        cookieWrites: [
          {
            kind: "session",
            token: "synthetic-session-credential",
            expiresAt: "2026-06-11T09:30:00.000Z",
          },
        ],
      },
      invalidated: [],
    },
    {
      result: {
        outcome: { status: "rejected", reason: "invalid-link" },
        cookieWrites: [],
      },
      invalidated: [],
    },
  ],
  "Legal.clearMarketingManagement": [
    {
      result: {
        outcome: { status: "cleared" },
        cookieWrites: [{ kind: "clear" }],
      },
      invalidated: [],
    },
    {
      result: {
        outcome: { status: "rejected", reason: "stale-context" },
        cookieWrites: [],
      },
      invalidated: [],
    },
  ],
  "Legal.analyticsPreference": [
    { status: "available", granted: true },
    { status: "signed-out" },
  ],
  "Legal.saveAnalyticsPreference": [
    {
      result: {
        status: "recorded",
        accountId: "synthetic-account",
        decidedAt: analyticsGrantedAt,
        personAnonymisation: { reason: "withdrawn-account" },
      },
      invalidated: [],
    },
    { result: { status: "signed-out" }, invalidated: [] },
  ],
  "Legal.recordDeviceAnalyticsConsent": [
    { result: { withdrawnAt: analyticsGrantedAt }, invalidated: [] },
    { result: { withdrawnAt: null }, invalidated: [] },
  ],
  "Legal.resolveSilentAnalyticsGrant": [
    { grantedAt: analyticsGrantedAt },
    { grantedAt: null },
  ],
  "Referrals.accountSummary": [
    {
      result: {
        code: "SYNTHETIC-REF",
        inviteeCount: 2,
        eligibleInviteeCount: 1,
        discount: "5",
        savings: [{ value: 500, exponent: 2, currency: "CZK" }],
      },
      invalidated: [],
    },
  ],
  "Checkout.continueReservationPayment": [
    {
      result: {
        checkout: {
          status: "redirect",
          redirectUrl: "https://payment.example.test/hosted",
        },
        analytics: [],
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        checkout: { status: "qr_pending" },
        analytics: [],
      },
      invalidated: [],
    },
    {
      result: {
        checkout: { status: "unavailable" },
        analytics: [],
      },
      invalidated: [],
    },
  ],
  "Checkout.preparePaymentRetry": [
    {
      result: {
        retry: { state: "ready", payUrl: preparedPayState.redirectUrl },
      },
      invalidated: [workspaceCacheTags.reservations],
    },
    {
      result: { retry: { state: "spot_unavailable" } },
      invalidated: [],
    },
    {
      result: { retry: { state: "payment_settling" } },
      invalidated: [],
    },
    { result: { retry: { state: "refused" } }, invalidated: [] },
  ],
  "Referrals.acknowledgeSignupNotice": [
    {
      result: { status: "acknowledged" },
      invalidated: [],
    },
  ],
  "Checkout.authorizeMockPayment": [true, false],
  "Checkout.decideMockPayment": [
    { returnUrl: "https://checkout.example.test/return" },
    {},
  ],
  "Checkout.processMockPaymentWebhook": [
    {
      result: {
        result: { status: "accepted", eventId: "mock-event" },
        analytics: [],
      },
      invalidated: [],
    },
  ],
  "EmailWebhooks.receiveResend": [
    { status: "processed" },
    { status: "ignored", reason: "unhandled" },
  ],
  "EmailWebhooks.receivePostHog": [
    { status: "polled", reason: "complete" },
    { status: "not-configured" },
  ],
  "Checkout.processNexiWebhook": [
    {
      result: {
        result: {
          status: "accepted",
          orderId: "synthetic-provider-order",
          eventId: "synthetic-event",
        },
        analytics: [
          { kind: "completed", attempt: webhookAttempt, timestamp: webhookAt },
          { kind: "abandoned", attempt: webhookAttempt, timestamp: webhookAt },
        ],
      },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: {
        result: { status: "duplicate" },
        analytics: [],
      },
      invalidated: [],
    },
  ],
  "Checkout.reopenPaymentPage": [
    {
      result: {
        state: "opened",
        providerRedirectUrl: "https://payment.example.test/hosted",
      },
      invalidated: [],
    },
    { result: { state: "not_found" }, invalidated: [] },
    { result: { state: "closed", reason: "window_elapsed" }, invalidated: [] },
  ],
  "Checkout.preparePayState": [
    {
      result: { status: "ready", ...preparedPayState },
      invalidated: [
        workspaceCacheTags.reservations,
        workspaceCacheTags.reservationRecords,
      ],
    },
    {
      result: {
        status: "pricing_changed",
        ...preparedPayState,
        affectedProductKeys: ["product:open-space"],
        referralApplied: true,
      },
      invalidated: [],
    },
    {
      result: { status: "rejected", reason: "entry_pack_unavailable" },
      invalidated: [],
    },
  ],
  "Checkout.applyDiscountCode": [
    {
      result: { status: "applied", ...freshDiscountPayState },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    { result: { status: "unavailable", reason: "provider" }, invalidated: [] },
  ],
  "Checkout.clearDiscountCode": [
    {
      result: { status: "cleared", ...freshDiscountPayState },
      invalidated: [],
    },
    { result: { status: "unavailable", reason: "provider" }, invalidated: [] },
  ],
  "AdminEmails.authorizeImageUpload": [
    {
      url: "https://api.cloudinary.invalid/v1_1/synthetic-cloud/image/upload",
      fields: {
        folder: "email-campaigns/preview",
        public_id: avatarToken,
        signature: "synthetic-signature",
      },
      publicId: `email-campaigns/preview/${avatarToken}`,
    },
  ],
  "AdminEmails.listLibrary": [
    [
      {
        emailId: reusableEmailId,
        title: "Synthetic newsletter",
        publishedVersion: 2,
      },
      {
        emailId: avatarToken,
        title: "Synthetic draft",
        publishedVersion: null,
      },
    ],
    [],
  ],
  "AdminEmails.getReusableEmail": [
    {
      kind: "found",
      email: {
        emailId: reusableEmailId,
        title: "Synthetic newsletter",
        draft: reusableEmailDraft,
        publishedVersion: 2,
        publishedImageSources: [
          "https://res.cloudinary.com/synthetic-cloud/image/upload/email-campaigns/preview/synthetic",
        ],
        discounts: [{ id: avatarToken, label: "Synthetic discount" }],
        imageCloudName: "synthetic-cloud",
      },
    },
    {
      kind: "found",
      email: {
        emailId: reusableEmailId,
        title: "Synthetic draft",
        draft: {},
        publishedVersion: null,
        publishedImageSources: [],
        discounts: [],
      },
    },
    { kind: "missing" },
  ],
  "AdminEmails.createReusableEmail": [
    { result: { emailId: reusableEmailId }, invalidated: [] },
  ],
  "AdminEmails.writeReusableEmail": [
    { result: { publishedVersion: 3 }, invalidated: [] },
    { result: { publishedVersion: null }, invalidated: [] },
  ],
  "AdminEmails.previewDraft": [
    { subject: "Synthetic subject", html: "<p>Synthetic body</p>" },
  ],
  "AdminCampaigns.listPublishedEmails": [
    [
      {
        emailId: reusableEmailId,
        title: "Synthetic newsletter",
        locales: ["cs-CZ", "en-US"],
        compatibleWithOnce: true,
        compatibleWithAutomated: false,
        requiredTriggers: ["reservation-booked"],
      },
    ],
    [],
  ],
  "AdminCampaigns.listDiscountGroups": [
    [
      { id: "12", name: "Synthetic members" },
      { id: "13", name: null },
    ],
    [],
  ],
  "AdminCampaigns.runOperation": [
    {
      _tag: "Success",
      output: {
        campaigns: [
          { campaignId: reusableEmailId, name: "Synthetic campaign" },
        ],
      },
    },
    {
      _tag: "Failure",
      error: {
        _tag: "OperationNotFound",
        code: "campaign-not-found",
        message: "The campaign doesn't exist.",
      },
    },
  ],
  "AdminPayments.listOrders": [
    { items: [], providerAvailable: false, truncated: false },
    { items: [staffOrder], providerAvailable: true, truncated: true },
  ],
  "AdminPayments.loadOrder": [
    staffOrder,
    {
      orderId: "synthetic-order",
      provider: null,
      providerAvailable: false,
      providerStatus: "unavailable",
      link: null,
    },
  ],
  "AdminPayments.listOperations": [
    { items: [], providerAvailable: false, truncated: false },
    {
      items: [
        { ...staffOperation, linkedReservationId: "synthetic-reservation" },
      ],
      providerAvailable: true,
      truncated: false,
    },
  ],
  "AdminPayments.loadOperation": [
    {
      operationId: "synthetic-operation",
      operation: staffOperation,
      providerAvailable: true,
      providerStatus: "available",
      linkedReservationId: null,
    },
  ],
  "AdminPayments.listFioOrderMovements": [[], [fioSettlement]],
  "AdminPayments.listFioSettlementQueue": [
    [
      {
        ...fioSettlement,
        orderId: null,
        paymentAttemptId: null,
        variableSymbol: null,
        disposition: "discrepancy",
        discrepancyReason: "reference_absent",
        refundTargetValue: null,
      },
    ],
  ],
  "AdminPayments.recordFioManualRefund": [
    {
      result: {
        orderId: "synthetic-reservation",
        refundedAt: "2026-09-10T09:00:00.000Z",
      },
      invalidated: [],
    },
  ],
  "AdminAccess.listAdministrators": [
    [],
    [
      {
        accountId: adminAccountId,
        email: adminEmail,
        grantedBy: null,
        grantedAt: "2026-09-10T09:00:00.000Z",
      },
    ],
  ],
  "AdminAccess.currentAccess": [
    "administrator",
    "signed-out",
    "not-administrator",
  ],
  "AdminAccess.grantAdministrator": [
    { result: { changed: true, email: adminEmail }, invalidated: [] },
  ],
  "AdminAccess.revokeAdministrator": [
    { result: { changed: false }, invalidated: [] },
  ],
  "AdminAccess.createStandaloneAccessCode": [
    {
      result: {
        status: "succeeded",
        outcome: { ...accessCodeResult, outcome: "created", pin: "7654321" },
      },
      invalidated: [],
    },
    {
      result: {
        status: "succeeded",
        outcome: { ...accessCodeResult, outcome: "already-created" },
      },
      invalidated: [],
    },
    {
      result: {
        status: "failed",
        outcome: {
          outcome: "ambiguous",
          cleanupTarget: {
            attemptId: accessAttemptId,
            name: "Synthetic guest",
          },
        },
      },
      invalidated: [],
    },
    {
      result: { status: "failed", outcome: { outcome: "rejected" } },
      invalidated: [],
    },
  ],
  "AdminCli.describeApproval": [
    { administratorEmail: adminEmail, request: null },
    { administratorEmail: adminEmail, request: cliApproval },
  ],
  "AdminCli.approveAuthentication": [
    { result: { ...cliApproval, state: "approved" }, invalidated: [] },
  ],
  "AdminCli.listSessions": [
    {
      administratorEmail: adminEmail,
      sessions: [
        {
          id: cliSessionId,
          approvedBy: "Synthetic operator",
          approvedByEmail: adminEmail,
          clientName: "Synthetic laptop",
          cliVersion: "1.2.3",
          buildTarget: "darwin-arm64",
          createdAt: "2026-09-10T09:00:00.000Z",
          lastUsedAt: "2026-09-10T09:30:00.000Z",
          expiresAt: null,
          revokedAt: null,
          status: "active",
        },
      ],
    },
  ],
  "AdminCli.revokeSession": [{ result: { revoked: true }, invalidated: [] }],
  "AdminCli.renameSession": [{ result: { renamed: true }, invalidated: [] }],
  "Mobile.latestAndroidRelease": [
    null,
    {
      versionName: "1.2.3",
      versionCode: 123,
      apkUrl: "https://downloads.example.test/mobile.apk",
      apkSizeBytes: 1234,
      apkSha256: "a".repeat(64),
      certificateSha256: "b".repeat(64),
      publishedAt: "2026-01-01T00:00:00Z",
      releaseUrl: "https://downloads.example.test/1.2.3",
    },
  ],
  "Mobile.androidReleaseVersions": [["1.2.3"]],
  "Mobile.androidRelease": [null],
  "Mobile.manifest": [
    {
      body: "--sample\r\n",
      headers: [
        ["content-type", "multipart/mixed; boundary=sample"],
        ["expo-protocol-version", "1"],
      ],
    },
  ],
  "Mobile.publish": [
    { result: "published", invalidated: [] },
    { result: "already-published", invalidated: [] },
  ],
  "AnalyticsWarehouse.dotyposCustomers": [
    { results: [], next_cursor: null },
    {
      results: [
        {
          id: "1001",
          firstName: "Synthetic",
          lastName: "Customer",
          companyName: null,
          email: null,
          phone: null,
          addressLine1: null,
          addressLine2: null,
          city: "Prague",
          zip: null,
          country: "CZ",
          birthday: null,
          _discountGroupId: null,
          points: "0",
          tags: ["member"],
          created: "2026-01-02T03:04:05.000006Z",
          versionDate: "2026-01-03T03:04:05.000006Z",
          deleted: false,
        },
      ],
      next_cursor: "synthetic-cursor",
    },
  ],
  "Gallery.images": [
    [],
    [
      {
        public_id: "workspace/synthetic-gallery",
        secure_url: "https://images.example.test/gallery.jpg",
        url: "https://images.example.test/gallery.jpg",
        width: 1200,
        height: 800,
        format: "jpg",
        resource_type: "image",
        version: 1234,
        created_at: "2026-06-10T00:00:00Z",
        context: { custom: { "caption-cs-CZ": "Galerie" } },
      },
    ],
  ],
  "WebMcp.prepareQuote": [
    {
      _tag: "Quoted",
      quote: {
        family: "cowork",
        total: { amount: 0, currency: "CZK" },
        regular_price: { amount: 290, currency: "CZK" },
        discount: { amount: 0, currency: "CZK" },
        quoted_at: "2026-06-10T08:00:00Z",
        note: "Synthetic quote note",
        reservation_url:
          "https://workspace.example.test/reservation?pass=synthetic",
        advertised_price_token: "synthetic.iv.ciphertext.tag",
      },
    },
    {
      _tag: "Refused",
      error: {
        code: "invalid_input",
        field: "date",
        message: "Synthetic refusal",
      },
    },
  ],
  "Checkout.reissuePayState": [
    {
      result: {
        payUrl: "/cs-CZ/checkout/pay?payState=fresh.iv.ciphertext.tag",
      },
      invalidated: [],
    },
  ],
  "Checkout.openPayState": [openPayStateSample],
  "ReservationAccess.state": [
    { state: "invalid_link" },
    { state: "pass-purchase" },
    {
      state: "unavailable",
      reason: "lookup-failed",
      viewer: "invitee",
      teamTable: {},
    },
    {
      state: "available",
      code: "synthetic-code",
      accessStartsAt: "2026-06-10T09:00:00Z",
      accessEndsAt: "2026-06-11T20:00:00Z",
      accessDays: { from: "2026-06-10", through: "2026-06-11" },
      teamTable: { name: "Fixture table" },
      viewer: "invitee",
      bookedBy: { name: null },
    },
  ],
  "ReservationAccess.unlimitedState": [
    { state: "sign-in" },
    { state: "not-found" },
    {
      state: "before-start",
      tier: "open-space",
      validFrom: "2026-06-10",
      validUntil: "2026-07-10",
    },
    {
      state: "ended",
      tier: "reserved-desk",
      validFrom: "2026-05-10",
      validUntil: "2026-06-10",
      renewalOrderId: "72823c14-d2de-4a19-94ec-8b70ad590242",
    },
    {
      state: "retry",
      tier: "reserved-desk-workstation",
      validFrom: "2026-06-10",
      validUntil: "2026-07-10",
      date: "2026-06-11",
      day: 2,
      totalDays: 30,
      continuesTomorrow: true,
    },
    {
      state: "available",
      tier: "reserved-desk",
      validFrom: "2026-06-10",
      validUntil: "2026-07-10",
      date: "2026-06-11",
      day: 2,
      totalDays: 30,
      continuesTomorrow: true,
      code: "synthetic-code",
      endsAt: "2026-06-11T20:00:00Z",
      deskLabel: "Fixture desk",
    },
  ],
  "ReservationInvoice.state": ["create", "issued", "cancelled", "unavailable"],
  "ReservationInvoice.manage": [
    { status: "created", delivered: true },
    { status: "already-issued", delivered: false },
    { status: "resent" },
  ],
  "Contact.submit": [undefined],
  "ReservationPricing.advertisedPrices": [
    [
      {
        kind: "cowork",
        advertisedPriceToken: crypto.randomUUID(),
        quote: { coffee: false },
        summary: { sections: [] },
      },
      null,
    ],
  ],
  "ReservationPricing.advertisement": [
    { quote: clearPriceQuote, complete: true },
  ],
  "ReservationPricing.previewCode": [
    {
      quote: {
        ...clearPriceQuote,
        discounts: [previewApplication],
        discountedSubtotal: previewApplication.subtotalAfter,
        totalDiscount: previewApplication.amount,
      },
      application: previewApplication,
    },
    null,
  ],
  "ReservationAvailability.query": [
    {
      ...dynamicRange,
      date: dynamicDate,
      unavailableDates: [],
      reservedDeskWorkstationRequiredDates: [],
      unavailableCoworkTiers: [],
      meetingRoomUnavailable: false,
      officeUnavailable: false,
      unavailableMonitorOptions: [],
      notices: [],
    },
  ],
  "ReservationAvailability.meetingStartTimes": [
    {
      date: dynamicDate,
      duration: "hour:1",
      startTimes: [
        {
          startDateTime: "2026-06-10T09:00",
          startsAt: "2026-06-10T07:00:00Z",
          endsAt: "2026-06-10T08:00:00Z",
          earlySetupAvailable: true,
        },
      ],
      unavailableStartTimes: [],
    },
  ],
  "ReservationAvailability.tableSlots": [
    {
      date: dynamicDate,
      seats: 4,
      slotMinutes: 15,
      usableFrom: "00:00",
      usableUntil: "17:00",
      availableStarts: ["09:00"],
      availableEndsByStart: [{ startTime: "09:00", endTimes: ["10:00"] }],
    },
  ],
  "ReservationAvailability.meetingDates": [
    {
      ...dynamicRange,
      unavailableDates: [],
      durations: [{ duration: "hour:1", unavailableDates: [] }],
    },
  ],
  "ReservationPricing.calendarSales": [
    { complete: true, sales: [calendarSale] },
  ],
  "ReservationPricing.calendarDefinitions": [
    { complete: true, definitions: [calendarDefinition] },
  ],
  "ReservationPricing.calendarDiscounts": [
    {
      complete: true,
      sales: [
        {
          sale: calendarSale,
          definition: calendarDefinition,
        },
      ],
    },
  ],
  "ReservationAvailability.tables": [
    [
      {
        id: "table-a",
        _cloudId: "cloud-a",
        name: "Cowork A",
        seats: "4",
        enabled: true,
      },
    ],
  ],
  "ReservationAvailability.officeSeatCapacity": [12],
  "ReservationAvailability.faqOccupancy": [
    { averageReservationsPerDay: 7.5, coworkSeatCapacity: 24 },
  ],
  "ReservationAvailability.activeReservations": [
    [
      {
        id: "reservation-a",
        status: "CONFIRMED",
        _tableId: "table-a",
        startDate: "2026-06-10T09:00:00Z",
        endDate: "2026-06-10T11:00:00Z",
        seats: "1",
        unlimitedPassDay: true,
      },
    ],
  ],
  "ReservationAvailability.calendarLimitations": [
    [
      { _tag: "FullyOccupied", date: "2026-06-10", sourceEventId: "holiday" },
      {
        _tag: "PartiallyOccupied",
        date: "2026-06-11",
        startsAt: "09:00",
        endsAt: "11:00",
        sourceEventId: "maintenance",
        summary: "Maintenance",
      },
    ],
  ],
  [streamTag]: [],
  "EdgeGateway.forward": [
    {
      status: 200,
      headers: [
        [
          "set-cookie",
          "__Secure-better-auth.session_token=synthetic; Secure; SameSite=Lax",
        ],
        [
          "set-cookie",
          "__Host-example=synthetic; Secure; SameSite=Lax; Path=/",
        ],
      ],
      body: new TextEncoder().encode("{}"),
    },
  ],
  "Capabilities.exchange": [capabilityCookie],
  "EmailPreferences.openPreferences": [
    { accessToken: "synthetic-management-access-token" },
  ],
  "EmailPreferences.unsubscribeOneClick": ["withdrawn", "unchanged"],
  "ReservationInvitees.add": [
    {
      result: { status: "added", added: 2 },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    { result: { status: "refused", reason: "capacity" }, invalidated: [] },
  ],
  "ReservationInvitees.resend": [
    {
      result: { status: "sent", resendAvailableAt: "2026-09-10T08:05:00Z" },
      invalidated: [workspaceCacheTags.reservationRecords],
    },
    {
      result: { status: "cooldown", retryAt: "2026-09-10T08:05:00Z" },
      invalidated: [],
    },
  ],
  "Checkout.paymentReturnDestination": [
    { destination: "/reservation/status?order=synthetic-order" },
    {},
  ],
};

const getCallSample = (tag: string) => {
  switch (tag) {
    case "Checkout.submitReservation":
      return {
        request: {
          ...paymentContext,
          payStateToken: preparedPayState.payStateToken,
          legalConsent: true,
          method: "card",
        },
        rejected: new PayStateRejected(),
      };
    case "Checkout.continueReservationPayment":
      return {
        request: {
          ...paymentContext,
          orderId: preparedPayState.orderId,
          method: "qr",
        },
        rejected: new PayStateRejected(),
      };
    case "Checkout.preparePaymentRetry":
      return {
        request: {
          orderId: preparedPayState.orderId,
          mockPayments: true,
        },
        rejected: new PayStateRejected(),
      };
    case "Checkout.authorizeMockPayment":
      return {
        request: { paymentId: "mock-session", token: "synthetic-token" },
        rejected: new MockPaymentUnavailable(),
      };
    case "Checkout.decideMockPayment":
      return {
        request: {
          paymentId: "mock-session",
          token: "synthetic-token",
          decision: "approved",
        },
        rejected: new MockPaymentUnavailable(),
      };
    case "Checkout.processMockPaymentWebhook":
      return {
        request: {
          notification: {
            paymentId: "mock-session",
            token: "synthetic-token",
            eventId: "mock-event",
          },
        },
        rejected: new MockPaymentWebhookRefused({
          failure: "verification_mismatch",
          eventId: "mock-event",
          orderId: "mock-session",
          analytics: [],
        }),
      };
    case "EmailWebhooks.receiveResend":
    case "EmailWebhooks.receivePostHog":
      return {
        request: {
          body: "{}",
          id: "synthetic-id",
          timestamp: "123",
          signature: "synthetic-signature",
        },
        rejected: new EmailWebhookRefused({
          status: 401,
          code: "verification_failed",
        }),
      };
    case "Checkout.processNexiWebhook":
      return {
        request: {
          notification: {
            eventId: "synthetic-event",
            securityToken: "synthetic-token",
            operation: {
              orderId: "synthetic-provider-order",
              operationType: "CAPTURE",
              operationResult: "EXECUTED",
              operationAmount: "35000",
              operationCurrency: "CZK",
              additionalData: null,
              warnings: [],
              finalised: true,
            },
          },
        },
        rejected: new NexiWebhookRefused({
          failure: "late_payment_recovery_failed",
          eventId: "synthetic-event",
          orderId: "synthetic-provider-order",
          analytics: [],
        }),
      };
    case "Checkout.statusPage":
    case "Checkout.refreshReservationStatus":
      return {
        request: {
          orderId: preparedPayState.orderId,
          returnOutcome: "success",
          includeSupportContact: true,
          provider: "mock",
          ...(tag === "Checkout.statusPage" && { referralCode: "RFL12345" }),
        },
        rejected: new CheckoutStatusUnavailable(),
      };
    case "Checkout.reopenPaymentPage":
      return {
        request: { orderId: preparedPayState.orderId, mockPayments: true },
        rejected: new PayStateRejected(),
      };
    case "Checkout.preparePayState":
      return {
        request: preparePayStateRequest,
        rejected: new PayStateRejected(),
      };
    case "Checkout.applyDiscountCode":
      return {
        request: { ...checkoutDiscountRequest, submittedCode: "SYNTHETIC" },
        rejected: new PayStateRejected(),
      };
    case "Checkout.clearDiscountCode":
      return {
        request: checkoutDiscountRequest,
        rejected: new PayStateRejected(),
      };
    case "Checkout.reissuePayState":
    case "Checkout.openPayState":
      return {
        request: {
          payState: "synthetic.iv.ciphertext.tag",
          reservationKind: "cowork",
        },
        rejected: new PayStateRejected(),
      };
    case "ReservationAccess.state":
      return {
        request: { orderId: "reservation-1" },
        rejected: new ReservationAccessUnavailable(),
      };
    case "ReservationAccess.unlimitedState":
      return {
        request: { orderId: "72823c14-d2de-4a19-94ec-8b70ad590242" },
        rejected: new ReservationAccessUnavailable(),
      };
    case "Withdrawals.quote":
      return {
        request: { contract: { kind: "reservation", id: "reservation-1" } },
        rejected: new WithdrawalUnavailable(),
      };
    case "Withdrawals.record":
      return {
        request: {
          contract: { kind: "entry-pack", id: passOrderId },
          refundTermsKey: "fixture-terms",
          customerName: "Fixture Customer",
        },
        rejected: new WithdrawalUnavailable(),
      };
    case "Avatar.prepareUpload":
      return {
        request: {},
        rejected: new AvatarUnavailable({ reason: "withheld" }),
      };
    case "Avatar.commitUpload":
      return {
        request: { token: avatarToken },
        rejected: new AccountAccessRefused({
          reason: "link-required",
          linkReason: "deletion-requested",
        }),
      };
    case "Avatar.remove":
      return {
        request: {},
        rejected: new AvatarUnavailable({ reason: "namespace" }),
      };
    case "SavedCards.list":
      return {
        request: undefined,
        rejected: new AccountAccessRefused({
          reason: "link-required",
          linkReason: "not-found",
        }),
      };
    case "SavedCards.startEnrollment":
      return {
        request: { requestId: avatarToken },
        rejected: new SavedCardRefused({ code: "already_started" }),
      };
    case "SavedCards.startReplacement":
      return {
        request: { orderId: passOrderId, requestId: avatarToken },
        rejected: new SavedCardRefused({ code: "card_failed" }),
      };
    case "SavedCards.verifyReplacement":
      return {
        request: { orderId: "dhswap012345abcdef" },
        rejected: new SavedCardRefused({ code: "unavailable" }),
      };
    case "SavedCards.settleEnrollment":
      return {
        request: { orderId: "dhcard012345abcdef", exit: "cancel" },
        rejected: new AccountAccessRefused({ reason: "unauthenticated" }),
      };
    case "SavedCards.remove":
      return {
        request: { contractId: "dh000000000001" },
        rejected: new SavedCardRefused({ code: "enrollment_unresolved" }),
      };
    case "SavedCards.checkoutCards":
      return {
        request: { payState: "synthetic.iv.ciphertext.tag" },
        rejected: new PayStateRejected(),
      };
    case "Passes.coworkBookingPasses":
      return {
        request: {
          restored: { passId: passOrderId, reservationId: "restored-cowork" },
        },
        rejected: new PassesUnavailable(),
      };
    case "Passes.accountEntryPacks":
    case "Passes.accountUnlimitedPasses":
      return { request: {}, rejected: new PassesUnavailable() };
    case "Passes.unlimitedStartDates":
      return {
        request: {
          startsOn: "2026-06-10",
          predecessorOrderIds: [passOrderId],
        },
        rejected: new PassesUnavailable(),
      };
    case "Passes.resolveEntryPackGiftInvitation":
    case "Passes.entryPackGiftSignIn":
      return {
        request: { secret: "synthetic-gift-secret" },
        rejected: new PassesUnavailable(),
      };
    case "Passes.resendEntryPackInvitation":
      return {
        request: { orderId: passOrderId },
        rejected: new PassesUnavailable(),
      };
    case "Passes.cancelUnlimitedAutoRenewal":
      return {
        request: { orderId: passOrderId },
        rejected: new AccountAccessRefused({ reason: "unauthenticated" }),
      };
    case "PassesCheckout.readPage":
      return {
        request: {
          kind: "order-locale",
          product: "entry-pack",
          orderId: passOrderId,
        },
        rejected: new PassCheckoutRefused(),
      };
    case "PassesCheckout.beginEntryPack":
      return {
        request: {
          ...passCheckoutContext,
          orderId: passOrderId,
          locale: "cs-CZ",
          product: { kind: "entry-pack", tier: "open-space", size: 10 },
          buyerEmail: "synthetic-buyer",
          buyerProfile: {
            phoneRegion: "CZ",
            profile: { firstName: "Synthetic" },
          },
          handoffToken: "synthetic-handoff",
          rememberedReferralCode: "SYNTHETIC",
        },
        rejected: new PassCheckoutRefused(),
      };
    case "PassesCheckout.beginUnlimited":
      return {
        request: {
          ...passCheckoutContext,
          orderId: passOrderId,
          locale: "cs-CZ",
          selection: {
            startDate: "2026-06-10",
            tier: "open-space",
            coffee: true,
          },
          buyerEmail: "synthetic-buyer",
          holderEmail: "synthetic-holder",
          recipientName: "Synthetic Holder",
          autoRenew: true,
          supersedeOrderIds: [passOrderId],
        },
        rejected: new PassCheckoutRefused(),
      };
    case "PassesCheckout.reprice":
      return {
        request: {
          ...passCheckoutContext,
          orderId: passOrderId,
          productKind: "entry-pack",
          displayedPriceFingerprint: "a".repeat(64),
          submittedCode: "SYNTHETIC",
        },
        rejected: new PassCheckoutRefused(),
      };
    case "PassesCheckout.pay":
      return {
        request: {
          ...passCheckoutContext,
          provider: "mock",
          orderId: passOrderId,
          productKind: "unlimited",
          accepted: true,
          acceptedDocuments: [
            { key: "terms-and-conditions", hash: "c".repeat(64) },
            { key: "operating-rules", hash: "c".repeat(64) },
          ],
          unlimitedEarlyStartAccepted: true,
          priorPaymentAttemptId: webhookAttempt.id,
          billing: { purpose: "personal", invoice: "none" },
          displayedPriceFingerprint: "a".repeat(64),
          renewalAuthorization: {
            amount: passMoney(450_000),
            nextRenewalOn: "2026-07-10",
            termsHash: "b".repeat(64),
          },
        },
        rejected: new PassCheckoutRefused(),
      };
    case "PassesCheckout.refreshPurchaseStatus":
      return {
        request: { orderId: passOrderId, viewer: "site", provider: "nexi" },
        rejected: new PassCheckoutRefused(),
      };
    case "Legal.marketingPreferences":
      return {
        request: { management: marketingManagement },
        rejected: new LegalUnavailable(),
      };
    case "Legal.saveMarketingPreferences":
      return {
        request: {
          management: { session: marketingManagement.session },
          source: "link",
          context: "synthetic-context",
          granted: true,
          locale: "cs-CZ",
          documentHash: "synthetic-marketing-document",
        },
        rejected: new LegalUnavailable(),
      };
    case "Legal.confirmMarketingManagement":
    case "Legal.clearMarketingManagement":
      return {
        request: {
          management: { pending: marketingManagement.pending },
          context: "synthetic-context",
        },
        rejected: new LegalUnavailable(),
      };
    case "Legal.analyticsPreference":
      return { request: {}, rejected: new LegalUnavailable() };
    case "Legal.saveAnalyticsPreference":
      return {
        request: {
          granted: false,
          locale: "en-US",
          documentHash: "synthetic-privacy-notice",
        },
        rejected: new LegalUnavailable(),
      };
    case "Legal.recordDeviceAnalyticsConsent":
      return {
        request: {
          occasion: "hydration",
          choice: {
            decision: "grant",
            locale: "cs-CZ",
            decidedAt: analyticsGrantedAt,
            documentHash: "synthetic-privacy-notice",
          },
        },
        rejected: new LegalUnavailable(),
      };
    case "Legal.resolveSilentAnalyticsGrant":
      return {
        request: {
          deviceHoldsConsentCookie: false,
          privacyNoticeVersions: { "cs-CZ": "synthetic-privacy-notice" },
        },
        rejected: new LegalUnavailable(),
      };
    case "Account.updateProfile":
      return {
        request: {
          phoneRegion: "CZ",
          profile: syntheticProfile,
        },
        rejected: new AccountAccessRefused({
          reason: "link-required",
          linkReason: "deletion-requested",
        }),
      };
    case "Account.completeProfile":
      return {
        request: {
          phoneRegion: "CZ",
          profile: { ...syntheticProfile, referralCode: "SYNTHETIC-REF" },
          rememberedReferralCode: "SYNTHETIC-REF",
        },
        rejected: new AccountAccessRefused({
          reason: "unavailable",
          code: "dotypos.customer-lookup",
        }),
      };
    case "Account.updateLocalePreference":
      return {
        request: { locale: "cs-CZ" },
        rejected: new AccountAccessRefused({ reason: "unauthenticated" }),
      };
    case "Account.lookupAresBusiness":
      return {
        request: { ico: "27074358" },
        rejected: new AccountAccessRefused({ reason: "unverified-email" }),
      };
    case "Account.deleteAccount":
      return {
        request: undefined,
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case "Account.customerLink":
    case "Account.isSignedIn":
    case "Account.savedLocalePreference":
    case agentSessionTag:
      return {
        request: undefined,
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case agentConsentTag:
      return {
        request: {
          clientId: "https://agent.example/client.json",
          administration: true,
        },
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case "Account.reservationCheckout":
      return {
        request: { kind: "table" },
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case "Account.page":
      return {
        request: { referralCode: "INVITE" },
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case "Account.storedProfile":
      return {
        request: undefined,
        rejected: new AccountAccessRefused({ reason: "unavailable" }),
      };
    case "AccountDataExport.availability":
    case "AccountDataExport.snapshot":
      return {
        request: undefined,
        rejected: new AccountDataExportUnavailable(),
      };
    case "CustomerInvoices.list":
      return {
        request: undefined,
        rejected: new CustomerInvoicesUnavailable({
          reason: "unauthenticated",
        }),
      };
    case "CustomerInvoices.invoice":
    case "CustomerInvoices.correctiveDocument":
      return {
        request: { invoiceId: "synthetic-invoice" },
        rejected: new CustomerInvoicesUnavailable({
          reason: "link-required",
          linkReason: "deletion-requested",
        }),
      };
    case "CustomerInvoices.partialCreditDocument":
      return {
        request: {
          invoiceId: "synthetic-invoice",
          creditNoteId: "01960000-0000-7000-8000-000000000002",
        },
        rejected: new CustomerInvoicesUnavailable({
          reason: "link-required",
          linkReason: "deletion-requested",
        }),
      };
    case "Referrals.accountSummary":
      return {
        request: {
          accountId: "synthetic-account",
          dotyposCustomerId: "synthetic-customer",
        },
        rejected: new ReferralsUnavailable(),
      };
    case "Referrals.acknowledgeSignupNotice":
      return {
        request: {},
        rejected: new ReferralNoticeAccessRefused({ reason: "profile-error" }),
      };
    case "ReservationInvoice.state":
      return {
        request: { orderId: "reservation-1" },
        rejected: new ReservationInvoiceUnavailable(),
      };
    case "ReservationInvoice.manage":
      return {
        request: {
          operation: "create",
          orderId: "reservation-1",
          address: {
            line1: "Fixture street 1",
            city: "Fixture city",
            postalCode: "11000",
            country: "CZ",
          },
        },
        rejected: new ReservationInvoiceUnavailable(),
      };
    case "Contact.submit":
      return {
        request: {
          name: "Fixture Customer",
          email: "fixture-recipient",
          phone: "+420600000000",
          message: "Fixture contact message",
        },
        rejected: new ContactSubmissionUnavailable(),
      };
    case "ReservationAvailability.query":
    case "ReservationAvailability.meetingStartTimes":
    case "ReservationAvailability.tableSlots":
    case "ReservationAvailability.meetingDates":
      return {
        request: dynamicRequests[tag],
        rejected: new ReservationAvailabilityUnavailable(),
      };
    case "EdgeGateway.forward":
      return {
        request: gatewayRequest,
        rejected: new GatewaySurfaceRejected(),
      };
    case "Capabilities.exchange":
      return {
        request: capabilityRequest,
        rejected: new CapabilityExchangeRejected(),
      };
    case "ReservationPricing.advertisedPrices":
      return {
        request: {
          requests: [
            {
              locale: "en-US",
              reservation: {
                kind: "cowork",
                details: {
                  kind: "cowork",
                  entryTier: "open-space",
                  coffee: false,
                  date: "2026-06-11",
                },
              },
            },
            {
              locale: "cs-CZ",
              reservation: {
                kind: "table",
                details: { kind: "table", seats: 4 },
              },
            },
          ],
        },
        rejected: new ReservationPricingUnavailable(),
      };
    case "ReservationPricing.advertisement":
      return {
        request: advertisementRequest,
        rejected: new ReservationPricingUnavailable(),
      };
    case "ReservationPricing.previewCode":
      return {
        request: promotionPreviewRequest,
        rejected: new ReservationPricingUnavailable(),
      };
    case "ReservationPricing.calendarDefinitions":
      return {
        request: { ids: [calendarDefinition.id] },
        rejected: new ReservationPricingUnavailable(),
      };
    case "ReservationPricing.calendarSales":
    case "ReservationPricing.calendarDiscounts":
      return {
        request: calendarDiscountRequest,
        rejected: new ReservationPricingUnavailable(),
      };
    case "AdminEmails.authorizeImageUpload":
      return {
        request: undefined,
        rejected: new AdminEmailImageUploadUnavailable(),
      };
    case "AdminDiscounts.dashboard":
    case "AdminDiscounts.codesPage":
    case "AdminDiscounts.salesPage":
    case "AdminDiscounts.vouchersPage":
      return { request: {}, rejected: new AdminDiscountsUnavailable() };
    case "AdminDiscounts.getCode":
      return {
        request: { codeId: "code-synthetic" },
        rejected: new AdminDiscountsUnavailable(),
      };
    case "AdminDiscounts.getVoucher":
      return {
        request: { voucherId: "voucher-synthetic" },
        rejected: new AdminDiscountsUnavailable(),
      };
    case "AdminDiscounts.customerCodeCreation":
    case "AdminDiscounts.customerVoucherCreation":
    case "AdminDiscounts.customerSections":
      return {
        request: { customerId: "customer-synthetic" },
        rejected: new AdminDiscountsUnavailable(),
      };
    case "AdminDiscounts.mutate":
      return {
        request: {
          mutation: {
            kind: "create-discount",
            discount: {
              labels: adminDiscountLabels,
              adjustment: { kind: "percentage", basisPoints: 1500 },
              products: [
                { kind: "cowork", tier: "open-space" },
                { kind: "entry-pack", tier: "reserved-desk", size: 10 },
              ],
            },
          },
        },
        rejected: new AdminDiscountMutationRefused({
          kind: "conflict",
          code: "discount-referenced",
          message: "The discount is still referenced.",
        }),
      };
    case "AdminPasses.listPasses":
      return {
        request: {
          product: "unlimited",
          tier: "reserved-desk",
          status: "scheduled",
          source: "gift",
          query: "synthetic",
          page: 2,
        },
        rejected: new AdminPassesUnavailable(),
      };
    case "AdminPasses.getPass":
      return {
        request: { passId: adminPassId },
        rejected: new AdminPassesUnavailable(),
      };
    case "AdminPasses.listCustomerPasses":
      return {
        request: { customerId: "customer-synthetic" },
        rejected: new AdminPassesUnavailable(),
      };
    case "AdminPasses.listReservationPassLinks":
      return {
        request: { reservationIds: ["reservation-synthetic"] },
        rejected: new AdminPassesUnavailable(),
      };
    case "AdminPasses.changePass":
      return {
        request: {
          locale: "cs-CZ",
          requestId: "00000000-0000-4000-8000-000000000004",
          reason: "Synthetic reassignment",
          change: {
            _tag: "reassign",
            email: adminEmail,
            recipientName: "Synthetic Holder",
            passId: adminPassId,
            expectedHolderAccountId: "account-synthetic",
            expectedHolderVersion: 2,
          },
        },
        rejected: new AdminPassChangeRefused({ reason: "refund-limit" }),
      };
    case "AdminPasses.getAvailability":
    case "AdminPasses.listHeldChanges":
    case "AdminPasses.listUnreleased":
    case "AdminPasses.listHeldWithdrawals":
      return { request: undefined, rejected: new AdminPassesUnavailable() };
    case "AdminPasses.retryWithdrawal":
      return {
        request: { passId: adminPassId },
        rejected: new AdminPassWithdrawalNotFound(),
      };
    case "AdminEmails.listLibrary":
      return { request: undefined, rejected: new AdminEmailsUnavailable() };
    case "AdminEmails.getReusableEmail":
      return {
        request: { emailId: reusableEmailId, locale: "cs-CZ" },
        rejected: new AdminEmailsUnavailable(),
      };
    case "AdminEmails.createReusableEmail":
      return {
        request: { title: "Synthetic newsletter" },
        rejected: new AdminEmailsUnavailable(),
      };
    case "AdminEmails.writeReusableEmail":
      return {
        request: {
          emailId: reusableEmailId,
          draft: reusableEmailDraft,
          publish: true,
        },
        rejected: new AdminEmailNotFound(),
      };
    case "AdminEmails.previewDraft":
      return {
        request: {
          draft: reusableEmailDraft,
          locale: "en-US",
          values: {
            customer: { _tag: "Resolved", value: { firstName: "Synthetic" } },
            discount: { _tag: "Fallback", text: "Synthetic fallback" },
          },
          omittedFields: ["customer.lastName"],
        },
        rejected: new AdminEmailsUnavailable(),
      };
    case "AdminCampaigns.listPublishedEmails":
    case "AdminCampaigns.listDiscountGroups":
      return { request: undefined, rejected: new AdminCampaignsUnavailable() };
    case "AdminCampaigns.runOperation":
      return {
        request: {
          operation: "getCampaign",
          input: { campaignId: reusableEmailId },
        },
        rejected: new AdminCampaignsUnavailable(),
      };
    case "AdminCustomers.listCustomers":
      return {
        request: {
          direction: "asc",
          from: "2026-09-01",
          to: "2026-09-30",
          marketingConsent: "withdrawn",
          page: 2,
          sort: "reservations",
        },
        rejected: new AdminCustomersUnavailable(),
      };
    case "AdminCustomers.searchCustomers":
      return {
        request: { query: "synthetic" },
        rejected: new AdminCustomersUnavailable(),
      };
    case "AdminCustomers.getCustomer":
    case "AdminCustomers.getCustomerActivity":
    case "AdminCustomers.getCustomerReservationActivity":
      return {
        request: { customerId: "customer-synthetic" },
        rejected: new AdminCustomersUnavailable(),
      };
    case "AdminCustomers.listCustomerReservations":
      return {
        request: { customerId: "customer-synthetic", page: 2 },
        rejected: new AdminCustomersUnavailable(),
      };
    case "AdminCustomers.exportCustomers":
      return {
        request: { sort: "activity", marketingConsent: "active" },
        rejected: new AdminCustomerExportUnavailable(),
      };
    case "AdminReservations.getOverview":
    case "AdminReservations.getReservationOverview":
    case "AdminReservations.countReservationsNeedingAttention":
    case "AdminReservations.countReservationsNeedingRefund":
    case "AdminReservations.getReservationActivity":
      return {
        request: undefined,
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.listReservations":
      return {
        request: {
          customerId: "customer-synthetic",
          date: "2026-09-10",
          direction: "desc",
          from: "2026-09-01",
          sort: "date",
          status: "needs_attention",
          to: "2026-09-30",
          type: "meeting-room",
          includePassDays: true,
          page: 2,
        },
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.exportReservations":
      return {
        request: { sort: "created", status: "needs_refund", type: "cowork" },
        rejected: new AdminReservationExportUnavailable(),
      };
    case "AdminReservations.getReservation":
    case "AdminReservations.getReservationProduct":
      return {
        request: { reservationId: "synthetic-reservation" },
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.findReservationId":
      return {
        request: { identifier: "synthetic" },
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.listBookings":
      return {
        request: {
          date: "2026-09-10",
          direction: "asc",
          page: 2,
          sort: "status",
        },
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.getBooking":
    case "AdminReservations.getBookingBreadcrumb":
      return {
        request: { bookingId: "booking-synthetic" },
        rejected: new AdminReservationsUnavailable(),
      };
    case "AdminReservations.cancelReservation":
      return {
        request: {
          reservationId: "synthetic-reservation",
          sendCancellationEmail: true,
          confirmedConsequences: { invoice: true, customerNotice: false },
        },
        rejected: new AdminReservationMutationRefused({
          code: "not_cancellable",
          reason: "pending_payment",
        }),
      };
    case "AdminReservations.restoreReservation":
      return {
        request: {
          reservationId: "synthetic-reservation",
          acknowledgeRefundedPayment: false,
          sendRestorationEmail: true,
        },
        rejected: new AdminReservationMutationRefused({
          code: "not_restorable",
          reason: "refund_acknowledgement_required",
          refundedPayment: { amount: adminMoney, coverage: "full" },
        }),
      };
    case "AdminReservations.settleWithdrawal":
      return {
        request: { reservationId: "synthetic-reservation" },
        rejected: new AdminReservationWithdrawalNotFound(),
      };
    case "AdminReservations.mutateAccess":
      return {
        request: {
          reservationId: "synthetic-reservation",
          mutation: {
            kind: "confirm-provider-credential-removed",
            providerCredentialRemoved: true,
          },
        },
        rejected: new AdminReservationAccessRefused({
          reason: "recovery_failed",
        }),
      };
    case "AdminInvoices.listInvoices":
      return {
        request: { sort: "issuedAt", direction: "desc", page: 2 },
        rejected: new AdminInvoicesUnavailable(),
      };
    case "AdminInvoices.getInvoice":
    case "AdminInvoices.getInvoiceCorrectiveDocumentPdf":
    case "AdminInvoices.resendInvoice":
      return {
        request: { invoiceId: adminInvoiceId },
        rejected: new AdminInvoiceNotFound(),
      };
    case "AdminInvoices.getInvoicePartialCreditPdf":
      return {
        request: {
          invoiceId: adminInvoiceId,
          creditNoteId: "01960000-0000-7000-8000-000000000002",
        },
        rejected: new AdminInvoiceNotFound(),
      };
    case "AdminInvoices.creditInvoice":
      return {
        request: {
          invoiceId: adminInvoiceId,
          amount: "250.00",
          confirmedCustomerNotice: true,
          requestId: "01960000-0000-7000-8000-000000000003",
        },
        rejected: new AdminInvoiceNotFound(),
      };
    case "AdminInvoices.getInvoicePdf":
      return {
        request: { invoiceId: adminInvoiceId },
        rejected: new AdminInvoicesUnavailable(),
      };
    case "AdminInvoices.getInvoicePreviewPdf":
      return {
        request: { previewId: adminInvoiceReplacementId },
        rejected: new AdminInvoiceNotFound(),
      };
    case "AdminInvoices.getInvoiceCreationDefaults":
      return {
        request: undefined,
        rejected: new AdminInvoicesUnavailable(),
      };
    case "AdminInvoices.previewInvoice":
      return {
        request: adminInvoiceCreateInput,
        rejected: new AdminInvoiceCustomerRejected({
          reason: "customer-deleted",
          message: "The customer was deleted.",
        }),
      };
    case "AdminInvoices.getInvoiceBreadcrumb":
      return {
        request: { invoiceId: adminInvoiceId },
        rejected: new AdminInvoicesUnavailable(),
      };
    case "AdminInvoices.createInvoice":
      return {
        request: {
          ...adminInvoiceCreateInput,
          customer: {
            kind: "new",
            details: {
              kind: "business",
              email: adminEmail,
              phone: "+420000000000",
              address: { ...adminInvoiceAddress, line2: "Floor 2" },
              companyName: "Synthetic Company s.r.o.",
              companyId: "00000000",
              vatId: "CZ00000000",
              firstName: "Synthetic",
              lastName: "Contact",
            },
          },
          payment: { status: "paid", date: "2026-09-10" },
        },
        rejected: new AdminInvoiceCustomerRejected({
          reason: "customer-email-ambiguous",
          message: "Synthetic rejection",
        }),
      };
    case "AdminInvoices.searchInvoiceCustomers":
      return {
        request: { query: "synthetic" },
        rejected: new AdminInvoicesUnavailable(),
      };
    case "AdminInvoices.previewInvoiceCancellation":
      return {
        request: { invoiceId: adminInvoiceId },
        rejected: new AdminInvoiceCancellationRejected({
          code: "document_unavailable",
          message: "Synthetic rejection",
        }),
      };
    case "AdminInvoices.cancelInvoice":
      return {
        request: {
          invoiceId: adminInvoiceId,
          confirmedCustomerNotice: true,
          reservation: { sendCancellationEmail: false },
        },
        rejected: new AdminInvoiceReservationCancellationRejected({
          code: "not_cancellable",
          reason: "pending_payment",
          message: "Synthetic rejection",
        }),
      };
    case "AdminInvoices.archiveInvoice":
      return {
        request: { invoiceId: adminInvoiceId },
        rejected: new AdminInvoiceArchiveRejected({
          code: "not_cancelled",
          message: "Synthetic rejection",
        }),
      };
    case "AdminInvoices.markInvoicePaid":
      return {
        request: { invoiceId: adminInvoiceId, paidOn: "2026-09-12" },
        rejected: new AdminInvoicePaymentRejected({
          code: "already_paid",
          message: "Synthetic rejection",
        }),
      };
    case "AdminPayments.listOrders":
      return {
        request: {
          fromTime: "2026-09-01T00:00:00.000Z",
          toTime: "2026-09-30T00:00:00.000Z",
          maxRecords: 50,
        },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.loadOrder":
      return {
        request: { orderId: "synthetic-order" },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.listOperations":
      return {
        request: {
          fromTime: "2026-09-01T00:00:00.000Z",
          maxRecords: 100,
          channel: "synthetic-channel",
          operationType: "AUTHORIZATION",
        },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.loadOperation":
      return {
        request: { operationId: "synthetic-operation" },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.listFioOrderMovements":
      return {
        request: { orderId: "synthetic-reservation" },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.listFioSettlementQueue":
      return {
        request: { kind: "unmatched", beforeId: fioSettlementId },
        rejected: new AdminPaymentsUnavailable(),
      };
    case "AdminPayments.recordFioManualRefund":
      return {
        request: { settlementId: fioSettlementId },
        rejected: new FioRefundUnavailable(),
      };
    case "AdminAccess.listAdministrators":
      return {
        request: undefined,
        rejected: new AdministratorRosterUnavailable(),
      };
    case "AdminAccess.currentAccess":
      return {
        request: undefined,
        rejected: new AdministrationAccessUnavailable(),
      };
    case "AdminAccess.grantAdministrator":
      return {
        request: { email: adminEmail },
        rejected: new AdministratorAccountNotFound(),
      };
    case "AdminAccess.revokeAdministrator":
      return {
        request: { accountId: adminAccountId },
        rejected: new AdministratorSelfRevocation(),
      };
    case "AdminAccess.createStandaloneAccessCode":
      return {
        request: {
          attemptId: accessAttemptId,
          name: "Synthetic guest",
          startsAt: "2026-09-10T10:00",
          endsAt: "2026-09-10T12:00",
        },
        rejected: new StandaloneAccessCodeUnavailable(),
      };
    case "AdminCli.describeApproval":
      return {
        request: { code: cliCode },
        rejected: new AdminCliUnavailable(),
      };
    case "AdminCli.approveAuthentication":
      return {
        request: {
          code: cliCode,
          sessionLifetime: { _tag: "Duration", amount: 30, unit: "days" },
        },
        rejected: new CliApprovalUnavailable({ message: "Request expired" }),
      };
    case "AdminCli.listSessions":
      return { request: undefined, rejected: new AdminCliUnavailable() };
    case "AdminCli.revokeSession":
      return {
        request: { sessionId: cliSessionId },
        rejected: new AdminCliUnavailable(),
      };
    case "AdminCli.renameSession":
      return {
        request: { sessionId: cliSessionId, clientName: "Renamed laptop" },
        rejected: new AdminCliUnavailable(),
      };
    case "Mobile.latestAndroidRelease":
    case "Mobile.androidReleaseVersions":
      return { request: undefined, rejected: new MobileUnavailable() };
    case "Mobile.androidRelease":
      return {
        request: { versionName: "1.2.3" },
        rejected: new MobileUnavailable(),
      };
    case "Mobile.manifest":
      return {
        request: {
          headers: {
            "expo-protocol-version": "1",
            "expo-expect-signature": "",
          },
          platform: "android",
          runtimeVersion: "runtime-sample",
        },
        rejected: new MobileUpdateRejected({
          statusCode: 406,
          publicMessage: "Unsupported protocol",
        }),
      };
    case "Mobile.publish":
      return {
        request: { authorization: "Bearer synthetic-wire-only", body: "{}" },
        rejected: new MobileUpdateRejected({
          statusCode: 409,
          publicMessage: "Conflicting publication",
        }),
      };
    case "AnalyticsWarehouse.dotyposCustomers":
      return {
        request: {
          authorization: Redacted.make("Bearer synthetic-wire-only"),
          since: "2026-01-01T00:00:00.000Z",
          cursor: "synthetic-cursor",
        },
        rejected: new DotyposCustomerExportBudgetSpent({
          retryAfterSeconds: 42,
        }),
      };
    case "Gallery.images":
      return {
        request: {
          expression: [["gallery", "!landing-carousel"], ["Workspace gallery"]],
          options: {
            maxResults: 80,
            sortBy: "created_at",
            sortDirection: "desc",
          },
        },
        rejected: new GalleryUnavailable(),
      };
    case "WebMcp.prepareQuote":
      return {
        request: {
          input: { family: "cowork", date: "2026-06-11", pass_id: "pass" },
        },
        rejected: new WebMcpCustomerUnauthorized(),
      };
    case "ReservationAvailability.tables":
    case "ReservationAvailability.officeSeatCapacity":
    case "ReservationAvailability.faqOccupancy":
      return {
        request: undefined,
        rejected: new ReservationAvailabilityUnavailable(),
      };
    case "ReservationAvailability.activeReservations":
      return {
        request: activeReservationsRequest,
        rejected: new ReservationAvailabilityUnavailable(),
      };
    case "ReservationAvailability.calendarLimitations":
      return {
        request: limitationsRequest,
        rejected: new ReservationAvailabilityUnavailable(),
      };
    case "ReservationInvitees.add":
      return {
        request: {
          orderId: "synthetic-order",
          emails: [
            ["invitee", "example.test"].join(String.fromCharCode(64)),
            ["guest", "example.test"].join(String.fromCharCode(64)),
          ],
        },
        rejected: new ReservationInvitationUnavailable(),
      };
    case "ReservationInvitees.resend":
      return {
        request: { orderId: "synthetic-order", inviteeId: "synthetic-invitee" },
        rejected: new ReservationInvitationUnavailable(),
      };
    case "Checkout.paymentReturnDestination":
      return {
        request: { orderId: "synthetic-order", passReturnTarget: "native-app" },
        rejected: new CheckoutStatusUnavailable(),
      };
    default:
      return {
        request: campaignRequest,
        rejected: new CampaignUnsubscribeRejected(),
      };
  }
};

type ExpectedExit =
  | {
      readonly _tag: "Success";
      readonly value: unknown;
    }
  | { readonly _tag: "Failure"; readonly error: string };

interface WireSample {
  readonly name: string;
  readonly tag: string;
  readonly kind: Parameters<typeof readBaseline>[1];
  readonly encoded: Uint8Array;
  readonly expected: unknown;
  readonly readCandidate: (bytes: Uint8Array) => unknown;
}

type BinaryEnvelope = Extract<
  typeof RpcMessage.EncodedSchema.Type,
  { readonly _tag: "Request" | "Chunk" | "Exit" }
>;

const binary = Schema.decodeUnknownSync(Schema.Uint8Array);

const getSamples = Effect.gen(function* () {
  const { makeUnsafe, codecFor } = yield* RpcSerialization.RpcSerialization;
  const candidateHeaders = Object.entries(yield* encodeCallerHeaders(caller));
  const candidateProtectedHeaders = Object.entries(
    yield* encodeCallerHeaders({ ...caller, cookie: protectedCookie })
  );
  const samples: WireSample[] = [];

  const encode = <S extends Schema.Top & { readonly EncodingServices: never }>(
    schema: S
  ) => Schema.encodeUnknownSync(codecFor(schema));

  const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S
  ) => Schema.decodeUnknownSync(codecFor(schema));

  const frame = (value: BinaryEnvelope) => binary(makeUnsafe().encode(value));

  for (const [tag, successes] of Object.entries(successValues)) {
    if (tag === streamTag || tag === agentSessionTag || tag === agentConsentTag)
      continue;
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC: ${tag}`);
    const protectedRead =
      tag === "Checkout.submitReservation" ||
      tag === "Checkout.continueReservationPayment" ||
      isProtectedRead(tag) ||
      tag.startsWith("ReservationInvitees.") ||
      tag === "ReservationInvoice.manage" ||
      tag === "Checkout.reopenPaymentPage" ||
      tag === "Checkout.refreshReservationStatus" ||
      tag === "Checkout.statusPage" ||
      tag === "Checkout.preparePaymentRetry";
    const expectedHeaders = protectedRead
      ? { ...baselineHeaders, cookie: protectedCookie }
      : baselineHeaders;

    const decodeFrame = (bytes: Uint8Array) => {
      const parser = makeUnsafe();
      const midpoint = Math.floor(bytes.length / 2);
      const frames = [
        ...parser.decode(bytes.subarray(0, midpoint)),
        ...parser.decode(bytes.subarray(midpoint)),
      ];
      expect(frames).toHaveLength(1);
      const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
        frames[0]
      );
      if (message._tag === "Request") {
        expect(
          Schema.decodeUnknownSync(CallerHeaders)(
            Headers.fromInput(message.headers)
          )
        ).toEqual({
          ...expectedHeaders,
          "x-deskohub-user-agent": Option.getOrThrow(caller.userAgent),
        });
        return {
          ...message,
          payload: decode(rpc.payloadSchema)(message.payload),
        };
      }
      if (message._tag !== "Exit") throw new Error("Expected an exit frame");
      const exit = decode(Rpc.exitSchema(rpc))(message.exit);
      return {
        _tag: message._tag,
        requestId: message.requestId,
        exit: Exit.isSuccess(exit)
          ? { _tag: "Success", value: exit.value }
          : {
              _tag: "Failure",
              error: Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag,
            },
      };
    };

    const add = (
      name: string,
      kind: Parameters<typeof readBaseline>[1],
      encoded: WireSample["encoded"],
      expected: WireSample["expected"],
      readCandidate: (bytes: Uint8Array) => unknown
    ) => {
      samples.push({
        name: `${tag}/${name}`,
        tag,
        kind,
        encoded,
        expected,
        readCandidate,
      });
    };
    const { request, rejected } = getCallSample(tag);
    const failures = {
      rejected,
      "invalid-caller": new InvalidCallerHeaders(),
    };
    const payloadBytes = binary(encode(rpc.payloadSchema)(request));
    add("payload", "request-payload", payloadBytes, request, (bytes) =>
      decode(rpc.payloadSchema)(bytes)
    );
    if (tag === "PassesCheckout.refreshPurchaseStatus") {
      const siteRequest = {
        orderId: passOrderId,
        viewer: "site",
        provider: "mock",
        includeRecordedWithdrawal: true,
      };
      add(
        "payload/recorded-withdrawal",
        "request-payload",
        binary(encode(rpc.payloadSchema)(siteRequest)),
        siteRequest,
        (bytes) => decode(rpc.payloadSchema)(bytes)
      );
    }
    const requestFrame = {
      _tag: "Request" as const,
      id: requestId,
      tag,
      headers: Object.entries(expectedHeaders),
      payload: request,
    };
    add(
      "request",
      "request-frame",
      frame({
        ...requestFrame,
        headers: protectedRead ? candidateProtectedHeaders : candidateHeaders,
        payload: payloadBytes,
      }),
      requestFrame,
      decodeFrame
    );

    const addExit = (
      name: string,
      exit: Exit.Exit<unknown, unknown>,
      expectedExit: ExpectedExit
    ) => {
      const envelope = { _tag: "Exit" as const, requestId };
      add(
        `exit/${name}`,
        "exit-frame",
        frame({ ...envelope, exit: binary(encode(Rpc.exitSchema(rpc))(exit)) }),
        { ...envelope, exit: expectedExit },
        decodeFrame
      );
    };

    for (const [index, success] of successes.entries()) {
      add(
        `success/${index}`,
        "success",
        binary(encode(rpc.successSchema)(success)),
        success,
        (bytes) => decode(rpc.successSchema)(bytes)
      );
      addExit(`success/${index}`, Exit.succeed(success), {
        _tag: "Success",
        value: success,
      });
    }
    for (const [kind, error] of Object.entries(failures)) {
      const schema =
        kind === "rejected" ? rpc.errorSchema : InvalidCallerHeaders;
      add(
        `error/${kind}`,
        kind === "rejected" ? "rejected" : "invalid-caller",
        binary(encode(schema)(error)),
        errorFields(error),
        (bytes) => {
          const decoded = decode(schema)(bytes);
          return errorFields(decoded);
        }
      );
      addExit(kind, Exit.fail(error), { _tag: "Failure", error: error._tag });
    }
  }
  return samples;
}).pipe(Effect.provide(WorkspaceRpcSerialization));

// Only the website paired with a preview calls these so far, so no older
// release exists to compare with. They still exercise the request, reply and
// refusal frames that website uses.
const allSamples = Effect.runSync(getSamples);
const forInstalledForm = ({ tag }: WireSample) =>
  tag === "PassesCheckout.readPage" ||
  tag === "Passes.coworkBookingPasses" ||
  tag === "Account.reservationCheckout" ||
  tag === "ReservationPricing.advertisedPrices";
const samples = allSamples.filter((sample) => !forInstalledForm(sample));
describe("Installed checkout form wire format", () => {
  for (const sample of allSamples.filter(forInstalledForm)) {
    test(sample.name, () => {
      expect(sample.readCandidate(sample.encoded)).toEqual(sample.expected);
    });
  }
});
const cacheSamples = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor } = yield* RpcSerialization.RpcSerialization;
    const tag = codecFor(WorkspaceCacheTag);
    const mutation = codecFor(Mutation(Schema.Boolean));
    const expected = workspaceCacheTags.reservations;
    const result = { result: true, invalidated: [expected] };
    return [
      {
        name: "WorkspaceCacheTag",
        expected,
        encoded: binary(Schema.encodeUnknownSync(tag)(expected)),
        readCandidate: Schema.decodeUnknownSync(tag),
      },
      {
        name: "Mutation",
        expected: result,
        encoded: binary(Schema.encodeUnknownSync(mutation)(result)),
        readCandidate: Schema.decodeUnknownSync(mutation),
      },
    ] as const;
  }).pipe(Effect.provide(WorkspaceRpcSerialization))
);

const streamRequest = {
  surface: "agent-tools",
  method: "POST",
  pathAndQuery: "/api/mcp?session=synthetic",
  headers: [
    ["accept", "application/json, text/event-stream"],
    ["mcp-param-name", "synthetic"],
  ],
  body: new TextEncoder().encode("{}"),
} as const;
const streamHead = {
  _tag: "Head",
  status: 200,
  headers: [
    ["content-type", "text/event-stream"],
    ["set-cookie", "a=1"],
    ["set-cookie", "b=2"],
  ],
} as const;
const streamBody = {
  _tag: "Body",
  bytes: new TextEncoder().encode("data: synthetic\n\n"),
} as const;

interface StreamSample {
  readonly name: string;
  readonly kind: EdgeGatewayStreamSampleKind;
  readonly encoded: Uint8Array;
  readonly expected: unknown;
  readonly readCandidate: (bytes: Uint8Array) => unknown;
}

const streamSamples = Effect.runSync(
  Effect.gen(function* () {
    const { makeUnsafe, codecFor } = yield* RpcSerialization.RpcSerialization;
    const rpc = EdgeGatewayRpcs.requests.get(streamTag);
    if (!rpc) throw new Error(`Missing RPC: ${streamTag}`);
    const chunks = Schema.NonEmptyArray(HttpExchangeChunk);
    const exitSchema = Rpc.exitSchema(rpc);
    const encode =
      <S extends Schema.Top & { readonly EncodingServices: never }>(
        schema: S
      ) =>
      (value: S["Type"]) =>
        binary(Schema.encodeUnknownSync(codecFor(schema))(value));
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const frame = (value: BinaryEnvelope) => binary(makeUnsafe().encode(value));
    const decodeFrame = (bytes: Uint8Array) => {
      const parser = makeUnsafe();
      const midpoint = Math.floor(bytes.length / 2);
      const frames = [
        ...parser.decode(bytes.subarray(0, midpoint)),
        ...parser.decode(bytes.subarray(midpoint)),
      ];
      expect(frames).toHaveLength(1);
      const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
        frames[0]
      );
      switch (message._tag) {
        case "Request":
          expect(
            Schema.decodeUnknownSync(CallerHeaders)(
              Headers.fromInput(message.headers)
            )
          ).toEqual({
            ...baselineHeaders,
            "x-deskohub-user-agent": Option.getOrThrow(caller.userAgent),
          });
          return {
            ...message,
            payload: decode(rpc.payloadSchema)(message.payload),
          };
        case "Chunk":
          return {
            _tag: message._tag,
            requestId: message.requestId,
            values: decode(chunks)(message.values),
          };
        case "Exit": {
          const exit = decode(exitSchema)(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success" }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
        default:
          throw new Error(`Unexpected frame: ${message._tag}`);
      }
    };
    const headers = Object.entries(yield* encodeCallerHeaders(caller));
    const payload = encode(rpc.payloadSchema)(streamRequest);
    const exitEnvelope = { _tag: "Exit" as const, requestId };
    const exitSample = (
      name: string,
      exit: Exit.Exit<void, GatewaySurfaceRejected | InvalidCallerHeaders>,
      expected:
        | { readonly _tag: "Success" }
        | { readonly _tag: "Failure"; readonly error: string }
    ): StreamSample => ({
      name: `${streamTag}/exit/${name}`,
      kind: "exit-frame",
      // A stream RPC exit carries Void on success; the encoder takes the
      // exit as unknown because its typed success is the stream itself.
      encoded: frame({
        ...exitEnvelope,
        exit: binary(Schema.encodeUnknownSync(codecFor(exitSchema))(exit)),
      }),
      expected: { ...exitEnvelope, exit: expected },
      readCandidate: decodeFrame,
    });
    const samples: StreamSample[] = [
      {
        name: `${streamTag}/payload`,
        kind: "request-payload",
        encoded: payload,
        expected: streamRequest,
        readCandidate: decode(rpc.payloadSchema),
      },
      {
        name: `${streamTag}/request`,
        kind: "request-frame",
        encoded: frame({
          _tag: "Request",
          id: requestId,
          tag: streamTag,
          headers,
          payload,
        }),
        expected: {
          _tag: "Request",
          id: requestId,
          tag: streamTag,
          headers: Object.entries(baselineHeaders),
          payload: streamRequest,
        },
        readCandidate: decodeFrame,
      },
      ...[streamHead, streamBody].map(
        (chunk): StreamSample => ({
          name: `${streamTag}/chunk/${chunk._tag}`,
          kind: "chunk",
          encoded: encode(HttpExchangeChunk)(chunk),
          expected: chunk,
          readCandidate: decode(HttpExchangeChunk),
        })
      ),
      {
        name: `${streamTag}/chunk-frame`,
        kind: "chunk-frame",
        encoded: frame({
          _tag: "Chunk",
          requestId,
          values: encode(chunks)([streamHead, streamBody]),
        }),
        expected: {
          _tag: "Chunk",
          requestId,
          values: [streamHead, streamBody],
        },
        readCandidate: decodeFrame,
      },
      {
        name: `${streamTag}/error/rejected`,
        kind: "rejected",
        encoded: encode(GatewaySurfaceRejected)(new GatewaySurfaceRejected()),
        expected: { _tag: "GatewaySurfaceRejected" },
        readCandidate: (bytes) =>
          errorFields(decode(GatewaySurfaceRejected)(bytes)),
      },
      exitSample("success", Exit.void, { _tag: "Success" }),
      exitSample("rejected", Exit.fail(new GatewaySurfaceRejected()), {
        _tag: "Failure",
        error: "GatewaySurfaceRejected",
      }),
      exitSample("invalid-caller", Exit.fail(new InvalidCallerHeaders()), {
        _tag: "Failure",
        error: "InvalidCallerHeaders",
      }),
    ];
    return samples;
  }).pipe(Effect.provide(WorkspaceRpcSerialization))
);

describe("EdgeGateway.forwardStream SchemaBinary contract", () => {
  test("has a baseline for every sample", () => {
    expect(Object.keys(edgeGatewayStreamRecorded).sort()).toEqual(
      streamSamples.map(({ name }) => name).sort()
    );
  });

  for (const sample of streamSamples) {
    test(sample.name, () => {
      const recorded: Readonly<Record<string, string>> =
        edgeGatewayStreamRecorded;
      const hex = recorded[sample.name];
      if (!hex) throw new Error(`Missing baseline: ${sample.name}`);
      expect(sample.readCandidate(Buffer.from(hex, "hex"))).toEqual(
        sample.expected
      );
      expect(
        readEdgeGatewayStreamBaseline(sample.kind, sample.encoded)
      ).toEqual(sample.expected);
    });
  }
});

test("Unlimited card replacement survives the account exit and older clients can read the pass", () => {
  const tag = "Passes.accountUnlimitedPasses";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing Unlimited account RPC");
  const pass = successValues[tag]
    .flatMap(({ result }) => [...result])
    .find(
      (item) => "autoRenewal" in item && item.autoRenewal?.status === "pending"
    );
  if (!pass || !("autoRenewal" in pass))
    throw new Error("Missing pending renewal fixture");
  const baselineResponse = { result: [pass], invalidated: [] };
  const response = {
    result: [
      {
        ...pass,
        autoRenewal: {
          ...pass.autoRenewal,
          canChangeCard: true,
          latestCardOrderId: "dhswap-test-order",
        },
      },
    ],
    invalidated: [],
  };
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const exitCodec = codecFor(Rpc.exitSchema(rpc));
  const encoded = Schema.encodeUnknownSync(exitCodec)(Exit.succeed(response));
  const decoded = Schema.decodeUnknownSync(exitCodec)(encoded);
  expect<unknown>(Exit.isSuccess(decoded) && decoded.value).toEqual(response);
  const bytes = binary(
    Schema.encodeUnknownSync(codecFor(rpc.successSchema))(response)
  );
  expect<unknown>(readPassesReadsBaseline(tag, "success", bytes)).toEqual(
    baselineResponse
  );
});

test("an older website reads a calendar sale customers never get as associated", () => {
  const tag = "AdminDiscounts.salesPage";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing sales page RPC");
  const [sale] = adminCalendarSales.events;
  const page = (association: { readonly withheldFromCustomers?: true }) => ({
    calendar: {
      ...adminCalendarSales,
      events: [
        { ...sale, association: { ...sale.association, ...association } },
      ],
    },
    discounts: [],
  });
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const marked = page({ withheldFromCustomers: true });
  const bytes = binary(Schema.encodeUnknownSync(codec)(marked));

  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(marked);
  // A reader from before the field drops it.
  expect<unknown>(readAdminDiscountsBaseline(tag, "success", bytes)).toEqual(
    page({})
  );
});

const { reservationId: _, stateLabel, ...staffOrderPayment } = staffOrder.link;
const staffPassId = "01980000-0000-7000-8000-0000000000bb";

test.each([
  {
    tag: "AdminPayments.loadOrder",
    before: { ...staffOrder, link: null },
    added: {
      passLink: {
        ...staffOrderPayment,
        passId: staffPassId,
        statusLabel: stateLabel,
      },
    },
  },
  {
    tag: "AdminPayments.loadOperation",
    before: {
      operationId: "synthetic-operation",
      operation: staffOperation,
      providerAvailable: true,
      providerStatus: "available",
      linkedReservationId: null,
    },
    added: { linkedPassId: staffPassId },
  },
])("$tag names the pass a payment bought", ({ added, before, tag }) => {
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error(`Missing RPC: ${tag}`);
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const reporting = { ...before, ...added };
  const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
  // A website from before the field drops it.
  expect<unknown>(readAdminPaymentsBaseline(tag, "success", bytes)).toEqual(
    before
  );
});

test("a FIO transfer says whether its return can be recorded, and which kind of order it paid", () => {
  const tag = "AdminPayments.listFioOrderMovements";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error(`Missing RPC: ${tag}`);
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const reporting = [
    {
      ...fioSettlement,
      canRecordRefund: true,
      orderKind: "pass-purchase",
      recoveryNeededReview: true,
    },
  ];
  const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
  // A website from before the fields drops them.
  expect<unknown>(readAdminPaymentsBaseline(tag, "success", bytes)).toEqual([
    fioSettlement,
  ]);
});

test("an invoice names its pass product, which older websites drop", () => {
  const recordedDetail = successValues["AdminInvoices.getInvoice"][0];
  const recordedPreview =
    successValues["AdminInvoices.previewInvoiceCancellation"][1];
  if (!recordedDetail || !recordedPreview) throw new Error("Missing fixture");
  const passStaysActive = "unlimited";
  for (const { tag, before, reporting } of [
    {
      tag: "AdminInvoices.getInvoice",
      before: recordedDetail,
      reporting: {
        ...recordedDetail,
        passProduct: "unlimited",
        cancellationPlan: {
          ...recordedDetail.cancellationPlan,
          passStaysActive,
        },
      },
    },
    {
      tag: "AdminInvoices.previewInvoiceCancellation",
      before: recordedPreview,
      reporting: { ...recordedPreview, passStaysActive },
    },
  ]) {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC: ${tag}`);
    const { codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
    expect<unknown>(readAdminInvoicesBaseline(tag, "success", bytes)).toEqual(
      before
    );
  }
});

test("the booking cancelled with an invoice reports its customer and payment, which older websites drop", () => {
  const tag = "AdminInvoices.previewInvoiceCancellation";
  const before = {
    ...successValues[tag][1],
    reservation: {
      reservationId: "synthetic-reservation",
      type: "cowork",
      product: { kind: "cowork", tier: "basic" },
      date: "2099-06-01",
      startsAt: null,
      endsAt: null,
    },
  };
  const value = {
    ...before,
    reservation: {
      ...before.reservation,
      customer: null,
      paymentFacts: { funding: "free", amounts: [], passEntry: null },
    },
  };
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error(`Missing RPC: ${tag}`);
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(value));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(value);
  expect<unknown>(readAdminInvoicesBaseline(tag, "success", bytes)).toEqual(
    before
  );
});

test("an invoice reports partial credits and customer-withdrawal cancellations, which older websites drop", () => {
  const recordedDetail = successValues["AdminInvoices.getInvoice"][0];
  const recordedPreview =
    successValues["AdminInvoices.previewInvoiceCancellation"][1];
  if (!recordedDetail || !recordedPreview) throw new Error("Missing fixture");
  for (const { tag, before, reporting } of [
    {
      tag: "AdminInvoices.getInvoice",
      before: recordedDetail,
      reporting: {
        ...recordedDetail,
        partialCredits: [
          {
            id: "01960000-0000-7000-8000-000000000002",
            documentNumber: "WS-OD-2099-000002",
            issuedAt: "2026-09-12T10:00:00.000Z",
            creditedAmount: "250.00",
            currency: "CZK",
            cause: "customer_withdrawal",
            source: "customer-withdrawal",
            actor: null,
            pdfUrl: `/admin/invoices/${adminInvoiceId}/credit-notes/01960000-0000-7000-8000-000000000002/pdf`,
            notices: {
              customer: "accepted",
              internal: "accepted",
              needsAttention: false,
            },
          },
        ],
        creditedAmount: "250.00",
        remainingAmount: "750.00",
        cancellationPlan: {
          ...recordedDetail.cancellationPlan,
          partialCreditAllowed: true,
          suggestedCreditAmount: "250.00",
          creditedAmount: "250.00",
          remainingAmount: "750.00",
        },
      },
    },
    {
      tag: "AdminInvoices.previewInvoiceCancellation",
      before: recordedPreview,
      reporting: {
        ...recordedPreview,
        total: "1000.00",
        currency: "CZK",
        creditedAmount: "250.00",
        remainingAmount: "750.00",
        partialCreditAllowed: true,
        suggestedCreditAmount: "250.00",
      },
    },
  ]) {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC: ${tag}`);
    const { codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
    expect<unknown>(readAdminInvoicesBaseline(tag, "success", bytes)).toEqual(
      before
    );
  }
});

test.each(["deleted-account", "withdrawn-account"])(
  "a forwarded exchange reports the person of a %s",
  (reason) => {
    const tag = "EdgeGateway.forward";
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error("Missing gateway RPC");
    const response = {
      status: 200,
      headers: [],
      body: new TextEncoder().encode("{}"),
    };
    const reporting = {
      ...response,
      personAnonymisation: { reason, accountId: "synthetic-account" },
    };
    const { codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
    // A reader from before the field drops it.
    expect<unknown>(readBaseline(tag, "success", bytes)).toEqual(response);
  }
);

test("a booking cancelled in Dotypos is reported and finished, which older deployments drop", () => {
  const detailTag = "AdminReservations.getReservation";
  const cancelTag = "AdminReservations.cancelReservation";
  const detailRpc = WorkspaceRpcs.requests.get(detailTag);
  const cancelRpc = WorkspaceRpcs.requests.get(cancelTag);
  if (!(detailRpc && cancelRpc)) throw new Error("Missing reservation RPCs");
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const bookingUpdatedAt = "2026-12-20T10:00:00.123456Z";

  const detail = {
    ...adminReservationDetail,
    dotyposCancellation: { bookingUpdatedAt, asksCancelledInTime: true },
  };
  const detailCodec = codecFor(detailRpc.successSchema);
  const detailBytes = binary(Schema.encodeUnknownSync(detailCodec)(detail));
  expect<unknown>(Schema.decodeUnknownSync(detailCodec)(detailBytes)).toEqual(
    detail
  );
  expect<unknown>(
    readAdminReservationsBaseline(detailTag, "success", detailBytes)
  ).toEqual(adminReservationDetail);

  const request = {
    reservationId: "synthetic-reservation",
    sendCancellationEmail: true,
  };
  const finishing = {
    ...request,
    dotyposCancellation: { bookingUpdatedAt, cancelledInTime: true },
  };
  const requestCodec = codecFor(cancelRpc.payloadSchema);
  const requestBytes = binary(
    Schema.encodeUnknownSync(requestCodec)(finishing)
  );
  expect<unknown>(Schema.decodeUnknownSync(requestCodec)(requestBytes)).toEqual(
    finishing
  );
  expect<unknown>(
    readAdminReservationsBaseline(cancelTag, "request-payload", requestBytes)
  ).toEqual(request);
});

test("a list narrows invoices and says so, which older deployments drop", () => {
  const tag = "AdminInvoices.listInvoices";
  const rpc = WorkspaceRpcs.requests.get(tag);
  const [recorded] = successValues[tag];
  if (!(rpc && recorded)) throw new Error("Missing invoice list RPC");
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const order = { sort: "issuedAt", direction: "desc" };
  const narrowed = {
    ...order,
    number: "2026-42",
    customerId: "synthetic-customer",
    reservationId: "synthetic-reservation",
    passId: "01980000-0000-7000-8000-00000000000b",
    payment: "overdue",
    delivery: "needs_attention",
    newest: 5,
  };
  const requestCodec = codecFor(rpc.payloadSchema);
  const requestBytes = binary(Schema.encodeUnknownSync(requestCodec)(narrowed));
  expect<unknown>(Schema.decodeUnknownSync(requestCodec)(requestBytes)).toEqual(
    narrowed
  );
  expect<unknown>(
    readAdminInvoicesBaseline(tag, "request-payload", requestBytes)
  ).toEqual(order);

  const page = { ...recorded, filtersApplied: true };
  const pageCodec = codecFor(rpc.successSchema);
  const pageBytes = binary(Schema.encodeUnknownSync(pageCodec)(page));
  expect<unknown>(Schema.decodeUnknownSync(pageCodec)(pageBytes)).toEqual(page);
  expect<unknown>(readAdminInvoicesBaseline(tag, "success", pageBytes)).toEqual(
    recorded
  );
});

test("a reservation reports its payment, which older websites drop", () => {
  const tag = "AdminReservations.getReservation";
  const money = (value: number) => ({ value, exponent: 2, currency: "CZK" });
  const value = {
    ...adminReservationDetail,
    paymentFacts: {
      funding: "paid",
      amounts: [
        {
          paid: money(45_000),
          returned: money(10_000),
          toReturn: money(35_000),
          dropped: money(0),
        },
      ],
      passEntry: "returned",
    },
  };
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error(`Missing RPC: ${tag}`);
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(value));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(value);
  expect<unknown>(readAdminReservationsBaseline(tag, "success", bytes)).toEqual(
    adminReservationDetail
  );
});

describe("what a restore left unfinished, which older websites drop", () => {
  const released = (tag: string) =>
    tag.startsWith("AdminCustomers.")
      ? readAdminCustomersBaseline
      : readAdminReservationsBaseline;
  const summary = { ...adminReservation, statusNote: "Restoration unfinished" };
  const page = { items: [summary], page: 1, pageCount: 1, total: 1 };
  const list = {
    ...page,
    dateFilterUnavailable: false,
    dateSortUnavailable: false,
  };
  const detail = {
    ...adminReservationDetail,
    reservation: summary,
    otherCustomerReservations: [summary],
    sameDateReservations: [summary],
  };
  const restorationOwed = { email: true, invoice: true };

  const codecOf = (tag: string, kind: "request-payload" | "success") => {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC ${tag}`);
    const { codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    return codecFor(kind === "success" ? rpc.successSchema : rpc.payloadSchema);
  };
  const exchange = <Sent>(
    tag: string,
    kind: "request-payload" | "success",
    sent: Sent
  ) => {
    const codec = codecOf(tag, kind);
    const bytes = binary(Schema.encodeUnknownSync(codec)(sent));
    return {
      current: Schema.decodeUnknownSync(codec)(bytes),
      older: released(tag)(tag, kind, bytes),
    };
  };

  test.each(["confirmed_in_dotypos", "restoration_unfinished"] as const)(
    "%s leaves lists and details readable",
    (restorationNoteCode) => {
      const noted = { ...summary, restorationNoteCode };
      for (const [tag, sent, older] of [
        [
          "AdminReservations.listReservations",
          { ...list, items: [noted] },
          list,
        ],
        [
          "AdminReservations.getReservation",
          {
            ...detail,
            restorationOwed,
            reservation: noted,
            otherCustomerReservations: [noted],
            sameDateReservations: [noted],
          },
          detail,
        ],
        [
          "AdminCustomers.listCustomerReservations",
          { ...page, items: [noted] },
          page,
        ],
      ] as const) {
        expect<unknown>(exchange(tag, "success", sent)).toEqual({
          current: sent,
          older,
        });
      }
    }
  );

  test("a declined restoration email is a field an older backend drops", () => {
    const request = {
      acknowledgeRefundedPayment: false,
      reservationId: "synthetic-reservation",
      sendRestorationEmail: false,
    };
    const declined = { ...request, declineOwedRestorationEmail: true };
    expect<unknown>(
      exchange(
        "AdminReservations.restoreReservation",
        "request-payload",
        declined
      )
    ).toEqual({ current: declined, older: request });
  });
});

test("a payment Nexi still holds money of is a field older websites drop", () => {
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  // What the backend sends for one: only codes released websites know.
  const summary = {
    ...adminReservation,
    status: {
      group: "attention",
      code: "recovery_review",
      label: "Recovery review",
    },
    statusNote: "Payment needs review",
    statusNoteCode: "payment_review",
  };
  const list = {
    items: [summary],
    page: 1,
    pageCount: 1,
    total: 1,
    dateFilterUnavailable: false,
    dateSortUnavailable: false,
  };
  const older = {
    ...adminReservationDetail,
    operatorNotice: null,
    reservation: summary,
    otherCustomerReservations: [summary],
    sameDateReservations: [summary],
  };
  const detail = {
    ...older,
    unsettledPayments: [
      { paymentAttemptId: "attempt-authorized", problem: "not_captured" },
      { paymentAttemptId: "attempt-mismatch", problem: "mismatch" },
      { paymentAttemptId: "attempt-partly", problem: "partly_refunded" },
    ],
  };
  for (const [tag, sent, read] of [
    ["AdminReservations.listReservations", list, list],
    ["AdminReservations.getReservation", detail, older],
  ] as const) {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC ${tag}`);
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(sent));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(sent);
    expect<unknown>(
      readAdminReservationsBaseline(tag, "success", bytes)
    ).toEqual(read);
  }
});

test("a pass payment whose money staff have to settle is a field older websites drop", () => {
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const [found] = successValues["AdminPasses.getPass"].filter(
    ({ pass }) => pass !== undefined && pass.attempts.length > 0
  );
  const [listed] = successValues["AdminPasses.listPasses"].filter(
    ({ passes }) => passes.length > 0
  );
  const foundPass = found?.pass;
  if (!foundPass || !listed) {
    throw new Error("Missing pass fixtures");
  }
  for (const [tag, older, sent] of [
    [
      "AdminPasses.listPasses",
      listed,
      {
        ...listed,
        passes: listed.passes.map((pass) => ({
          ...pass,
          paymentNeedsReview: true,
        })),
      },
    ],
    ...(["not_captured", "mismatch", "partly_refunded", null] as const).map(
      (unsettledProblem) =>
        [
          "AdminPasses.getPass",
          found,
          {
            ...found,
            pass: {
              ...foundPass,
              attempts: foundPass.attempts.map((attempt) => ({
                ...attempt,
                unsettledProblem,
              })),
            },
          },
        ] as const
    ),
  ] as const) {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error(`Missing RPC ${tag}`);
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(sent));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(sent);
    expect<unknown>(readAdminPassesBaseline(tag, "success", bytes)).toEqual(
      older
    );
  }
});

test("a published campaign email carries its purpose, which older websites drop", () => {
  const tag = "AdminCampaigns.listPublishedEmails";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing published campaign emails RPC");
  const [recorded] = successValues[tag];
  if (!recorded) throw new Error("Missing published campaign emails fixture");
  const response = recorded.map((email) => ({
    ...email,
    purpose: "operational",
  }));
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(response));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(response);
  // A reader from before the field drops it.
  expect<unknown>(readAdminCampaignsBaseline(tag, "success", bytes)).toEqual(
    recorded
  );
});

test("a refused payment retry carries its reason, which older websites drop", () => {
  const tag = "Checkout.preparePaymentRetry";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing payment retry RPC");
  const response = {
    result: { retry: { state: "refused", reason: "late_payment" } },
    invalidated: [],
  };
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(response));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(response);
  // A reader from before the field drops it.
  expect<unknown>(
    readPreparePaymentRetryBaseline(tag, "success", bytes)
  ).toEqual({ result: { retry: { state: "refused" } }, invalidated: [] });
});

test("an access answer before its day says when the code shows, which older websites read as unavailable", () => {
  const tag = "ReservationAccess.state";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing reservation access RPC");
  const unavailable = {
    state: "unavailable",
    reason: "reservation-state",
    viewer: "invitee",
    teamTable: { name: "Fixture table" },
  };
  const response = {
    ...unavailable,
    upcoming: {
      codeShownFrom: "2026-06-09T22:00:00Z",
      accessStartsAt: "2026-06-10T09:00:00Z",
      accessEndsAt: "2026-06-10T20:00:00Z",
      bookedBy: { name: "Sam Example" },
    },
  };
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(response));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(response);
  // A reader from before the field drops it.
  expect<unknown>(
    readProtectedReservationBaseline(tag, "success", bytes)
  ).toEqual(unavailable);
});

test.each([
  {
    tag: "Capabilities.exchange",
    recorded: capabilityCookie,
    added: { keepForSeconds: 34_560_000 },
    readOlder: readBaseline,
  },
  {
    tag: "ReservationAccess.state",
    recorded: { state: "invalid_link" },
    added: { reopenLink: true },
    readOlder: readProtectedReservationBaseline,
  },
  {
    tag: "Legal.analyticsPreference",
    recorded: { status: "available", granted: true },
    added: { accountId: "synthetic-account" },
    readOlder: readLegalBaseline,
  },
] as const)(
  "older websites drop what this release adds to $tag",
  ({ tag, recorded, added, readOlder }) => {
    const rpc = WorkspaceRpcs.requests.get(tag);
    if (!rpc) throw new Error("Missing RPC");
    const response = { ...recorded, ...added };
    const { codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const codec = codecFor(rpc.successSchema);
    const bytes = binary(Schema.encodeUnknownSync(codec)(response));
    expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(response);
    expect<unknown>(readOlder(tag, "success", bytes)).toEqual(recorded);
  }
);

test("an account page says when photos upload directly, which older websites drop", () => {
  const tag = "Account.page";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing account page RPC");
  const linked = successValues[tag][2];
  if (linked?.result.kind !== "linked") {
    throw new Error("Missing linked account page fixture");
  }
  const withAvatar = <Avatar>(avatar: Avatar) => ({
    ...linked,
    result: { ...linked.result, avatar },
  });
  const response = withAvatar({
    kind: "available",
    avatar: null,
    directUpload: true,
  });
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(response));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(response);
  // A reader from before the field drops it.
  expect<unknown>(readAccountBaseline(tag, "success", bytes)).toEqual(
    withAvatar({ kind: "available" })
  );
});

test("an administrator roster entry marks the acting account, which older websites drop", () => {
  const tag = "AdminAccess.listAdministrators";
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (!rpc) throw new Error("Missing administrator roster RPC");
  const recordedEntry = successValues[tag][1]?.[0];
  if (!recordedEntry) throw new Error("Missing administrator roster fixture");
  const otherEmail = ["other-operator", "example.test"].join(
    String.fromCharCode(64)
  );
  const before = [
    recordedEntry,
    {
      accountId: "synthetic-other-administrator",
      email: otherEmail,
      grantedBy: { accountId: adminAccountId, email: adminEmail },
      grantedAt: "2026-09-11T09:00:00.000Z",
    },
  ];
  const reporting = [
    { ...before[0], isCurrentAccount: true },
    { ...before[1], isCurrentAccount: false },
  ];
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  const codec = codecFor(rpc.successSchema);
  const bytes = binary(Schema.encodeUnknownSync(codec)(reporting));
  expect<unknown>(Schema.decodeUnknownSync(codec)(bytes)).toEqual(reporting);
  // A reader from before the field drops it.
  expect<unknown>(readAdminAccessBaseline(tag, "success", bytes)).toEqual(
    before
  );

  // Full RPC Exit envelope preserves both explicit true and explicit false.
  const exitCodec = codecFor(Rpc.exitSchema(rpc));
  const encodedExit = Schema.encodeUnknownSync(exitCodec)(
    Exit.succeed(reporting)
  );
  const decodedExit = Schema.decodeUnknownSync(exitCodec)(encodedExit);
  expect<unknown>(Exit.isSuccess(decodedExit) && decodedExit.value).toEqual(
    reporting
  );

  // An older backend reply decodes with isCurrentAccount unambiguously absent.
  const recordedHex = baseline[`${tag}/success/1`];
  if (!recordedHex) throw new Error("Missing administrator roster baseline");
  const fromOlderBackend = Schema.decodeUnknownSync(codec)(
    Buffer.from(recordedHex, "hex")
  );
  expect<unknown>(fromOlderBackend).toEqual([recordedEntry]);
  if (
    !Array.isArray(fromOlderBackend) ||
    !Predicate.isObject(fromOlderBackend[0])
  ) {
    throw new Error("Expected decoded administrator roster entry");
  }
  expect(Object.hasOwn(fromOlderBackend[0], "isCurrentAccount")).toBe(false);

  // Explicit undefined or non-boolean values cannot impersonate absence or a flag.
  for (const invalid of [undefined, null, "true", 1]) {
    expect(() =>
      Schema.decodeUnknownSync(rpc.successSchema)([
        { ...recordedEntry, isCurrentAccount: invalid },
      ])
    ).toThrow();
  }
});

describe("Account.agentSession SchemaBinary contract", () => {
  test("round-trips request, state literals, and refusals without touching recorded baselines", () => {
    const rpc = WorkspaceRpcs.requests.get(agentSessionTag);
    if (!rpc) throw new Error("Missing Account.agentSession RPC");
    const { makeUnsafe, codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const encode = <
      S extends Schema.Top & { readonly EncodingServices: never },
    >(
      schema: S
    ) => Schema.encodeUnknownSync(codecFor(schema));
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const frame = (value: BinaryEnvelope) => binary(makeUnsafe().encode(value));
    const decodeFrame = (bytes: Uint8Array) => {
      const parser = makeUnsafe();
      const midpoint = Math.floor(bytes.length / 2);
      const frames = [
        ...parser.decode(bytes.subarray(0, midpoint)),
        ...parser.decode(bytes.subarray(midpoint)),
      ];
      expect(frames).toHaveLength(1);
      const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
        frames[0]
      );
      if (message._tag === "Request") {
        expect(
          Schema.decodeUnknownSync(CallerHeaders)(
            Headers.fromInput(message.headers)
          )
        ).toEqual({
          ...baselineHeaders,
          "x-deskohub-user-agent": Option.getOrThrow(caller.userAgent),
        });
        return {
          ...message,
          payload: decode(rpc.payloadSchema)(message.payload),
        };
      }
      if (message._tag !== "Exit") throw new Error("Expected an exit frame");
      const exit = decode(Rpc.exitSchema(rpc))(message.exit);
      return {
        _tag: message._tag,
        requestId: message.requestId,
        exit: Exit.isSuccess(exit)
          ? { _tag: "Success", value: exit.value }
          : {
              _tag: "Failure",
              error: Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag,
            },
      };
    };

    const payloadBytes = binary(encode(rpc.payloadSchema)(undefined));
    expect(decode(rpc.payloadSchema)(payloadBytes)).toBeUndefined();

    const candidateHeaders = Object.entries(
      Effect.runSync(encodeCallerHeaders(caller))
    );
    const requestFrameBytes = frame({
      _tag: "Request",
      id: requestId,
      tag: agentSessionTag,
      headers: candidateHeaders,
      payload: payloadBytes,
    });
    expect(decodeFrame(requestFrameBytes)).toEqual({
      _tag: "Request",
      id: requestId,
      tag: agentSessionTag,
      headers: Object.entries(baselineHeaders),
      payload: undefined,
    });

    for (const state of successValues[agentSessionTag]) {
      const encoded = binary(encode(rpc.successSchema)(state));
      expect(decode(rpc.successSchema)(encoded)).toBe(state);
      const exitBytes = frame({
        _tag: "Exit",
        requestId,
        exit: binary(encode(Rpc.exitSchema(rpc))(Exit.succeed(state))),
      });
      expect(decodeFrame(exitBytes)).toEqual({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Success", value: state },
      });
    }

    expect(() =>
      Schema.decodeUnknownSync(rpc.successSchema)("unavailable")
    ).toThrow();

    for (const [schema, error] of [
      [rpc.errorSchema, new AccountAccessRefused({ reason: "unavailable" })],
      [InvalidCallerHeaders, new InvalidCallerHeaders()],
    ] as const) {
      const encoded = binary(encode(schema)(error));
      expect(errorFields(decode(schema)(encoded))).toEqual(errorFields(error));
      const exitBytes = frame({
        _tag: "Exit",
        requestId,
        exit: binary(encode(Rpc.exitSchema(rpc))(Exit.fail(error))),
      });
      expect(decodeFrame(exitBytes)).toEqual({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Failure", error: error._tag },
      });
    }
  });
});

describe("Account.agentConsent SchemaBinary contract", () => {
  test("round-trips request payloads, decision outcomes, and refusals without touching recorded baselines", () => {
    const rpc = WorkspaceRpcs.requests.get(agentConsentTag);
    if (!rpc) throw new Error("Missing Account.agentConsent RPC");
    const { makeUnsafe, codecFor } = Effect.runSync(
      RpcSerialization.RpcSerialization.pipe(
        Effect.provide(WorkspaceRpcSerialization)
      )
    );
    const encode = <
      S extends Schema.Top & { readonly EncodingServices: never },
    >(
      schema: S
    ) => Schema.encodeUnknownSync(codecFor(schema));
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const frame = (value: BinaryEnvelope) => binary(makeUnsafe().encode(value));
    const decodeFrame = (bytes: Uint8Array) => {
      const parser = makeUnsafe();
      const midpoint = Math.floor(bytes.length / 2);
      const frames = [
        ...parser.decode(bytes.subarray(0, midpoint)),
        ...parser.decode(bytes.subarray(midpoint)),
      ];
      expect(frames).toHaveLength(1);
      const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
        frames[0]
      );
      if (message._tag === "Request") {
        expect(
          Schema.decodeUnknownSync(CallerHeaders)(
            Headers.fromInput(message.headers)
          )
        ).toEqual({
          ...baselineHeaders,
          "x-deskohub-user-agent": Option.getOrThrow(caller.userAgent),
        });
        return {
          ...message,
          payload: decode(rpc.payloadSchema)(message.payload),
        };
      }
      if (message._tag !== "Exit") throw new Error("Expected an exit frame");
      const exit = decode(Rpc.exitSchema(rpc))(message.exit);
      return {
        _tag: message._tag,
        requestId: message.requestId,
        exit: Exit.isSuccess(exit)
          ? { _tag: "Success", value: exit.value }
          : {
              _tag: "Failure",
              error: Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag,
            },
      };
    };

    const candidateHeaders = Object.entries(
      Effect.runSync(encodeCallerHeaders(caller))
    );
    for (const payload of [
      { clientId: "https://agent.example/client.json", administration: false },
      { clientId: "https://agent.example/client.json", administration: true },
    ] as const) {
      const payloadBytes = binary(encode(rpc.payloadSchema)(payload));
      expect(decode(rpc.payloadSchema)(payloadBytes)).toEqual(payload);
      const requestFrameBytes = frame({
        _tag: "Request",
        id: requestId,
        tag: agentConsentTag,
        headers: candidateHeaders,
        payload: payloadBytes,
      });
      expect(decodeFrame(requestFrameBytes)).toEqual({
        _tag: "Request",
        id: requestId,
        tag: agentConsentTag,
        headers: Object.entries(baselineHeaders),
        payload,
      });
    }

    for (const value of successValues[agentConsentTag]) {
      const encoded = binary(encode(rpc.successSchema)(value));
      expect(decode(rpc.successSchema)(encoded)).toEqual(value);
      const exitBytes = frame({
        _tag: "Exit",
        requestId,
        exit: binary(encode(Rpc.exitSchema(rpc))(Exit.succeed(value))),
      });
      expect(decodeFrame(exitBytes)).toEqual({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Success", value },
      });
    }

    expect(() =>
      Schema.decodeUnknownSync(rpc.successSchema)({
        client: { status: "found", client: { name: "" } },
        administrator: false,
      })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(rpc.successSchema)({
        client: { status: "unknown" },
        administrator: "denied",
      })
    ).toThrow();

    for (const [schema, error] of [
      [
        rpc.errorSchema,
        new AccountAccessRefused({ reason: "unauthenticated" }),
      ],
      [
        rpc.errorSchema,
        new AccountAccessRefused({ reason: "unverified-email" }),
      ],
      [
        rpc.errorSchema,
        new AccountAccessRefused({
          reason: "link-required",
          linkReason: "deletion-requested",
        }),
      ],
      [rpc.errorSchema, new AccountAccessRefused({ reason: "unavailable" })],
      [InvalidCallerHeaders, new InvalidCallerHeaders()],
    ] as const) {
      const encoded = binary(encode(schema)(error));
      const decoded = decode(schema)(encoded);
      expect(errorFields(decoded)).toEqual(errorFields(error));
      if (
        error instanceof AccountAccessRefused &&
        decoded instanceof AccountAccessRefused
      ) {
        expect(decoded.linkReason).toBe(error.linkReason);
      }
      const exitBytes = frame({
        _tag: "Exit",
        requestId,
        exit: binary(encode(Rpc.exitSchema(rpc))(Exit.fail(error))),
      });
      expect(decodeFrame(exitBytes)).toEqual({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Failure", error: error._tag },
      });
    }
  });
});

describe("Workspace RPC initial SchemaBinary contract", () => {
  test("has a baseline for every sample", () => {
    expect([...WorkspaceRpcs.requests.keys()].sort()).toEqual(
      Object.keys(successValues).sort()
    );
    expect(Object.keys(baseline).sort()).toEqual(
      [...samples, ...cacheSamples].map(({ name }) => name).sort()
    );
  });

  for (const sample of samples) {
    test(sample.name, () => {
      const hex = baseline[sample.name];
      if (!hex) throw new Error(`Missing baseline: ${sample.name}`);
      expect(sample.readCandidate(Buffer.from(hex, "hex"))).toEqual(
        sample.expected
      );
      const read = isProtectedRead(sample.tag)
        ? readProtectedReservationBaseline
        : readBaseline;
      let reader = read;
      if (sample.tag === "Account.deleteAccount") {
        reader = readAccountDeletionBaseline;
      } else if (sample.tag.startsWith("Account.")) {
        reader = readAccountBaseline;
      } else if (sample.tag.startsWith("AccountDataExport.")) {
        reader = readAccountDataExportBaseline;
      } else if (sample.tag.startsWith("Avatar.")) {
        reader = readAvatarBaseline;
      } else if (sample.tag.startsWith("SavedCards.")) {
        reader = readSavedCardsBaseline;
      } else if (sample.tag.startsWith("CustomerInvoices.")) {
        reader = readCustomerInvoicesBaseline;
      } else if (sample.tag.startsWith("Referrals.")) {
        reader = readReferralsBaseline;
      } else if (sample.tag.startsWith("PassesCheckout.")) {
        reader = readPassesCheckoutBaseline;
      } else if (sample.tag.startsWith("Passes.")) {
        reader = readPassesReadsBaseline;
      } else if (sample.tag === "ReservationInvoice.manage") {
        reader = readReservationInvoiceManageBaseline;
      } else if (sample.tag.startsWith("Contact.")) {
        reader = readContactBaseline;
      } else if (sample.tag.startsWith("Withdrawals.")) {
        reader = readWithdrawalsBaseline;
      } else if (sample.tag.startsWith("Legal.")) {
        reader = readLegalBaseline;
      } else if (
        sample.tag === "Checkout.applyDiscountCode" ||
        sample.tag === "Checkout.clearDiscountCode"
      ) {
        reader = readCheckoutDiscountBaseline;
      } else if (
        sample.tag.startsWith("AdminAccess.") ||
        sample.tag.startsWith("AdminCli.")
      ) {
        reader = readAdminAccessBaseline;
      } else if (sample.tag.startsWith("AdminCampaigns.")) {
        reader = readAdminCampaignsBaseline;
      } else if (sample.tag.startsWith("AdminEmails.")) {
        reader = readAdminEmailsBaseline;
      } else if (sample.tag.startsWith("AdminCustomers.")) {
        reader = readAdminCustomersBaseline;
      } else if (sample.tag.startsWith("AdminReservations.")) {
        reader = readAdminReservationsBaseline;
      } else if (sample.tag.startsWith("AdminPasses.")) {
        reader = readAdminPassesBaseline;
      } else if (sample.tag.startsWith("AdminDiscounts.")) {
        reader = readAdminDiscountsBaseline;
      } else if (sample.tag.startsWith("AdminInvoices.")) {
        reader = readAdminInvoicesBaseline;
      } else if (sample.tag.startsWith("AdminPayments.")) {
        reader = readAdminPaymentsBaseline;
      } else if (sample.tag.startsWith("Mobile.")) {
        reader = readMobileBaseline;
      } else if (sample.tag.startsWith("AnalyticsWarehouse.")) {
        reader = readAnalyticsWarehouseBaseline;
      } else if (sample.tag === "Gallery.images") {
        reader = readGalleryBaseline;
      } else if (sample.tag.startsWith("WebMcp.")) {
        reader = readWebMcpBaseline;
      } else if (sample.tag === "Checkout.preparePayState") {
        reader = readPreparePayStateBaseline;
      } else if (
        sample.tag === "Checkout.submitReservation" ||
        sample.tag === "Checkout.continueReservationPayment"
      ) {
        reader = readReservationPaymentBaseline;
      } else if (sample.tag === "Checkout.preparePaymentRetry") {
        reader = readPreparePaymentRetryBaseline;
      } else if (
        sample.tag === "Checkout.processNexiWebhook" ||
        sample.tag.startsWith("EmailWebhooks.") ||
        /Checkout\.(authorizeMock|decideMock|processMock)/.test(sample.tag)
      ) {
        reader = readCheckoutWebhookBaseline;
      } else if (sample.tag === "Checkout.reopenPaymentPage") {
        reader = readReopenPaymentPageBaseline;
      } else if (
        sample.tag === "Checkout.refreshReservationStatus" ||
        sample.tag === "Checkout.statusPage"
      ) {
        reader = readCheckoutStatusBaseline;
      } else if (sample.tag === "Checkout.paymentReturnDestination") {
        reader = readPaymentReturnBaseline;
      } else if (sample.tag.startsWith("ReservationInvitees.")) {
        reader = readReservationInviteesBaseline;
      } else if (sample.tag.startsWith("Checkout.")) {
        reader = readCheckoutBaseline;
      }
      expect(reader(sample.tag, sample.kind, sample.encoded)).toEqual(
        sample.expected
      );
    });
  }
  for (const sample of cacheSamples) {
    test(sample.name, () => {
      const hex = baseline[sample.name];
      if (!hex) throw new Error(`Missing baseline: ${sample.name}`);
      expect<unknown>(sample.readCandidate(Buffer.from(hex, "hex"))).toEqual(
        sample.expected
      );
      expect(readCacheBaseline(sample.name, sample.encoded)).toEqual(
        sample.expected
      );
    });
  }
});

test("no request carries a release answer for the backend to trust", () => {
  const forbidden: ReadonlySet<PropertyKey> = new Set([
    "release",
    "released",
    "unlimitedAutoRenewalOffered",
  ]);
  const findForbidden = (
    ast: SchemaAST.AST,
    seen = new Set<SchemaAST.AST>()
  ): string[] => {
    if (seen.has(ast)) return [];
    seen.add(ast);
    if (SchemaAST.isObjects(ast)) {
      return ast.propertySignatures.flatMap(({ name, type }) => [
        ...(forbidden.has(name) ? [String(name)] : []),
        ...findForbidden(type, seen),
      ]);
    }
    if (SchemaAST.isArrays(ast)) {
      return [
        ...ast.elements.flatMap((el) => findForbidden(el, seen)),
        ...ast.rest.flatMap((el) => findForbidden(el, seen)),
      ];
    }
    if (SchemaAST.isUnion(ast)) {
      return ast.types.flatMap((member) => findForbidden(member, seen));
    }
    if (SchemaAST.isSuspend(ast)) {
      return findForbidden(ast.thunk(), seen);
    }
    return [];
  };
  const answers = [...WorkspaceRpcs.requests].flatMap(([tag, rpc]) =>
    findForbidden(rpc.payloadSchema.ast).map((field) => `${tag}.${field}`)
  );
  expect(answers).toEqual([]);
});
