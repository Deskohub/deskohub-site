import {
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposReadFailure,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
  type DotyposTableId,
} from "@deskohub/dotypos";
import { type NexiOrderId, NexiOrderIdSchema } from "@deskohub/nexi";
import type {
  AdministrationReservationFamily,
  AdministrationReservationListStatusFilter,
  AdministrationReservationSort,
  AdministrationReservationSortDirection,
  AdministrationReservationWithdrawalType,
} from "@deskohub/workspace-admin-api";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  max,
  notInArray,
  or,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { equalsAny } from "@/db/equals-any";
import {
  contractWithdrawals,
  customerMarketingConsents,
  discountApplications,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  legalEvidenceEvents,
  type PaymentAttemptState,
  type PaymentRefundState,
  paymentAttempts,
  reservationAccessGrants,
  type WorkspaceReservationRow,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import {
  isCustomerOwnAuthor,
  ReservationAuthorDirectory,
} from "@/features/account";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import {
  isInvoiceReplacedOnRestoration,
  type ReservationInvoiceStanding,
  readReservationInvoiceStanding,
} from "@/features/accounting/backend/reservation-invoice-standing";
import type {
  CheckoutSessionKey,
  PaymentAttemptId,
} from "@/features/checkout/checkout-identifiers";
import {
  getWorkspaceProductByTier,
  type WorkspaceCoworkProductTier,
  workspaceCoworkTiers,
} from "@/features/checkout/product-catalog";
import type { DiscountApplicationId } from "@/features/discounts/persistence-contracts";
import { marketingConsentState } from "@/features/legal/backend/marketing-consent-ledger";
import type { MarketingConsentStatus } from "@/features/legal/marketing-consent-status";
import { decodeBookedReservation } from "@/features/reservation/backend/booked-reservation";
import { loadEarlySetupDetails } from "@/features/reservation/backend/early-setup-details";
import {
  StoredReservationDetails,
  type WithStoredReservationDetails,
  type WorkspaceReservationDetailsMalformedError,
} from "@/features/reservation/backend/stored-reservation-details.server";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { getDotyposReservationAccessTiming } from "@/features/reservation/backend/workspace-reservation.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { canCancelReservation } from "@/features/reservation/reservation-cancellation-policy";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";
import { getReservationAccessName } from "@/features/reservation-access";
import { getRestoredReservationAccess } from "@/features/reservation-access/reservation-access";
import {
  type ContractWithdrawal,
  toContractWithdrawal,
} from "@/features/withdrawal/backend/withdrawal.repository";
import {
  getWithdrawalSettlementStatus,
  type WithdrawalSettlementStatus,
} from "@/features/withdrawal/backend/withdrawal-settlement-status";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import type { Money } from "@/shared/money/money";
import { workspaceSiteConstants } from "@/shared/utils";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@/shared/utils/temporal";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import {
  type AdministrationCustomer,
  describeAdministrationCustomer,
  nameAdministrationCustomer,
} from "./customer-identity";
import {
  type AdministrationCustomerName,
  unnamedCustomerDisplayName,
} from "./customer-name";
import {
  buildLatePaymentRecoveryTimeline,
  buildLatePaymentTimeline,
  type LatePaymentEventRow,
} from "./late-payment-timeline";
import {
  getAdministrationExternalOrderPageIds,
  getAdministrationPagination,
} from "./listing";
import {
  type AdministrationOrder,
  type IPaymentAdministrationService,
  PaymentAdministrationService,
} from "./payment-administration.service";
import { getRefundAmountDue, needsNexiRefund } from "./payment-presentation";
import type { AdministrationPaymentTimelineEvent } from "./payment-timeline";
import {
  buildPaymentAttemptTimeline,
  getOrderTimeline,
} from "./payment-timeline";
import {
  mergeReservationHistory,
  PostHogReservationHistory,
} from "./posthog-reservation-history";
import {
  type AdministrationListSourceUnavailableError,
  degradeProviderRead,
  failProviderRead,
  type ProviderReadPolicy,
  recoverProviderRead,
} from "./provider-read-policy";
import {
  type EarlySetupDetailsById,
  getAdministrationReservationHeldRangeBounds,
  getBookedStart,
  getBookedStartsAt,
  getEarlySetupDetails,
  getEarlySetupOrderCandidates,
  getReservationDate,
  isAdministrationDateInRange,
  isHeldFromPreviousDateWithEarlySetup,
  sortByBookedStart,
} from "./reservation-booked-date";
import {
  type AdministrationReservationDateRange,
  getAdministrationOverviewDateRanges,
  getAdministrationReservationDateRange,
} from "./reservation-date-range";
import { getUniqueReservationId } from "./reservation-lookup.server";
import { getReservationLookupConditions } from "./reservation-lookup-conditions";
import {
  type AdministrationReservationOperatorNotice,
  getReservationOperatorNotice,
  getReservationStatusNote,
} from "./reservation-notices";
import {
  type AdministrationReservationProduct,
  getAdministrationReservationProduct,
} from "./reservation-product";
import {
  getRestorationRefund,
  type RestorationRefundedPayment,
} from "./reservation-restoration-refund";
import {
  type AdministrationReservationStatusNote,
  canRestoreReservation,
  getAdministrationReservationLifecycle,
  getAdministrationReservationStatus,
  getAdministrationReservationStatusNoteFields,
} from "./reservation-status";
import {
  reservationStatusCondition,
  successfulReservationCondition,
} from "./reservation-status-condition";
import type { AdministrationReservationTimelineEvent } from "./reservation-timeline";
import { toAdministrationWithdrawal } from "./reservation-withdrawal";

const reservationPageSize = 24;
const bookingPageSize = 24;
const customerPageSize = 24;
const customerReservationPageSize = 10;
const customerActivityReservationLimit = 24;
const customerActivityTransactionLimit = 50;

const paymentAttemptStateLabels = {
  created: "Started",
  pending: "Pending",
  paid: "Paid",
  failed: "Unsuccessful",
  cancelled: "Unsuccessful",
  expired: "Unsuccessful",
} as const;

/**
 * The reservation list's criteria. `status` is a durable workflow status group
 * or the payment-attempt refund work queue shared by late payments and
 * operator cancellations.
 */
export type AdministrationReservationListInput = {
  readonly customerId?: DotyposCustomerId;
  readonly date?: string;
  readonly direction?: AdministrationReservationSortDirection;
  readonly from?: string;
  readonly page?: number;
  readonly sort?: AdministrationReservationSort;
  readonly status?: AdministrationReservationListStatusFilter;
  readonly to?: string;
  readonly type?: AdministrationReservationFamily;
};

type AdministrationSortDirection = "asc" | "desc";

type ReservationFamilyExclusion = {
  readonly excludedType?: AdministrationReservationFamily;
};

type ReservationListInput = AdministrationReservationListInput &
  ReservationFamilyExclusion & {
    readonly includePassDays?: boolean;
    readonly pageSize?: number;
  };

type CustomerReservationsInput = ReservationFamilyExclusion & {
  readonly customerId: DotyposCustomerId;
  readonly page?: number;
};

/** The list filters and order of a reservation export, which has no pages. */
export type AdministrationReservationExportInput = Omit<
  AdministrationReservationListInput,
  "page"
> & { readonly includePassDays?: boolean };

/**
 * The customer list's criteria. `from` and `to` are inclusive Workspace
 * calendar dates: a customer belongs to the list only with a successful
 * reservation whose booking starts in the range. `marketingConsent` keeps
 * customers in that current consent state.
 */
export type AdministrationCustomerListInput = {
  readonly direction?: AdministrationSortDirection;
  readonly from?: string;
  readonly marketingConsent?: MarketingConsentStatus;
  readonly page?: number;
  readonly sort?: AdministrationCustomerSort;
  readonly to?: string;
};

/** The list filters and order of a customer export, which has no pages. */
export type AdministrationCustomerExportInput = Omit<
  AdministrationCustomerListInput,
  "page"
>;

type AdministrationCustomerSort = "reservations" | "activity";

export type AdministrationBookingListInput = {
  readonly date: string;
  readonly direction?: AdministrationSortDirection;
  readonly page?: number;
  readonly sort?: AdministrationBookingSort;
};

type AdministrationBookingSort = "booking" | "status";

export type AdministrationReservationSummary = {
  readonly id: WorkspaceReservationId;
  /** The customer's withdrawal, once submitted: what it owes, how it settles. */
  readonly withdrawal?: {
    readonly refundAmount: Money;
    readonly refundAmountDue: Money;
    readonly settlement: WithdrawalSettlementStatus["settlement"];
  };
  readonly dotyposReservationId: DotyposReservationId | null;
  readonly customerId: DotyposCustomerId;
  readonly customer: AdministrationCustomer | null;
  readonly liveDetailsAvailable: boolean;
  /** The booked start, after any early-setup time. */
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  /**
   * When the room is held from for a meeting room booked with early setup,
   * which Dotypos stores as the reservation's start; otherwise null.
   */
  readonly setupStartsAt: string | null;
  readonly date: string | null;
  readonly type: WorkspaceReservationKind;
  readonly product: AdministrationReservationProduct;
  /** The English product name the administration API shows. */
  readonly typeLabel: string;
  readonly purpose: WorkspaceReservationRow["reservationPurpose"];
  readonly status: ReturnType<typeof getAdministrationReservationStatus>;
  readonly statusNote: string | null;
  readonly statusNoteCode: AdministrationReservationStatusNote | null;
  readonly createdAt: string;
  readonly latestPayment: AdministrationPaymentAttempt | null;
  readonly updatedAt: string;
};

export type AdministrationReservationPage = {
  readonly items: readonly AdministrationReservationSummary[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
};

export type AdministrationBookingSummary = {
  readonly id: DotyposReservationId;
  readonly customerId: DotyposCustomerId | null;
  readonly customer: AdministrationCustomer | null;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly seats: string;
  readonly status: "NEW" | "CONFIRMED" | "CANCELLED";
  readonly statusLabel: string;
  readonly tableId: DotyposTableId | null;
  readonly tableName: string | null;
  readonly tableLocation: string | null;
  readonly linkedReservation: {
    readonly id: WorkspaceReservationId;
    readonly label: string;
    readonly product: AdministrationReservationProduct;
  } | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
};

export type AdministrationBookingPage = {
  readonly items: readonly AdministrationBookingSummary[];
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
};

export type AdministrationBookingDetail = {
  readonly booking: AdministrationBookingSummary;
  readonly references: {
    readonly bookingId: DotyposReservationId;
    readonly customerId: DotyposCustomerId | null;
    readonly workspaceReservationId: WorkspaceReservationId | null;
  };
};

export type AdministrationPaymentAttempt = {
  readonly id: PaymentAttemptId;
  readonly state: PaymentAttemptState;
  readonly refundState: PaymentRefundState;
  readonly providerOrderId: NexiOrderId | null;
  /** Who collects the payment: Nexi online, or nobody for an included reservation. */
  readonly provider: typeof paymentAttempts.$inferSelect.provider;
  readonly providerLabel: string;
  readonly stateLabel: string;
  readonly failureCode: string | null;
  readonly amount: Money;
  /**
   * What the refund owes while one is required or done: the whole payment,
   * or less after a customer's partial withdrawal. Null when none is owed.
   */
  readonly refundTarget: Money | null;
  /** Total Nexi reports as refunded: once refunded, or while short of `refundTarget`. */
  readonly refundedAmount: Money | null;
  readonly refundedAt: string | null;
  readonly createdAt: string;
  readonly providerOrderCreatedAt: string | null;
  readonly updatedAt: string;
};

export type AdministrationCustomerTransaction = {
  readonly attempt: AdministrationPaymentAttempt;
  readonly reservation: Pick<
    AdministrationReservationSummary,
    "id" | "typeLabel"
  > & {
    /** The booked product; the Admin UI names it in the operator's language. */
    readonly product: AdministrationReservationProduct;
  };
};

export type AdministrationCustomerMarketingConsent = {
  readonly documentHash: string;
  readonly locale: string;
  readonly grantedAt: string;
  readonly withdrawnAt: string | null;
};

export type AdministrationCustomerActivity = {
  readonly reservations: readonly AdministrationReservationSummary[];
  readonly reservationHistoryTruncated: boolean;
  readonly transactions: readonly AdministrationCustomerTransaction[];
  readonly transactionHistoryTruncated: boolean;
  readonly stats: {
    readonly reservationCount: number;
    readonly favoriteProduct: string | null;
    /** The product behind `favoriteProduct`, which the Admin UI names. */
    readonly favoriteReservationProduct: AdministrationReservationProduct | null;
    readonly revenue: readonly Money[];
    readonly discountSavings: readonly Money[];
  };
  readonly marketingConsent: AdministrationCustomerMarketingConsent | null;
};

/**
 * Reservation counts per Workspace calendar date between `from` and `to`,
 * inclusive. Dates without reservations are omitted, and `dates` is null when
 * the booking dates can't be loaded.
 */
export type AdministrationReservationActivity<
  TDate extends
    AdministrationReservationActivityDate = AdministrationReservationActivityDate,
> = {
  readonly from: string;
  readonly to: string;
  readonly dates: readonly TDate[] | null;
};

export type AdministrationReservationActivityDate = {
  readonly date: string;
  readonly count: number;
};

export type AdministrationCustomerReservationActivity =
  AdministrationReservationActivity<
    AdministrationReservationActivityDate & {
      readonly category: AdministrationCustomerReservationActivityCategory;
    }
  >;

export type AdministrationCustomerReservationActivityCategory =
  | `cowork-${WorkspaceCoworkProductTier}`
  | Exclude<WorkspaceReservationKind, "cowork">;

const customerReservationActivityCategoryPriority = {
  "cowork-open-space": 0,
  "cowork-reserved-desk": 1,
  "cowork-basic": 0,
  "cowork-plus": 1,
  "cowork-profi": 2,
  table: 3,
  "meeting-room": 4,
  office: 5,
} satisfies Record<AdministrationCustomerReservationActivityCategory, number>;

type AdministrationDiscountApplication = {
  readonly id: DiscountApplicationId;
  readonly label: string;
  readonly amount: {
    readonly value: number;
    readonly exponent: number;
    readonly currency: string;
  };
};

export type AdministrationTimelineItem = {
  readonly id: string;
  /** What happened, for the Admin UI's localized copy. */
  readonly event:
    | AdministrationReservationTimelineEvent
    | AdministrationPaymentTimelineEvent;
  /** English copy the administration API shows. */
  readonly title: string;
  readonly description: string;
  readonly occurredAt: string;
  readonly tone: "neutral" | "positive" | "warning";
  /** A fragment that links to the entry's record on the same page. */
  readonly href?: `#${string}`;
};

/**
 * The customer account that made a reservation for someone else. A deleted
 * author shows nothing but the fact. An unavailable author could not be read,
 * so the screen doesn't imply the customer booked it themselves.
 */
type AdministrationReservationAuthor =
  | (AdministrationCustomerName & {
      readonly kind: "account";
      /** The author's own linked Dotypos customer, which names them. */
      readonly customerId: DotyposCustomerId | null;
      /** The author's login email; empty when their customer is deleted or expired. */
      readonly email: string;
    })
  | { readonly kind: "deleted" }
  | { readonly kind: "unavailable" };

/** What restoring a cancelled reservation would do, for the operator to confirm. */
type AdministrationReservationRestoration = {
  /** The cancellation email reached the customer, so a restoration email can follow. */
  readonly cancellationEmailRecorded: boolean;
  /** The reservation hasn't ended, so restoring issues a new access code. */
  readonly issuesNewAccess: boolean;
  /**
   * The reservation's invoice was cancelled with it, so restoring issues and
   * sends a new one; the cancelled invoice and its credit note stay.
   */
  readonly issuesNewInvoice: boolean;
  /** Restoring clears a refund still awaiting Nexi; it is no longer owed. */
  readonly clearsRefundRequirement: boolean;
  /** What Nexi already refunded. The refund stays; the operator acknowledges it. */
  readonly refundedPayment: RestorationRefundedPayment | null;
};

export type AdministrationReservationDetail = {
  /** Absent when the reservation is authorless or the customer booked it. */
  readonly author: AdministrationReservationAuthor | null;
  readonly canCancel: boolean;
  /** The customer's online withdrawal from the reservation, once submitted. */
  readonly withdrawal: AdministrationReservationWithdrawalType | null;
  readonly canRestore: boolean;
  /** Null unless `canRestore`. */
  readonly restoration: AdministrationReservationRestoration | null;
  /** The reservation's latest invoice; `null` without one. */
  readonly invoice: ReservationInvoiceStanding | null;
  readonly reservation: AdministrationReservationSummary;
  readonly booking: AdministrationBookingSummary | null;
  readonly lifecycle: ReturnType<typeof getAdministrationReservationLifecycle>;
  readonly operatorNotice: AdministrationReservationOperatorNotice | null;
  readonly timeline: readonly AdministrationTimelineItem[];
  readonly paymentAttempts: readonly AdministrationPaymentAttempt[];
  readonly orders: readonly AdministrationOrder[];
  readonly discounts: readonly AdministrationDiscountApplication[];
  readonly accessGrant: AdministrationReservationAccessGrant | null;
  readonly otherCustomerReservations: readonly AdministrationReservationSummary[];
  readonly sameDateReservations: readonly AdministrationReservationSummary[];
  readonly references: {
    readonly workspaceReservationId: WorkspaceReservationId;
    readonly dotyposReservationId: DotyposReservationId | null;
    readonly customerId: DotyposCustomerId;
  };
};

export type AdministrationReservationAccessGrant = {
  readonly id: string;
  readonly state:
    | "pending"
    | "provisioning"
    | "issued"
    | "expired"
    | "uncertain"
    | "failed";
  readonly provider: string;
  readonly credentialType: string;
  readonly deviceId: string;
  readonly providerCredentialId: string | null;
  readonly accessName: string;
  readonly scheduledStartsAt: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly provisioningStartedAt: string | null;
  readonly issuedAt: string | null;
  readonly failedAt: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type AdministrationCustomerSummary = {
  readonly customer: AdministrationCustomer | null;
  readonly customerId: DotyposCustomerId;
  readonly marketingConsent: MarketingConsentStatus;
  readonly reservationCount: number;
  readonly lastActivityAt: string;
};

export type AdministrationOverviewMetric = {
  readonly completed: number;
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationCustomerOverviewMetric = {
  readonly customers: readonly Pick<
    AdministrationCustomerSummary,
    "customer" | "customerId"
  >[];
  readonly unavailable: boolean;
  readonly value: number;
};

type AdministrationReservationOverview = {
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly today: AdministrationOverviewMetric;
  readonly upcoming: AdministrationOverviewMetric;
  readonly lastSevenDays: AdministrationOverviewMetric;
};

export type AdministrationOverview = AdministrationReservationOverview & {
  readonly uniqueCustomers: AdministrationCustomerOverviewMetric;
  readonly newCustomers: AdministrationCustomerOverviewMetric;
};

type AdministrationOverviewRow = Pick<
  WorkspaceReservationRow,
  "failureCode" | "fulfillmentState" | "paymentState" | "reservationState"
> & {
  readonly id: DotyposReservationId | null;
  readonly customerId: DotyposCustomerId;
};

/**
 * Linked Dotypos bookings booked in a range, with the stored details of the
 * early-setup meeting rooms among them.
 */
type AdministrationLinkedBookings = {
  readonly items: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
};

export type AdministrationOverviewSource = {
  readonly currentDate: Temporal.PlainDate;
  readonly ranges: ReturnType<typeof getAdministrationOverviewDateRanges>;
  readonly reservations:
    | ({ readonly kind: "available" } & AdministrationLinkedBookings)
    | { readonly kind: "unavailable" };
  readonly rows: readonly AdministrationOverviewRow[];
};

type SafeReservationRow = WithStoredReservationDetails<
  Pick<
    WorkspaceReservationRow,
    | "id"
    | "activePaymentAttemptId"
    | "dotyposCustomerId"
    | "dotyposReservationId"
    | "reservationState"
    | "paymentState"
    | "fulfillmentState"
    | "reservationDetails"
    | "reservationPurpose"
    | "reservationCreatedAt"
    | "reservationConfirmedAt"
    | "reservationCancelledAt"
    | "cancellationCause"
    | "reservationHoldExpiredAt"
    | "paidAt"
    | "fulfilledAt"
    | "fulfillmentFailedAt"
    | "failureCode"
    | "createdAt"
    | "updatedAt"
  >
>;

const safeReservationSelection = {
  id: workspaceReservations.id,
  activePaymentAttemptId: workspaceReservations.activePaymentAttemptId,
  dotyposCustomerId: workspaceReservations.dotyposCustomerId,
  dotyposReservationId: workspaceReservations.dotyposReservationId,
  reservationState: workspaceReservations.reservationState,
  paymentState: workspaceReservations.paymentState,
  fulfillmentState: workspaceReservations.fulfillmentState,
  reservationDetails: workspaceReservations.reservationDetails,
  reservationPurpose: workspaceReservations.reservationPurpose,
  reservationCreatedAt: workspaceReservations.reservationCreatedAt,
  reservationConfirmedAt: workspaceReservations.reservationConfirmedAt,
  reservationCancelledAt: workspaceReservations.reservationCancelledAt,
  cancellationCause: workspaceReservations.cancellationCause,
  reservationHoldExpiredAt: workspaceReservations.reservationHoldExpiredAt,
  paidAt: workspaceReservations.paidAt,
  fulfilledAt: workspaceReservations.fulfilledAt,
  fulfillmentFailedAt: workspaceReservations.fulfillmentFailedAt,
  failureCode: workspaceReservations.failureCode,
  createdAt: workspaceReservations.createdAt,
  updatedAt: workspaceReservations.updatedAt,
} as const;

const toIsoString = (instant: Temporal.Instant) => instant.toString();

const decodeInstantString = Schema.decodeUnknownOption(instantStringSchema);

type SafePaymentAttemptRow = {
  readonly id: PaymentAttemptId;
  readonly workspaceReservationId: WorkspaceReservationId | null;
  readonly providerOrderId: string | null;
  readonly provider: typeof paymentAttempts.$inferSelect.provider;
  readonly state: PaymentAttemptState;
  readonly failureCode: string | null;
  readonly refundState: PaymentRefundState;
  readonly refundTargetValue: number | null;
  readonly refundedAmountValue: number | null;
  readonly refundedAt: Temporal.Instant | null;
  readonly amountValue: number;
  readonly amountExponent: number;
  readonly currency: string;
  readonly createdAt: Temporal.Instant;
  readonly providerOrderCreatedAt: Temporal.Instant | null;
  readonly updatedAt: Temporal.Instant;
};

const safePaymentAttemptSelection = {
  id: paymentAttempts.id,
  workspaceReservationId: paymentAttempts.workspaceReservationId,
  providerOrderId: paymentAttempts.providerOrderId,
  provider: paymentAttempts.provider,
  state: paymentAttempts.state,
  failureCode: paymentAttempts.failureCode,
  refundState: paymentAttempts.refundState,
  refundTargetValue: paymentAttempts.refundTargetValue,
  refundedAmountValue: paymentAttempts.refundedAmountValue,
  refundedAt: paymentAttempts.refundedAt,
  amountValue: paymentAttempts.amountValue,
  amountExponent: paymentAttempts.amountExponent,
  currency: paymentAttempts.currency,
  createdAt: paymentAttempts.createdAt,
  providerOrderCreatedAt: paymentAttempts.providerOrderCreatedAt,
  updatedAt: paymentAttempts.updatedAt,
} as const;

const toAdministrationPaymentAttempt = (
  attempt: SafePaymentAttemptRow
): AdministrationPaymentAttempt => ({
  id: attempt.id,
  state: attempt.state,
  refundState: attempt.refundState,
  providerOrderId:
    attempt.provider === "nexi" && attempt.providerOrderId
      ? NexiOrderIdSchema.make(attempt.providerOrderId)
      : null,
  provider: attempt.provider,
  providerLabel:
    attempt.provider === "internal" ? "Included" : "Online payment",
  stateLabel:
    attempt.failureCode === "payment_abandoned_after_provider_cutoff"
      ? "Abandoned"
      : paymentAttemptStateLabels[attempt.state],
  failureCode: attempt.failureCode,
  amount: {
    value: attempt.amountValue,
    exponent: attempt.amountExponent,
    currency: attempt.currency,
  },
  refundTarget:
    attempt.refundState === "not_required"
      ? null
      : {
          value: attempt.refundTargetValue ?? attempt.amountValue,
          exponent: attempt.amountExponent,
          currency: attempt.currency,
        },
  refundedAmount:
    attempt.refundedAmountValue === null
      ? null
      : {
          value: attempt.refundedAmountValue,
          exponent: attempt.amountExponent,
          currency: attempt.currency,
        },
  refundedAt: attempt.refundedAt ? toIsoString(attempt.refundedAt) : null,
  createdAt: toIsoString(attempt.createdAt),
  providerOrderCreatedAt: attempt.providerOrderCreatedAt?.toString() ?? null,
  updatedAt: toIsoString(attempt.updatedAt),
});

const toMoneyTotals = (
  rows: readonly {
    readonly value: string | null;
    readonly exponent: number;
    readonly currency: string;
  }[]
): readonly Money[] =>
  rows
    .map((row) => ({ ...row, value: Number(row.value ?? 0) }))
    .toSorted((left, right) => left.currency.localeCompare(right.currency));

const isWorkspaceCoworkProductTier = Schema.is(
  Schema.Literals(workspaceCoworkTiers)
);

const getFavoriteReservationProduct = (
  row:
    | { readonly kind: string | null; readonly tier: string | null }
    | undefined
): AdministrationReservationProduct | null => {
  if (
    row?.kind === "meeting-room" ||
    row?.kind === "office" ||
    row?.kind === "table"
  ) {
    return { kind: row.kind };
  }
  return row?.tier && isWorkspaceCoworkProductTier(row.tier)
    ? { kind: "cowork", tier: row.tier }
    : null;
};

/** The English label of a customer's most booked product, as the API shows it. */
const getFavoriteProductLabel = (
  row:
    | { readonly kind: string | null; readonly tier: string | null }
    | undefined
): string | null => {
  if (row?.kind === "meeting-room") return "Meeting Room";
  if (row?.kind === "table") return "Team Table";
  return row?.tier
    ? `Cowork ${row.tier[0]?.toUpperCase()}${row.tier.slice(1)}`
    : null;
};

const toCustomerMarketingConsent = (
  row:
    | (Omit<
        AdministrationCustomerMarketingConsent,
        "grantedAt" | "withdrawnAt"
      > & {
        readonly grantedAt: Temporal.Instant;
        readonly withdrawnAt: Temporal.Instant | null;
      })
    | undefined
): AdministrationCustomerMarketingConsent | null =>
  row
    ? {
        ...row,
        grantedAt: toIsoString(row.grantedAt),
        withdrawnAt: row.withdrawnAt ? toIsoString(row.withdrawnAt) : null,
      }
    : null;

const getReservationTypeLabel = (
  row: Pick<SafeReservationRow, "reservationDetails">
) => {
  if (row.reservationDetails.kind === "meeting-room") return "Meeting Room";
  if (row.reservationDetails.kind === "office") return "Private Office";
  if (row.reservationDetails.kind === "table") return "Team Table";
  return getWorkspaceProductByTier(row.reservationDetails.entryTier).label;
};

/** The 365 Workspace calendar dates ending today. */
const getReservationActivityRange = () => {
  const to = getCurrentWorkspaceDate();
  return { from: to.subtract({ days: 364 }), to };
};

const isReservationInRange = (
  reservation: DotyposReservation,
  range: AdministrationReservationDateRange,
  earlySetupDetails: EarlySetupDetailsById
) =>
  isAdministrationDateInRange(
    getReservationDate(
      reservation,
      getEarlySetupDetails(reservation, earlySetupDetails)
    ),
    range
  );

const countLinkedReservations = (input: {
  readonly linkedReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly reservations: readonly DotyposReservation[];
  readonly earlySetupDetails: EarlySetupDetailsById;
  readonly status?: DotyposReservation["status"];
}) =>
  new Set(
    input.reservations.flatMap((reservation) => {
      const id = reservation.id;
      return input.linkedReservationIds.has(id) &&
        isReservationInRange(
          reservation,
          input.range,
          input.earlySetupDetails
        ) &&
        (!input.status || reservation.status === input.status)
        ? [id]
        : [];
    })
  ).size;

type LiveReservationDetails = {
  readonly reservation: DotyposReservation | null;
  readonly customer: DotyposCustomer | null;
};

/**
 * A reservation is refunded once Nexi reports a refund for every payment that
 * required one. Any successful refund counts, including a partial one.
 */
/**
 * The withdrawal owes a refund its cancellation hasn't put on the payment
 * yet; once cancelled, the payment's own refund state carries it.
 */
const withdrawalOwesRefund = (withdrawal: ContractWithdrawal) =>
  withdrawal.refundAmount.value > 0 && withdrawal.contractCancelledAt === null;

const isReservationRefunded = (
  attempts: readonly Pick<SafePaymentAttemptRow, "provider" | "refundState">[]
) =>
  attempts.some(
    ({ provider, refundState }) =>
      provider === "nexi" && refundState === "refunded"
  ) && !attempts.some(needsNexiRefund);

const toReservationSummary = ({
  attemptRows,
  latePayment = false,
  refunded = false,
  recoveryState,
  latestPayment = null,
  live,
  now,
  row,
  withdrawal,
}: {
  readonly attemptRows: readonly SafePaymentAttemptRow[];
  readonly latePayment?: boolean;
  /** Nexi reported a refund for every payment attempt that required one. */
  readonly refunded?: boolean;
  readonly recoveryState?: LatePaymentRecoveryState;
  readonly latestPayment?: AdministrationPaymentAttempt | null;
  readonly live: LiveReservationDetails;
  /** When the live details were read, for the customer's lifecycle. */
  readonly now: Date;
  readonly row: SafeReservationRow;
  /** The customer's withdrawal from the reservation, if they withdrew. */
  readonly withdrawal?: ContractWithdrawal;
}): AdministrationReservationSummary => {
  // An early-setup booking's Dotypos start is its setup start, so show the
  // booked start beside it. Other bookings keep the provider's values as is;
  // derived starts use the provider's millisecond ISO format.
  const earlySetup = Option.fromNullishOr(live.reservation).pipe(
    Option.map((reservation) =>
      decodeBookedReservation(reservation, row.reservationDetails)
    ),
    Option.flatMap(({ setupStart, start }) => Option.all({ setupStart, start }))
  );
  const dotyposStatus = live.reservation?.status;
  return {
    id: row.id,
    ...(withdrawal && {
      withdrawal: {
        refundAmount: withdrawal.refundAmount,
        refundAmountDue: getRefundAmountDue(
          withdrawal.refundAmount,
          attemptRows.find(({ id }) => id === row.activePaymentAttemptId)
            ?.refundedAmountValue ?? null
        ),
        settlement: getWithdrawalSettlementStatus(withdrawal).settlement,
      },
    }),
    dotyposReservationId: row.dotyposReservationId,
    customerId: row.dotyposCustomerId,
    customer: live.customer
      ? describeAdministrationCustomer(live.customer, now)
      : null,
    liveDetailsAvailable: Boolean(live.reservation),
    startsAt: Option.match(earlySetup, {
      onNone: () => live.reservation?.startDate ?? null,
      onSome: ({ start }) => temporalInstantToIsoString(start),
    }),
    endsAt: live.reservation?.endDate ?? null,
    setupStartsAt: Option.match(earlySetup, {
      onNone: () => null,
      onSome: ({ setupStart }) => temporalInstantToIsoString(setupStart),
    }),
    date: live.reservation
      ? getReservationDate(live.reservation, row.reservationDetails)
      : null,
    type: row.reservationDetails.kind,
    product: getAdministrationReservationProduct(row.reservationDetails),
    typeLabel: getReservationTypeLabel(row),
    purpose: row.reservationPurpose,
    status: getAdministrationReservationStatus({
      dotyposStatus,
      failureCode: row.failureCode,
      fulfillmentState: row.fulfillmentState,
      latePayment,
      latePaymentRecovery: recoveryState,
      paymentState: row.paymentState,
      refunded,
      reservationState: row.reservationState,
      withdrawn: Boolean(withdrawal),
    }),
    ...getAdministrationReservationStatusNoteFields(
      getReservationStatusNote({
        dotyposStatus,
        failureCode: row.failureCode,
        latePayment,
        needsRefund:
          attemptRows.some(needsNexiRefund) ||
          (withdrawal !== undefined && withdrawalOwesRefund(withdrawal)),
        recoveryState,
        refunded,
        reservationState: row.reservationState,
      })
    ),
    createdAt: toIsoString(row.createdAt),
    latestPayment,
    updatedAt: toIsoString(row.updatedAt),
  };
};

const bookingStatusLabels = {
  NEW: "New",
  CONFIRMED: "Confirmed",
  CANCELLED: "Cancelled",
} as const;

/** The table Dotypos lists under a booking's table id, if any. */
const findBookingTable = (
  tables: readonly DotyposTable[],
  bookingTableId: DotyposReservation["_tableId"]
) => {
  return bookingTableId
    ? (tables.find(({ id }) => id === bookingTableId) ?? null)
    : null;
};

/** Where a booking's table stands, if Dotypos still lists the table. */
const toBookingTableLocation = (table: DotyposTable | null) => ({
  tableName: table?.name ?? null,
  tableLocation: table?.locationName ?? null,
});

/** The Workspace reservation a booking belongs to, if one links it. */
const toLinkedReservation = (row: SafeReservationRow | null) =>
  row
    ? {
        id: row.id,
        label: getReservationTypeLabel(row),
        product: getAdministrationReservationProduct(row.reservationDetails),
      }
    : null;

const toBookingSummary = ({
  booking,
  customer,
  now,
  row,
  table,
}: {
  readonly booking: DotyposReservation;
  readonly customer: DotyposCustomer | null;
  /** When the customer was read, for its lifecycle. */
  readonly now: Date;
  readonly row: SafeReservationRow | null;
  readonly table: DotyposTable | null;
}): AdministrationBookingSummary => {
  const customerId = booking._customerId;
  const tableId = booking._tableId;

  return {
    id: booking.id,
    customerId: customerId ?? null,
    customer:
      customerId && customer
        ? describeAdministrationCustomer(customer, now)
        : null,
    startsAt: getBookedStartsAt(booking, row?.reservationDetails),
    endsAt: booking.endDate,
    seats: booking.seats,
    status: booking.status,
    statusLabel: bookingStatusLabels[booking.status],
    tableId: tableId ?? null,
    ...toBookingTableLocation(table),
    linkedReservation: toLinkedReservation(row),
    createdAt: booking.created ?? null,
    updatedAt: booking.versionDate ?? null,
  };
};

/** The booking of a reservation's live Dotypos details, if it has one. */
const toLinkedBookingSummary = ({
  live,
  now,
  row,
  table,
}: {
  readonly live: LiveReservationDetails;
  readonly now: Date;
  readonly row: SafeReservationRow;
  readonly table: DotyposTable | null;
}) =>
  live.reservation && row.dotyposReservationId
    ? toBookingSummary({
        booking: { ...live.reservation, id: row.dotyposReservationId },
        customer: live.customer,
        now,
        row,
        table,
      })
    : null;

/**
 * Whether a late payment leaves the reservation needing a refund. The latest
 * recovery decides once one ran; before that, any late payment Nexi reported
 * does.
 */
const isLatePaymentRefundRequired = (
  recoveryState: LatePaymentRecoveryState | undefined,
  latePaymentEvents: readonly LatePaymentEventRow[]
) =>
  recoveryState
    ? recoveryState === "refund_required"
    : latePaymentEvents.length > 0;

type AccessGrantInstantField =
  | "scheduledStartsAt"
  | "startsAt"
  | "endsAt"
  | "createdAt"
  | "updatedAt";

type AccessGrantOptionalInstantField =
  | "provisioningStartedAt"
  | "issuedAt"
  | "failedAt";

/** A reservation's access grant as Workspace stores it. */
type StoredReservationAccessGrant = Omit<
  AdministrationReservationAccessGrant,
  "accessName" | AccessGrantInstantField | AccessGrantOptionalInstantField
> & {
  /** Null on grants created before names were stored. */
  readonly accessName: string | null;
} & {
  readonly [Field in AccessGrantInstantField]: Temporal.Instant;
} & {
  readonly [Field in AccessGrantOptionalInstantField]: Temporal.Instant | null;
};

const toNullableIsoString = (instant: Temporal.Instant | null) =>
  instant?.toString() ?? null;

const toAccessGrantDetail = (
  grant: StoredReservationAccessGrant,
  reservationId: WorkspaceReservationId
): AdministrationReservationAccessGrant => ({
  ...grant,
  accessName: getReservationAccessName({ ...grant, reservationId }),
  scheduledStartsAt: grant.scheduledStartsAt.toString(),
  startsAt: grant.startsAt.toString(),
  endsAt: grant.endsAt.toString(),
  provisioningStartedAt: toNullableIsoString(grant.provisioningStartedAt),
  issuedAt: toNullableIsoString(grant.issuedAt),
  failedAt: toNullableIsoString(grant.failedAt),
  createdAt: grant.createdAt.toString(),
  updatedAt: grant.updatedAt.toString(),
});

const getDateRangeBounds = (startDate: string, endDate: string) => {
  const start = Temporal.PlainDate.from(startDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  const end = Temporal.PlainDate.from(endDate).toZonedDateTime({
    plainTime: Temporal.PlainTime.from("00:00"),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  return {
    startsAtOrAfter: start.toInstant().toString(),
    startsBefore: end.toInstant().toString(),
  };
};

const successfulReservationCount =
  sql<number>`count(*) filter (where ${successfulReservationCondition})`.mapWith(
    Number
  );

/**
 * The reservation's customer's current marketing consent state. The customer
 * list filters and displays this one definition, so both always agree.
 */
const customerMarketingConsentState = marketingConsentState(
  workspaceReservations.dotyposCustomerId
);

/**
 * Selects every reservation of a customer who has a successful reservation
 * among the given Dotypos bookings, so the customer's aggregates keep their
 * full history.
 */
const customerWithSuccessfulReservationAmong = (
  reservationIds: readonly DotyposReservationId[]
): SQL =>
  reservationIds.length === 0
    ? sql`false`
    : sql`${workspaceReservations.dotyposCustomerId} in (
        select ${workspaceReservations.dotyposCustomerId}
        from ${workspaceReservations}
        where ${and(
          equalsAny(workspaceReservations.dotyposReservationId, reservationIds),
          successfulReservationCondition
        )}
      )`;

const reservationStatusSort = sql<string>`case
  when ${workspaceReservations.fulfillmentState} = 'failed' then 'Confirmation issue'
  when ${workspaceReservations.reservationState} = 'cancellation_failed' then 'Cancellation issue'
  when ${workspaceReservations.reservationState} = 'cancelled'
    and ${workspaceReservations.failureCode} = 'payment_abandoned_after_provider_cutoff'
    then 'Abandoned'
  when ${workspaceReservations.reservationState} = 'cancelled' then 'Cancelled'
  when ${workspaceReservations.fulfillmentState} = 'fulfilled' then 'Complete'
  when ${workspaceReservations.reservationState} = 'cancelling' then 'Cancelling'
  when ${workspaceReservations.reservationState} = 'hold_expired' then 'Expired'
  when ${workspaceReservations.fulfillmentState} = 'awaiting_delivery'
    then 'Delivering confirmation'
  when ${workspaceReservations.paymentState} = 'paid'
    or ${workspaceReservations.fulfillmentState} = 'processing'
    or ${workspaceReservations.reservationState} in ('confirming', 'confirmed')
    then 'Confirming'
  when ${workspaceReservations.paymentState} = 'pending' then 'Payment pending'
  when ${workspaceReservations.paymentState} = 'failed'
    and ${workspaceReservations.reservationState} = 'held' then 'Payment failed'
  when ${workspaceReservations.paymentState} = 'expired'
    and ${workspaceReservations.reservationState} = 'held' then 'Payment expired'
  when ${workspaceReservations.reservationState} = 'held'
    and ${workspaceReservations.paymentState} in ('not_started', 'cancelled')
    then 'Awaiting payment'
  when ${workspaceReservations.reservationState} in ('draft', 'creating_hold')
    then 'Starting'
  else 'In progress'
end`;

const reservationTypeSort = sql<string>`case
  when ${StoredReservationDetails.kind} = 'meeting-room'
    then 'Meeting Room'
  when ${StoredReservationDetails.kind} = 'table'
    then 'Team Table'
  else 'Cowork ' || initcap(${StoredReservationDetails.property("cowork", "tier")})
end`;

const excludeReservationFamily = (
  family: AdministrationReservationFamily | undefined
) =>
  family === undefined
    ? undefined
    : sql`${StoredReservationDetails.kind} is distinct from ${family}`;

const getReservationOrderBy = (input: {
  readonly direction?: AdministrationReservationSortDirection;
  readonly sort?: Exclude<AdministrationReservationSort, "date">;
}) => {
  const order = input.direction === "asc" ? asc : desc;
  const fields = {
    created: workspaceReservations.createdAt,
    reservation: reservationTypeSort,
    status: reservationStatusSort,
  } as const;
  const field = fields[input.sort ?? "created"];
  return [order(field), order(workspaceReservations.id)] as const;
};

const buildTimeline = (row: SafeReservationRow) => {
  const items: AdministrationTimelineItem[] = [
    {
      id: "workflow-created",
      event: { source: "reservation", kind: "workflow_created" },
      title: "Checkout workflow created",
      description: "Deskohub created the local reservation workflow.",
      occurredAt: toIsoString(row.createdAt),
      tone: "neutral",
    },
  ];
  const add = (
    id: string,
    kind: AdministrationReservationTimelineEvent["kind"],
    title: string,
    description: string,
    occurredAt: Temporal.Instant | null,
    tone: AdministrationTimelineItem["tone"]
  ) => {
    if (occurredAt) {
      items.push({
        id,
        event: { source: "reservation", kind },
        title,
        description,
        occurredAt: toIsoString(occurredAt),
        tone,
      });
    }
  };
  add(
    "reservation-created",
    "reservation_held",
    "Reservation held",
    "The booking was held for the customer.",
    row.reservationCreatedAt,
    "neutral"
  );
  add(
    "payment-paid",
    "payment_recorded",
    "Payment recorded by Deskohub",
    "Deskohub verified the provider payment and marked the reservation paid.",
    row.paidAt,
    "positive"
  );
  add(
    "reservation-confirmed",
    "reservation_confirmed",
    "Reservation confirmed",
    "The reservation was confirmed.",
    row.reservationConfirmedAt,
    "positive"
  );
  add(
    "fulfilled",
    "access_delivered",
    "Customer access sent",
    "The customer confirmation was delivered.",
    row.fulfilledAt,
    "positive"
  );
  add(
    "fulfillment-failed",
    "confirmation_failed",
    "Customer confirmation failed",
    "The confirmation could not be completed.",
    row.fulfillmentFailedAt,
    "warning"
  );
  add(
    "hold-expired",
    "hold_expired",
    "Reservation hold expired",
    "The held reservation reached its expiry time.",
    row.reservationHoldExpiredAt,
    "warning"
  );
  add(
    "cancelled",
    "hold_cancelled",
    "Reservation cancelled",
    "The held reservation was cancelled.",
    row.reservationCancelledAt,
    "warning"
  );
  return items.toSorted((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt)
  );
};

// These timeline and operator notices refer to Nexi refunds. Fio
// reconciliation is projected from the movement evidence instead.
const nexiLatePaymentAttempt = and(
  eq(latePaymentRecoveries.paymentAttemptId, paymentAttempts.id),
  eq(paymentAttempts.provider, "nexi")
);

const latePaymentRecoverySelection = {
  paymentAttemptId: latePaymentRecoveries.paymentAttemptId,
  reservationId: latePaymentRecoveries.workspaceReservationId,
  state: latePaymentRecoveries.state,
  failureCode: latePaymentRecoveries.failureCode,
  verifiedPaidAt: latePaymentRecoveries.verifiedPaidAt,
  completedAt: latePaymentRecoveries.completedAt,
} as const;

const latePaymentSelection = {
  eventId: webhookEvents.eventId,
  receivedAt: webhookEvents.receivedAt,
  reservationId: workspaceReservations.id,
} as const;

const latePaymentCondition = (
  reservationIds: readonly WorkspaceReservationId[]
) =>
  and(
    equalsAny(workspaceReservations.id, reservationIds),
    eq(webhookEvents.errorCode, "nexi_webhook_late_payment")
  );

/** The facts the reservation detail decides a restore from. */
type ReservationRestorationSource = {
  readonly accessGrant: Pick<StoredReservationAccessGrant, "state"> | null;
  readonly attemptRows: readonly SafePaymentAttemptRow[];
  readonly cancellationEmailSentAt: Temporal.Instant | null;
  readonly checkoutSessionKey: CheckoutSessionKey;
  readonly live: LiveReservationDetails;
  readonly row: SafeReservationRow;
};

/**
 * The access span of a reservation restorable apart from its checkout
 * session, from the span Dotypos holds, as the restore reads it. None when
 * Dotypos can't read the booking now, so the restore would fail now too.
 */
const loadRestorableAccess = ({
  live,
  row,
}: Pick<ReservationRestorationSource, "live" | "row">): Effect.Effect<
  Option.Option<{ readonly reservedUntil: Temporal.Instant }>
> =>
  Option.fromNullishOr(live.reservation).pipe(
    Option.filter(() =>
      canRestoreReservation(row, { hasActiveSuccessor: false })
    ),
    Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (reservation) =>
        getDotyposReservationAccessTiming({
          reservationId: row.id,
          reservation: decodeBookedReservation(
            reservation,
            row.reservationDetails
          ),
        }).pipe(Effect.option),
    })
  );

const getReservationRestoration = (
  input: Pick<
    ReservationRestorationSource,
    "accessGrant" | "attemptRows" | "cancellationEmailSentAt"
  > & {
    readonly access: { readonly reservedUntil: Temporal.Instant };
    readonly now: Temporal.Instant;
  }
): Omit<AdministrationReservationRestoration, "issuesNewInvoice"> => ({
  cancellationEmailRecorded: input.cancellationEmailSentAt !== null,
  // An ended reservation needs no access; the grant state can't change that.
  issuesNewAccess:
    getRestoredReservationAccess(input.accessGrant, input.access, input.now) !==
    "not_needed",
  ...getRestorationRefund(input.attemptRows),
});

export class AdministrationService extends Context.Service<
  AdministrationService,
  {
    readonly loadOverviewSource: () => Effect.Effect<
      AdministrationOverviewSource,
      EffectDrizzleQueryError
    >;
    readonly loadOverview: (
      source: AdministrationOverviewSource
    ) => Effect.Effect<AdministrationOverview, EffectDrizzleQueryError>;
    /**
     * Reservations with a paid Nexi attempt awaiting refund work, or a
     * customer's withdrawal owing a refund that its cancellation hasn't
     * marked yet.
     */
    readonly countReservationsNeedingRefund: () => Effect.Effect<
      number,
      EffectDrizzleQueryError
    >;
    readonly listReservations: (input: ReservationListInput) => Effect.Effect<
      AdministrationReservationPage & {
        readonly dateFilterUnavailable: boolean;
        readonly dateSortUnavailable: boolean;
      },
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /**
     * Every reservation the list filters match, in list order, for a file
     * export. Where the list would show Dotypos details as unavailable, the
     * export fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportReservations: (
      input: AdministrationReservationExportInput
    ) => Effect.Effect<
      readonly AdministrationReservationSummary[],
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadReservation: (
      id: WorkspaceReservationId,
      relatedReservations?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationReservationDetail | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationProduct: (
      id: WorkspaceReservationId
    ) => Effect.Effect<
      AdministrationReservationProduct | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly findReservationId: (
      identifier: string
    ) => Effect.Effect<WorkspaceReservationId | null, EffectDrizzleQueryError>;
    readonly listBookings: (
      input: AdministrationBookingListInput
    ) => Effect.Effect<
      AdministrationBookingPage,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBooking: (
      id: DotyposReservationId
    ) => Effect.Effect<
      AdministrationBookingDetail | null,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBookingBreadcrumb: (
      id: DotyposReservationId
    ) => Effect.Effect<
      { readonly startsAt: string; readonly tableName: string | null } | null,
      EffectDrizzleQueryError | DotyposReadFailure
    >;
    readonly listCustomers: (
      input: AdministrationCustomerListInput
    ) => Effect.Effect<
      {
        readonly dateFilterUnavailable: boolean;
        readonly items: readonly AdministrationCustomerSummary[];
        readonly page: number;
        readonly pageCount: number;
        readonly total: number;
      },
      EffectDrizzleQueryError
    >;
    /**
     * Every customer the list filters match, in list order, for a file export.
     * Where the list would show Dotypos details as unavailable, the export
     * fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportCustomers: (
      input: AdministrationCustomerExportInput
    ) => Effect.Effect<
      readonly AdministrationCustomerSummary[],
      EffectDrizzleQueryError | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservations: (
      input: CustomerReservationsInput
    ) => Effect.Effect<
      AdministrationReservationPage,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadCustomerActivity: (
      customerId: DotyposCustomerId,
      options?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /** Same bounded history as the dashboard, failing instead of degrading provider reads. */
    readonly loadCustomerActivityStrict: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservationActivity: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerReservationActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationActivity: () => Effect.Effect<
      AdministrationReservationActivity,
      EffectDrizzleQueryError
    >;
    readonly listOrders: IPaymentAdministrationService["listOrders"];
    readonly loadOrder: IPaymentAdministrationService["loadOrder"];
    readonly listOperations: IPaymentAdministrationService["listOperations"];
    readonly loadOperation: IPaymentAdministrationService["loadOperation"];
  }
>()("@deskohub-workspace/administration/AdministrationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const dotypos = yield* DotyposService;
      const reservationHistory = yield* PostHogReservationHistory;
      const paymentAdministration = yield* PaymentAdministrationService;
      const reservationAuthors = yield* ReservationAuthorDirectory;
      const reservations = yield* WorkspaceReservationRepository;
      const customerDirectory = yield* AdministrationCustomerDirectory;
      const reservationInvoices = yield* ReservationInvoiceService;

      /**
       * Whether restoring the reservation reissues its cancelled invoice, as
       * the restore plans it. An unreadable invoice or a failed read issues
       * none, so the preview promises none.
       */
      const isInvoiceReissuedOnRestore = (
        reservationId: WorkspaceReservationId
      ) =>
        reservationInvoices.planRestoredInvoice({ reservationId }).pipe(
          Effect.map((plan) => plan.kind === "reissue"),
          Effect.catch((cause) =>
            Effect.logWarning(
              "The restore preview could not read the reservation's cancelled invoice.",
              cause
            ).pipe(Effect.as(false))
          )
        );

      const loadLiveReservation = Effect.fn(
        "AdministrationService.loadLiveReservation"
      )((row: SafeReservationRow): Effect.Effect<LiveReservationDetails> => {
        const loadCustomer = dotypos.getCustomer(row.dotyposCustomerId).pipe(
          Effect.map(
            (customer): LiveReservationDetails => ({
              reservation: null,
              customer: Option.getOrNull(customer),
            })
          ),
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Live customer details unavailable", {
                cause,
                workspaceReservationId: row.id,
              }).pipe(
                Effect.as({ reservation: null, customer: null } as const)
              );
            })
          )
        );

        if (!row.dotyposReservationId) return loadCustomer;

        return dotypos.getReservation(row.dotyposReservationId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => loadCustomer,
              onSome: ({ customer, reservation }) =>
                Effect.succeed<LiveReservationDetails>({
                  customer,
                  reservation,
                }),
            })
          ),
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Live booking details unavailable", {
                cause,
                workspaceReservationId: row.id,
              }).pipe(Effect.andThen(loadCustomer));
            })
          )
        );
      });

      const loadAuthor = Effect.fn("AdministrationService.loadAuthor")(
        function* (
          accountId: CustomerAccountId,
          customerId: DotyposCustomerId
        ) {
          const author = (yield* reservationAuthors.describe([accountId])).get(
            accountId
          );
          if (!author) return { kind: "unavailable" } as const;
          if (isCustomerOwnAuthor(author, customerId)) return null;
          if (author.kind === "deleted") return { kind: "deleted" } as const;
          const customer = author.dotyposCustomerId
            ? (yield* customerDirectory.findMany([
                author.dotyposCustomerId,
              ])).get(author.dotyposCustomerId)
            : undefined;
          const name: AdministrationCustomerName =
            customer && author.dotyposCustomerId
              ? nameAdministrationCustomer(customer, yield* DateTime.nowAsDate)
              : {
                  displayName: unnamedCustomerDisplayName,
                  hasName: false,
                  lifecycle: "active",
                };
          return {
            kind: "account",
            customerId: author.dotyposCustomerId,
            ...name,
            // An inactive customer's contacts are never shown. The contract
            // requires a string, so the login email becomes empty.
            email: name.lifecycle === "active" ? author.email : "",
          } as const;
        },
        (effect, accountId) =>
          effect.pipe(
            Effect.catch(
              passControlFlowThrough((cause) => {
                return Effect.logWarning("Reservation author unavailable", {
                  cause,
                  accountId,
                }).pipe(Effect.as({ kind: "unavailable" } as const));
              })
            )
          )
      );

      const loadLiveReservations = Effect.fn(
        "AdministrationService.loadLiveReservations"
      )(function* <E = never>(
        rows: readonly SafeReservationRow[],
        knownReservations:
          | ReadonlyMap<DotyposReservationId, DotyposReservation>
          | undefined,
        policy: ProviderReadPolicy<E>
      ) {
        const missingReservationIds = rows.flatMap((row) =>
          row.dotyposReservationId &&
          !knownReservations?.has(row.dotyposReservationId)
            ? [row.dotyposReservationId]
            : []
        );
        const loadedReservations = yield* dotypos
          .getReservationsByIds(missingReservationIds, {
            concurrency: 3,
            ...(policy.kind === "degrade" && {
              onBatchFailure: (cause) =>
                degradeProviderRead.recover(
                  {
                    cause,
                    message: "Live booking details unavailable",
                    source: "booking-details",
                  },
                  undefined
                ),
            }),
          })
          .pipe(
            Effect.catch(
              recoverProviderRead(
                policy,
                {
                  message: "Live booking details unavailable",
                  source: "booking-details",
                },
                new Map<DotyposReservationId, DotyposReservation>()
              )
            )
          );
        const reservationsById = new Map([
          ...(knownReservations ?? []),
          ...loadedReservations,
        ]);
        const customerIds = [
          ...new Set(
            rows.map((row) => {
              const reservation = row.dotyposReservationId
                ? reservationsById.get(row.dotyposReservationId)
                : undefined;
              return reservation?._customerId ?? row.dotyposCustomerId;
            })
          ),
        ];
        const customersById = yield* customerDirectory.findMany(
          customerIds,
          policy
        );

        return rows.map((row) => {
          const reservation = row.dotyposReservationId
            ? (reservationsById.get(row.dotyposReservationId) ?? null)
            : null;
          const customerId = reservation?._customerId ?? row.dotyposCustomerId;
          return {
            live: {
              reservation,
              customer: customersById.get(customerId) ?? null,
            },
            row,
          };
        });
      });

      const enrichRows = Effect.fn("AdministrationService.enrichRows")(
        function* <E = never>(
          rows: readonly SafeReservationRow[],
          knownReservations?: ReadonlyMap<
            DotyposReservationId,
            DotyposReservation
          >,
          policy: ProviderReadPolicy<E> = degradeProviderRead
        ) {
          if (rows.length === 0) return [];
          const {
            attemptRows,
            latePaymentRows,
            liveRows,
            recoveryRows,
            withdrawalRows,
          } = yield* Effect.all(
            {
              withdrawalRows: db
                .select()
                .from(contractWithdrawals)
                .where(
                  and(
                    eq(contractWithdrawals.contractKind, "reservation"),
                    equalsAny(
                      contractWithdrawals.contractId,
                      rows.map(({ id }) => id)
                    )
                  )
                ),
              attemptRows: db
                .select(safePaymentAttemptSelection)
                .from(paymentAttempts)
                .where(
                  equalsAny(
                    paymentAttempts.workspaceReservationId,
                    rows.map(({ id }) => id)
                  )
                )
                .orderBy(desc(paymentAttempts.createdAt)),
              latePaymentRows: db
                .select(latePaymentSelection)
                .from(webhookEvents)
                .innerJoin(
                  paymentAttempts,
                  eq(webhookEvents.paymentAttemptId, paymentAttempts.id)
                )
                .innerJoin(
                  workspaceReservations,
                  eq(
                    workspaceReservations.id,
                    paymentAttempts.workspaceReservationId
                  )
                )
                .where(latePaymentCondition(rows.map(({ id }) => id))),
              recoveryRows: db
                .select(latePaymentRecoverySelection)
                .from(latePaymentRecoveries)
                .innerJoin(paymentAttempts, nexiLatePaymentAttempt)
                .where(
                  equalsAny(
                    latePaymentRecoveries.workspaceReservationId,
                    rows.map(({ id }) => id)
                  )
                )
                .orderBy(asc(latePaymentRecoveries.createdAt)),
              liveRows: loadLiveReservations(rows, knownReservations, policy),
            },
            { concurrency: 3 }
          );
          const latePaymentReservationIds = new Set(
            latePaymentRows.map(({ reservationId }) => reservationId)
          );
          const attemptsByReservation = Map.groupBy(
            attemptRows,
            ({ workspaceReservationId }) => workspaceReservationId
          );
          const recoveryByReservation = new Map(
            recoveryRows.map((recovery) => [recovery.reservationId, recovery])
          );
          const withdrawalByReservation = new Map(
            withdrawalRows.map((withdrawal) => [
              withdrawal.contractId,
              toContractWithdrawal(withdrawal),
            ])
          );
          const latestPaymentByReservation = new Map<
            WorkspaceReservationId | null,
            AdministrationPaymentAttempt
          >();
          for (const attempt of attemptRows) {
            if (
              !latestPaymentByReservation.has(attempt.workspaceReservationId)
            ) {
              latestPaymentByReservation.set(
                attempt.workspaceReservationId,
                toAdministrationPaymentAttempt(attempt)
              );
            }
          }

          const now = yield* DateTime.nowAsDate;
          return liveRows.map(({ live, row }) => {
            const attempts = attemptsByReservation.get(row.id) ?? [];
            return toReservationSummary({
              attemptRows: attempts,
              latestPayment: latestPaymentByReservation.get(row.id) ?? null,
              latePayment: recoveryByReservation.has(row.id)
                ? recoveryByReservation.get(row.id)?.state === "refund_required"
                : latePaymentReservationIds.has(row.id),
              recoveryState: recoveryByReservation.get(row.id)?.state,
              refunded: isReservationRefunded(attempts),
              live,
              now,
              row,
              withdrawal: withdrawalByReservation.get(row.id),
            });
          });
        }
      );

      const loadBookingTables = () =>
        dotypos.getTables().pipe(
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Booking table details unavailable", {
                cause,
              }).pipe(Effect.as([] as const));
            })
          )
        );

      /**
       * Keeps the bookings whose booked start falls in the range. Only a
       * booking that early setup would hold from the previous date can
       * change date, so only those read their stored details.
       */
      const keepBookedInRange = Effect.fn(
        "AdministrationService.keepBookedInRange"
      )(function* (
        reservations: ReadonlyMap<DotyposReservationId, DotyposReservation>,
        range: AdministrationReservationDateRange
      ) {
        const shiftedIds = [...reservations].flatMap(([id, reservation]) =>
          isHeldFromPreviousDateWithEarlySetup(reservation) ? [id] : []
        );
        if (shiftedIds.length === 0) return reservations;
        const detailsById = yield* loadEarlySetupDetails(db, shiftedIds);
        // The other bookings' held date is their booked date, which the
        // held bounds already keep in the range.
        const shifted = new Set(shiftedIds);
        return new Map(
          [...reservations].filter(
            ([id, reservation]) =>
              !shifted.has(id) ||
              isAdministrationDateInRange(
                getReservationDate(reservation, detailsById.get(id)),
                range
              )
          )
        );
      });

      /**
       * The Dotypos bookings whose booked start falls in the range, by ID, in
       * Dotypos start order. Dotypos holds an early-setup meeting room from
       * before its booked start, so the read starts that much earlier.
       */
      const loadReservationRangeMap = <E = never>(
        range: AdministrationReservationDateRange | undefined,
        policy: ProviderReadPolicy<E> = degradeProviderRead
      ) => {
        if (!range) return Effect.succeed(undefined);
        return dotypos
          .listReservations({
            ...getAdministrationReservationHeldRangeBounds(range),
            order: "startDateAscending",
          })
          .pipe(
            Effect.map(
              (reservations) =>
                new Map(
                  reservations.map(
                    (reservation) => [reservation.id, reservation] as const
                  )
                )
            ),
            Effect.catch(
              recoverProviderRead(
                policy,
                {
                  annotations: range,
                  message: "Reservation date filter unavailable",
                  source: "booking-dates",
                },
                null
              )
            ),
            Effect.flatMap((reservations) =>
              reservations
                ? keepBookedInRange(reservations, range)
                : Effect.succeed(reservations)
            )
          );
      };

      /**
       * The IDs of bookings given in Dotypos start order, earliest first, in
       * booked-start order in the direction. Early setup holds a meeting room
       * from before its booked start, so Dotypos start order can put it ahead
       * of a booking that starts in between.
       */
      const orderByBookedStart = Effect.fn(
        "AdministrationService.orderByBookedStart"
      )(function* (
        bookings: readonly (DotyposReservation & {
          readonly id: DotyposReservationId;
        })[],
        direction: AdministrationReservationExportInput["direction"]
      ) {
        const earlySetupDetails = yield* loadEarlySetupDetails(
          db,
          getEarlySetupOrderCandidates(bookings).map(({ id }) => id)
        );
        const ids = sortByBookedStart(bookings, earlySetupDetails).map(
          ({ id }) => id
        );
        return direction === "asc" ? ids : ids.toReversed();
      });

      const loadReservationDateOrder = Effect.fn(
        "AdministrationService.loadReservationDateOrder"
      )(function* <E>(
        input: AdministrationReservationExportInput,
        hasDateRange: boolean,
        dateReservations:
          | ReadonlyMap<DotyposReservationId, DotyposReservation>
          | null
          | undefined,
        policy: ProviderReadPolicy<E>
      ) {
        if (hasDateRange) {
          if (!dateReservations) return null;
          return yield* orderByBookedStart(
            [...dateReservations].map(([id, reservation]) => ({
              ...reservation,
              id,
            })),
            input.direction
          );
        }
        const bookings = yield* dotypos
          .listReservations({
            ...(input.customerId && { customerId: input.customerId }),
            order:
              input.direction === "asc"
                ? "startDateAscending"
                : "startDateDescending",
          })
          .pipe(
            Effect.catch(
              recoverProviderRead(
                policy,
                {
                  message: "Reservation date sorting unavailable",
                  source: "booking-dates",
                },
                null
              )
            )
          );
        if (!bookings) return null;
        // Dotypos ordered them in the requested direction.
        return yield* orderByBookedStart(
          input.direction === "asc" ? bookings : bookings.toReversed(),
          input.direction
        );
      });

      const countReservationsNeedingRefund = Effect.fn(
        "AdministrationService.countReservationsNeedingRefund"
      )(function* () {
        const [row] = yield* db
          .select({ value: count() })
          .from(workspaceReservations)
          .where(reservationStatusCondition("needs_refund"));
        return Number(row?.value ?? 0);
      });

      /**
       * The SQL condition of the list filters, with the Dotypos bookings that
       * decide date filtering and, for the date sort, the provider order.
       */
      const loadReservationListScope = Effect.fn(
        "AdministrationService.loadReservationListScope"
      )(function* <E = never>(
        input: AdministrationReservationExportInput &
          ReservationFamilyExclusion,
        policy: ProviderReadPolicy<E> = degradeProviderRead
      ) {
        const dateRange = getAdministrationReservationDateRange(input);
        const dateReservations = yield* loadReservationRangeMap(
          dateRange,
          policy
        );
        const conditions: (SQL | undefined)[] = [
          input.includePassDays
            ? undefined
            : isNull(workspaceReservations.passId),
          excludeReservationFamily(input.excludedType),
        ];
        if (input.customerId) {
          conditions.push(
            eq(workspaceReservations.dotyposCustomerId, input.customerId)
          );
        }
        if (input.status)
          conditions.push(reservationStatusCondition(input.status));
        if (input.type) {
          conditions.push(
            sql`${StoredReservationDetails.kind} = ${input.type}`
          );
        }
        if (dateRange) {
          const ids = dateReservations ? [...dateReservations.keys()] : [];
          conditions.push(
            ids.length > 0
              ? equalsAny(workspaceReservations.dotyposReservationId, ids)
              : sql`false`
          );
        }
        const orderedProviderIds =
          input.sort === "date"
            ? yield* loadReservationDateOrder(
                input,
                Boolean(dateRange),
                dateReservations,
                policy
              )
            : undefined;
        return {
          dateRange,
          dateReservations,
          orderedProviderIds,
          where: and(...conditions),
        };
      });

      /**
       * The matching rows in list order: one page of them, or every row when
       * no page is given.
       */
      const selectReservationListRows = Effect.fn(
        "AdministrationService.selectReservationListRows"
      )(function* ({
        direction,
        orderedProviderIds,
        page,
        sort,
        where,
      }: Pick<AdministrationReservationExportInput, "direction" | "sort"> & {
        readonly orderedProviderIds:
          | readonly DotyposReservationId[]
          | null
          | undefined;
        readonly page?: { readonly offset: number; readonly pageSize: number };
        readonly where: SQL | undefined;
      }) {
        if (orderedProviderIds) {
          const references = yield* db
            .select({
              id: workspaceReservations.id,
              externalId: workspaceReservations.dotyposReservationId,
            })
            .from(workspaceReservations)
            .where(where);
          const pageIds = getAdministrationExternalOrderPageIds({
            offset: page?.offset ?? 0,
            orderedExternalIds: orderedProviderIds,
            pageSize: page?.pageSize ?? references.length,
            references,
          });
          const pageRows =
            pageIds.length === 0
              ? []
              : yield* db
                  .select(safeReservationSelection)
                  .from(workspaceReservations)
                  .where(equalsAny(workspaceReservations.id, pageIds))
                  .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
          const rowById = new Map(pageRows.map((row) => [row.id, row]));
          return pageIds.flatMap((id) => {
            const row = rowById.get(id);
            return row ? [row] : [];
          });
        }
        const rows = db
          .select(safeReservationSelection)
          .from(workspaceReservations)
          .where(where)
          .orderBy(
            ...getReservationOrderBy({
              direction,
              sort: sort === "date" ? "created" : sort,
            })
          );
        const selected = yield* page
          ? rows.limit(page.pageSize).offset(page.offset)
          : rows;
        return yield* StoredReservationDetails.decodeRows(selected);
      });

      const listReservations = Effect.fn(
        "AdministrationService.listReservations"
      )(function* (input: ReservationListInput) {
        const pageSize = input.pageSize ?? reservationPageSize;
        const { dateRange, dateReservations, orderedProviderIds, where } =
          yield* loadReservationListScope(input);

        const countRows = yield* db
          .select({ value: count() })
          .from(workspaceReservations)
          .where(where);
        const total = Number(countRows[0]?.value ?? 0);
        const pagination = getAdministrationPagination({
          pageSize,
          requestedPage: input.page,
          total,
        });
        const rows = yield* selectReservationListRows({
          direction: input.direction,
          orderedProviderIds,
          page: { offset: pagination.offset, pageSize },
          sort: input.sort,
          where,
        });
        return {
          items: yield* enrichRows(rows, dateReservations ?? undefined),
          page: pagination.page,
          pageCount: pagination.pageCount,
          total,
          dateFilterUnavailable: Boolean(
            dateRange && dateReservations === null
          ),
          dateSortUnavailable:
            input.sort === "date" && orderedProviderIds === null,
        };
      });

      const exportReservations = Effect.fn(
        "AdministrationService.exportReservations"
      )(function* (input: AdministrationReservationExportInput) {
        const { dateReservations, orderedProviderIds, where } =
          yield* loadReservationListScope(input, failProviderRead);
        const rows = yield* selectReservationListRows({
          direction: input.direction,
          orderedProviderIds,
          sort: input.sort,
          where,
        });
        yield* Effect.annotateCurrentSpan({ reservationCount: rows.length });
        return yield* enrichRows(
          rows,
          dateReservations ?? undefined,
          failProviderRead
        );
      });

      /**
       * Up to four other Workspace reservations whose bookings Dotypos lists
       * on the live booking's date. A reservation without a live booking has
       * none.
       */
      const loadSameDateRows = Effect.fnUntraced(function* (
        row: SafeReservationRow,
        liveReservation: DotyposReservation | null,
        excludedType: AdministrationReservationFamily | undefined
      ) {
        if (!liveReservation) return [];
        const date = getReservationDate(
          liveReservation,
          row.reservationDetails
        );
        const dateReservations = yield* loadReservationRangeMap({
          from: date,
          to: date,
        });
        const reservationIds = dateReservations
          ? [...dateReservations.keys()].filter(
              (reservationId) => reservationId !== row.dotyposReservationId
            )
          : [];
        if (reservationIds.length === 0) return [];
        return yield* db
          .select(safeReservationSelection)
          .from(workspaceReservations)
          .where(
            and(
              inArray(
                workspaceReservations.dotyposReservationId,
                reservationIds
              ),
              excludeReservationFamily(excludedType)
            )
          )
          .orderBy(desc(workspaceReservations.updatedAt))
          .limit(4)
          .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
      });

      /**
       * What restoring the reservation would do, or null when it can't be
       * restored. Only a reservation restorable apart from its checkout
       * session needs the successor lookup.
       */
      const loadRestoration = Effect.fn(
        "AdministrationService.loadRestoration"
      )((input: ReservationRestorationSource) =>
        loadRestorableAccess(input).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.succeed<Omit<
                  AdministrationReservationRestoration,
                  "issuesNewInvoice"
                > | null>(null),
              onSome: (access) =>
                reservations
                  .findCurrentByCheckoutSessionKey(input.checkoutSessionKey)
                  .pipe(
                    Effect.map((successor) =>
                      canRestoreReservation(input.row, {
                        hasActiveSuccessor: successor !== null,
                      })
                        ? getReservationRestoration({
                            ...input,
                            access,
                            now: Temporal.Now.instant(),
                          })
                        : null
                    )
                  ),
            })
          )
        )
      );

      const loadReservation = Effect.fn(
        "AdministrationService.loadReservation"
      )(function* (
        id: WorkspaceReservationId,
        relatedReservations?: ReservationFamilyExclusion
      ) {
        const [reservationRow] = yield* db
          .select({
            ...safeReservationSelection,
            authorAccountId: workspaceReservations.authorAccountId,
            passId: workspaceReservations.passId,
            cancellationEmailSentAt:
              workspaceReservations.cancellationEmailSentAt,
            checkoutSessionKey: workspaceReservations.checkoutSessionKey,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, id))
          .limit(1)
          .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
        if (!reservationRow) return null;
        const {
          authorAccountId,
          cancellationEmailSentAt,
          checkoutSessionKey,
          passId,
          ...row
        } = reservationRow;

        const {
          accessRows,
          applicationRows,
          attemptRows,
          author,
          history,
          latePaymentRows,
          recoveryRows,
          live,
          orders,
          otherRows,
          tables,
          withdrawalRows,
        } = yield* Effect.all(
          {
            withdrawalRows: db
              .select()
              .from(contractWithdrawals)
              .where(
                and(
                  eq(contractWithdrawals.contractKind, "reservation"),
                  eq(contractWithdrawals.contractId, row.id)
                )
              )
              .limit(1),
            accessRows: db
              .select({
                id: reservationAccessGrants.id,
                state: reservationAccessGrants.state,
                provider: reservationAccessGrants.provider,
                credentialType: reservationAccessGrants.credentialType,
                deviceId: reservationAccessGrants.deviceId,
                providerCredentialId:
                  reservationAccessGrants.providerCredentialId,
                accessName: reservationAccessGrants.accessName,
                scheduledStartsAt:
                  reservationAccessGrants.scheduledAccessStartsAt,
                startsAt: reservationAccessGrants.accessStartsAt,
                endsAt: reservationAccessGrants.accessEndsAt,
                provisioningStartedAt:
                  reservationAccessGrants.provisioningStartedAt,
                issuedAt: reservationAccessGrants.issuedAt,
                failedAt: reservationAccessGrants.failedAt,
                failureCode: reservationAccessGrants.failureCode,
                createdAt: reservationAccessGrants.createdAt,
                updatedAt: reservationAccessGrants.updatedAt,
              })
              .from(reservationAccessGrants)
              .where(eq(reservationAccessGrants.workspaceReservationId, row.id))
              .limit(1),
            applicationRows: db
              .select({
                id: discountApplications.id,
                label: discountApplications.label,
                staffLabel: discountApplications.staffLabel,
                appliedAmountValue: discountApplications.appliedAmountValue,
                appliedAmountExponent:
                  discountApplications.appliedAmountExponent,
                appliedAmountCurrency:
                  discountApplications.appliedAmountCurrency,
              })
              .from(discountApplications)
              .where(eq(discountApplications.workspaceReservationId, row.id))
              .orderBy(discountApplications.sequence),
            attemptRows: db
              .select(safePaymentAttemptSelection)
              .from(paymentAttempts)
              .where(eq(paymentAttempts.workspaceReservationId, row.id))
              .orderBy(paymentAttempts.createdAt),
            author: loadAuthor(authorAccountId, row.dotyposCustomerId),
            history: reservationHistory.load(row.id),
            latePaymentRows: db
              .select(latePaymentSelection)
              .from(webhookEvents)
              .innerJoin(
                paymentAttempts,
                eq(webhookEvents.paymentAttemptId, paymentAttempts.id)
              )
              .innerJoin(
                workspaceReservations,
                eq(
                  workspaceReservations.id,
                  paymentAttempts.workspaceReservationId
                )
              )
              .where(latePaymentCondition([row.id]))
              .orderBy(webhookEvents.receivedAt),
            recoveryRows: db
              .select(latePaymentRecoverySelection)
              .from(latePaymentRecoveries)
              .innerJoin(paymentAttempts, nexiLatePaymentAttempt)
              .where(eq(latePaymentRecoveries.workspaceReservationId, row.id))
              .orderBy(latePaymentRecoveries.createdAt),
            live: loadLiveReservation(row),
            orders: paymentAdministration.loadReservationOrders(row.id),
            tables: loadBookingTables(),
            otherRows: db
              .select(safeReservationSelection)
              .from(workspaceReservations)
              .where(
                and(
                  eq(
                    workspaceReservations.dotyposCustomerId,
                    row.dotyposCustomerId
                  ),
                  sql`${workspaceReservations.id} <> ${row.id}`,
                  excludeReservationFamily(relatedReservations?.excludedType)
                )
              )
              .orderBy(desc(workspaceReservations.updatedAt))
              .limit(4)
              .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
          },
          { concurrency: 9 }
        );

        const sameDateRows = yield* loadSameDateRows(
          row,
          live.reservation,
          relatedReservations?.excludedType
        );

        const { otherCustomerReservations, sameDateReservations } =
          yield* Effect.all(
            {
              otherCustomerReservations: enrichRows(otherRows),
              sameDateReservations: enrichRows(sameDateRows),
            },
            { concurrency: 2 }
          );

        const attempts = attemptRows.map(toAdministrationPaymentAttempt);
        const refunded = isReservationRefunded(attemptRows);
        const recoveryState = recoveryRows.at(-1)?.state;
        const latePayment = isLatePaymentRefundRequired(
          recoveryState,
          latePaymentRows
        );
        const accessGrant = accessRows[0] ?? null;
        const [withdrawalRow] = withdrawalRows;
        const withdrawal = withdrawalRow
          ? toContractWithdrawal(withdrawalRow)
          : null;
        const invoice = yield* readReservationInvoiceStanding(db, row.id);
        const restoration = passId
          ? null
          : yield* loadRestoration({
              accessGrant,
              attemptRows,
              cancellationEmailSentAt,
              checkoutSessionKey,
              live,
              row,
            });

        const now = yield* DateTime.nowAsDate;
        return {
          author,
          reservation: toReservationSummary({
            attemptRows,
            latestPayment: attempts.at(-1) ?? null,
            latePayment,
            recoveryState,
            refunded,
            live,
            now,
            row,
            withdrawal: withdrawal ?? undefined,
          }),
          booking: toLinkedBookingSummary({
            live,
            now,
            row,
            table: findBookingTable(tables, live.reservation?._tableId),
          }),
          lifecycle: getAdministrationReservationLifecycle({
            dotyposStatus: live.reservation?.status,
            failureCode: row.failureCode,
            fulfillmentState: row.fulfillmentState,
            latePayment,
            latePaymentRecovery: recoveryState,
            paymentState: row.paymentState,
            refunded,
            reservationState: row.reservationState,
          }),
          operatorNotice: getReservationOperatorNotice({
            failureCode: row.failureCode,
            latePayment,
            recoveryState,
            refunded,
          }),
          timeline: mergeReservationHistory({
            durable: [
              ...buildTimeline(row),
              ...buildPaymentAttemptTimeline(attempts, orders),
              ...buildLatePaymentTimeline(latePaymentRows),
              ...buildLatePaymentRecoveryTimeline(recoveryRows),
              ...getOrderTimeline(orders),
            ],
            history,
          }),
          paymentAttempts: attempts,
          orders,
          discounts: applicationRows.map((application) => ({
            id: application.id,
            label: application.staffLabel ?? application.label,
            amount: {
              value: application.appliedAmountValue,
              exponent: application.appliedAmountExponent,
              currency: application.appliedAmountCurrency,
            },
          })),
          accessGrant: accessGrant && toAccessGrantDetail(accessGrant, row.id),
          otherCustomerReservations,
          sameDateReservations,
          references: {
            workspaceReservationId: row.id,
            dotyposReservationId: row.dotyposReservationId,
            customerId: row.dotyposCustomerId,
          },
          canCancel:
            passId === null && withdrawal === null && canCancelReservation(row),
          withdrawal: withdrawal && toAdministrationWithdrawal(withdrawal),
          canRestore: restoration !== null,
          restoration: restoration && {
            ...restoration,
            issuesNewInvoice:
              isInvoiceReplacedOnRestoration(invoice) &&
              (yield* isInvoiceReissuedOnRestore(row.id)),
          },
          invoice,
        } satisfies AdministrationReservationDetail;
      });

      const findReservationId = Effect.fn(
        "AdministrationService.findReservationId"
      )(function* (identifier: string) {
        const conditions = getReservationLookupConditions(identifier);
        const {
          applicationRows,
          evidenceRows,
          paymentRows,
          reservationRows,
          webhookRows,
        } = yield* Effect.all(
          {
            reservationRows: db
              .selectDistinct({ reservationId: workspaceReservations.id })
              .from(workspaceReservations)
              .where(conditions.reservations)
              .limit(2),
            paymentRows: db
              .selectDistinct({
                reservationId: paymentAttempts.workspaceReservationId,
              })
              .from(paymentAttempts)
              .where(conditions.paymentAttempts)
              .limit(2),
            applicationRows: db
              .selectDistinct({
                reservationId: discountApplications.workspaceReservationId,
              })
              .from(discountApplications)
              .where(conditions.discountApplications)
              .limit(2),
            evidenceRows: db
              .selectDistinct({
                reservationId: legalEvidenceEvents.workspaceReservationId,
              })
              .from(legalEvidenceEvents)
              .where(conditions.legalEvidenceEvents)
              .limit(2),
            webhookRows: db
              .selectDistinct({
                reservationId: paymentAttempts.workspaceReservationId,
              })
              .from(webhookEvents)
              .innerJoin(
                paymentAttempts,
                or(
                  eq(webhookEvents.paymentAttemptId, paymentAttempts.id),
                  and(
                    eq(webhookEvents.provider, paymentAttempts.provider),
                    eq(
                      webhookEvents.providerOrderId,
                      paymentAttempts.providerOrderId
                    )
                  )
                )
              )
              .where(conditions.webhookEvents)
              .limit(2),
          },
          { concurrency: 5 }
        );

        return getUniqueReservationId([
          ...reservationRows.map(({ reservationId }) => reservationId),
          ...paymentRows.map(({ reservationId }) => reservationId),
          ...applicationRows.map(({ reservationId }) => reservationId),
          ...evidenceRows.map(({ reservationId }) => reservationId),
          ...webhookRows.map(({ reservationId }) => reservationId),
        ]);
      });

      const listBookings = Effect.fn("AdministrationService.listBookings")(
        function* (input: AdministrationBookingListInput) {
          // Dotypos holds an early-setup meeting room from before its booked
          // start, so the read starts that much earlier and the bookings'
          // stored details decide their booked start, date, and order.
          const range = { from: input.date, to: input.date };
          const heldBookings = yield* dotypos.listReservations({
            ...getAdministrationReservationHeldRangeBounds(range),
            order: "startDateAscending",
          });
          const earlySetupDetails = yield* loadEarlySetupDetails(
            db,
            heldBookings.map(({ id }) => id)
          );
          const direction = input.direction === "desc" ? -1 : 1;
          const sortedBookings = heldBookings
            .flatMap((booking) => {
              const details = earlySetupDetails.get(booking.id);
              return isAdministrationDateInRange(
                getReservationDate(booking, details),
                range
              )
                ? [{ booking, startsAt: getBookedStart(booking, details) }]
                : [];
            })
            .toSorted((left, right) => {
              const byStart = Temporal.Instant.compare(
                left.startsAt,
                right.startsAt
              );
              const primary =
                input.sort === "status"
                  ? left.booking.status.localeCompare(right.booking.status)
                  : byStart;
              return (
                direction *
                (primary ||
                  byStart ||
                  left.booking.id.localeCompare(right.booking.id))
              );
            })
            .map(({ booking }) => booking);
          const pagination = getAdministrationPagination({
            pageSize: bookingPageSize,
            requestedPage: input.page,
            total: sortedBookings.length,
          });
          const pageBookings = sortedBookings.slice(
            pagination.offset,
            pagination.offset + bookingPageSize
          );
          const bookingIds = pageBookings.map(({ id }) => id);
          const customerIds = [
            ...new Set(
              pageBookings.flatMap((booking) =>
                booking._customerId ? [booking._customerId] : []
              )
            ),
          ];
          const { customersById, rows, tables } = yield* Effect.all(
            {
              customersById: customerDirectory.findMany(customerIds),
              rows:
                bookingIds.length > 0
                  ? db
                      .select(safeReservationSelection)
                      .from(workspaceReservations)
                      .where(
                        inArray(
                          workspaceReservations.dotyposReservationId,
                          bookingIds
                        )
                      )
                      .pipe(Effect.flatMap(StoredReservationDetails.decodeRows))
                  : Effect.succeed<readonly SafeReservationRow[]>([]),
              tables: loadBookingTables(),
            },
            { concurrency: 3 }
          );
          const rowsByBookingId = new Map(
            rows.flatMap((row) =>
              row.dotyposReservationId
                ? [[row.dotyposReservationId, row] as const]
                : []
            )
          );
          const tablesById = new Map(
            tables.map((table) => [table.id, table] as const)
          );

          const now = yield* DateTime.nowAsDate;
          return {
            items: pageBookings.map((booking) =>
              toBookingSummary({
                booking,
                now,
                customer: booking._customerId
                  ? (customersById.get(booking._customerId) ?? null)
                  : null,
                row: rowsByBookingId.get(booking.id) ?? null,
                table: booking._tableId
                  ? (tablesById.get(booking._tableId) ?? null)
                  : null,
              })
            ),
            page: pagination.page,
            pageCount: pagination.pageCount,
            total: sortedBookings.length,
          } satisfies AdministrationBookingPage;
        }
      );

      const loadReservationProduct = Effect.fn(
        "AdministrationService.loadReservationProduct"
      )(function* (id: WorkspaceReservationId) {
        const [row] = yield* db
          .select({
            id: workspaceReservations.id,
            reservationDetails: workspaceReservations.reservationDetails,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, id))
          .limit(1)
          .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
        return row
          ? getAdministrationReservationProduct(row.reservationDetails)
          : null;
      });

      /** The Dotypos booking, or null when Dotypos no longer has it. */
      const findBookingDetails = (id: DotyposReservationId) =>
        dotypos.getReservation(id).pipe(
          Effect.map(Option.getOrNull),
          // A missing booking is the none above, so a not-found rejection
          // here is the booking's linked customer missing, which also reads
          // as no booking for now.
          Effect.catchIf(
            (failure) =>
              failure._tag === "DotyposRejected" &&
              failure.reason === "not-found",
            () => Effect.succeed(null)
          )
        );

      const loadBooking = Effect.fn("AdministrationService.loadBooking")(
        function* (id: DotyposReservationId) {
          const { details, rows, tables } = yield* Effect.all(
            {
              details: findBookingDetails(id),
              rows: db
                .select(safeReservationSelection)
                .from(workspaceReservations)
                .where(eq(workspaceReservations.dotyposReservationId, id))
                .limit(1)
                .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
              tables: loadBookingTables(),
            },
            { concurrency: 3 }
          );
          if (!details) return null;
          const { customer, reservation } = details;
          const [row] = rows;
          const booking = toBookingSummary({
            booking: { ...reservation, id },
            customer,
            now: yield* DateTime.nowAsDate,
            row: row ?? null,
            table: findBookingTable(tables, reservation._tableId),
          });

          return {
            booking,
            references: {
              bookingId: id,
              customerId: booking.customerId,
              workspaceReservationId: booking.linkedReservation?.id ?? null,
            },
          } satisfies AdministrationBookingDetail;
        }
      );

      const loadBookingBreadcrumb = Effect.fn(
        "AdministrationService.loadBookingBreadcrumb"
      )(function* (id: DotyposReservationId) {
        const { details, earlySetupDetails, tables } = yield* Effect.all(
          {
            details: findBookingDetails(id),
            earlySetupDetails: loadEarlySetupDetails(db, [id]),
            tables: loadBookingTables(),
          },
          { concurrency: 3 }
        );
        if (!details) return null;
        return {
          startsAt: getBookedStartsAt(
            details.reservation,
            earlySetupDetails.get(id)
          ),
          tableName:
            findBookingTable(tables, details.reservation._tableId)?.name ??
            null,
        };
      });

      /**
       * The customer list's filter. A booking-date range Dotypos can't answer
       * selects no customers and reports `dateFilterUnavailable`, so the list
       * never broadens to customers outside the range.
       */
      const getCustomerListFilter = Effect.fn(
        "AdministrationService.getCustomerListFilter"
      )(function* <E = never>(
        input: AdministrationCustomerExportInput,
        policy: ProviderReadPolicy<E> = degradeProviderRead
      ) {
        const dateRange = getAdministrationReservationDateRange({
          from: input.from,
          to: input.to,
        });
        const dateReservations = yield* loadReservationRangeMap(
          dateRange,
          policy
        );
        const conditions: SQL[] = [];
        if (dateRange) {
          // A booking Dotypos cancelled doesn't count, even when Deskohub
          // still records it as fulfilled.
          conditions.push(
            customerWithSuccessfulReservationAmong(
              [...(dateReservations ?? [])].flatMap(([id, reservation]) =>
                reservation.status === "CANCELLED" ? [] : [id]
              )
            )
          );
        }
        if (input.marketingConsent) {
          conditions.push(
            sql`${customerMarketingConsentState} = ${input.marketingConsent}`
          );
        }
        return {
          dateFilterUnavailable: Boolean(dateRange && !dateReservations),
          where: conditions.length > 0 ? and(...conditions) : undefined,
        };
      });

      /**
       * One row per customer matching `where`, in the list's sort order, with
       * full-history aggregates. Callers add paging.
       */
      const selectCustomerSummaryRows = (
        input: Pick<AdministrationCustomerListInput, "direction" | "sort">,
        where: SQL | undefined
      ) => {
        const lastActivityAt = max(workspaceReservations.updatedAt);
        const order = input.direction === "asc" ? asc : desc;
        return db
          .select({
            customerId: workspaceReservations.dotyposCustomerId,
            marketingConsent: customerMarketingConsentState,
            reservationCount: successfulReservationCount,
            lastActivityAt,
          })
          .from(workspaceReservations)
          .where(where)
          .groupBy(workspaceReservations.dotyposCustomerId)
          .orderBy(
            order(
              input.sort === "reservations"
                ? successfulReservationCount
                : lastActivityAt
            ),
            asc(workspaceReservations.dotyposCustomerId)
          );
      };

      const toCustomerSummaries = Effect.fn(
        "AdministrationService.toCustomerSummaries"
      )(function* <E = never>(
        rows: readonly {
          readonly customerId: DotyposCustomerId;
          readonly marketingConsent: MarketingConsentStatus;
          readonly reservationCount: number;
          readonly lastActivityAt: Temporal.Instant | null;
        }[],
        policy: ProviderReadPolicy<E> = degradeProviderRead
      ) {
        const customersById = yield* customerDirectory.findMany(
          rows.map(({ customerId }) => customerId),
          policy
        );
        const now = yield* DateTime.nowAsDate;
        return rows.map((row): AdministrationCustomerSummary => {
          const customer = customersById.get(row.customerId);
          return {
            customer: customer
              ? describeAdministrationCustomer(customer, now)
              : null,
            customerId: row.customerId,
            marketingConsent: row.marketingConsent,
            reservationCount: Number(row.reservationCount),
            lastActivityAt: row.lastActivityAt
              ? toIsoString(row.lastActivityAt)
              : Temporal.Instant.fromEpochMilliseconds(0).toString(),
          };
        });
      });

      const listCustomers = Effect.fn("AdministrationService.listCustomers")(
        function* (input: AdministrationCustomerListInput) {
          const { dateFilterUnavailable, where } =
            yield* getCustomerListFilter(input);
          const countRows = yield* db
            .select({
              value: countDistinct(workspaceReservations.dotyposCustomerId),
            })
            .from(workspaceReservations)
            .where(where);
          const total = Number(countRows[0]?.value ?? 0);
          const pagination = getAdministrationPagination({
            pageSize: customerPageSize,
            requestedPage: input.page,
            total,
          });
          const rows = yield* selectCustomerSummaryRows(input, where)
            .limit(customerPageSize)
            .offset(pagination.offset);
          return {
            dateFilterUnavailable,
            items: yield* toCustomerSummaries(rows),
            page: pagination.page,
            pageCount: pagination.pageCount,
            total,
          };
        }
      );

      const exportCustomers = Effect.fn(
        "AdministrationService.exportCustomers"
      )(function* (input: AdministrationCustomerExportInput) {
        // A failed range read fails the export, so the filter is never left
        // unavailable here.
        const { where } = yield* getCustomerListFilter(input, failProviderRead);
        const rows = yield* selectCustomerSummaryRows(input, where);
        yield* Effect.annotateCurrentSpan({ customerCount: rows.length });
        return yield* toCustomerSummaries(rows, failProviderRead);
      });

      const loadCustomerReservations = Effect.fn(
        "AdministrationService.loadCustomerReservations"
      )(function* (input: CustomerReservationsInput) {
        const where = and(
          eq(workspaceReservations.dotyposCustomerId, input.customerId),
          excludeReservationFamily(input.excludedType)
        );
        const countRows = yield* db
          .select({ value: count() })
          .from(workspaceReservations)
          .where(where);
        const total = Number(countRows[0]?.value ?? 0);
        const pagination = getAdministrationPagination({
          pageSize: customerReservationPageSize,
          requestedPage: input.page,
          total,
        });
        const rows = yield* db
          .select(safeReservationSelection)
          .from(workspaceReservations)
          .where(where)
          .orderBy(desc(workspaceReservations.updatedAt))
          .limit(customerReservationPageSize)
          .offset(pagination.offset)
          .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
        return {
          items: yield* enrichRows(rows),
          page: pagination.page,
          pageCount: pagination.pageCount,
          total,
        };
      });

      const loadCustomerActivity = Effect.fn(
        "AdministrationService.loadCustomerActivity"
      )(function* <E = never>(
        customerId: DotyposCustomerId,
        options?: ReservationFamilyExclusion,
        policy: ProviderReadPolicy<E> = degradeProviderRead
      ) {
        const { attemptRowsWithSentinel, marketingConsentRows, recentRows } =
          yield* Effect.all(
            {
              recentRows: db
                .select(safeReservationSelection)
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.dotyposCustomerId, customerId),
                    excludeReservationFamily(options?.excludedType)
                  )
                )
                .orderBy(desc(workspaceReservations.updatedAt))
                .limit(customerActivityReservationLimit + 1)
                .pipe(Effect.flatMap(StoredReservationDetails.decodeRows)),
              attemptRowsWithSentinel: db
                .select({
                  attempt: safePaymentAttemptSelection,
                  reservation: {
                    id: workspaceReservations.id,
                    reservationDetails:
                      workspaceReservations.reservationDetails,
                  },
                })
                .from(paymentAttempts)
                .innerJoin(
                  workspaceReservations,
                  eq(
                    paymentAttempts.workspaceReservationId,
                    workspaceReservations.id
                  )
                )
                .where(eq(workspaceReservations.dotyposCustomerId, customerId))
                .orderBy(desc(paymentAttempts.createdAt))
                .limit(customerActivityTransactionLimit + 1)
                .pipe(
                  Effect.flatMap((rows) =>
                    Effect.forEach(rows, ({ attempt, reservation }) =>
                      StoredReservationDetails.decodeRow(reservation).pipe(
                        Effect.map((decoded) => ({
                          attempt,
                          reservation: decoded,
                        }))
                      )
                    )
                  )
                ),
              marketingConsentRows: db
                .select({
                  documentHash: customerMarketingConsents.documentHash,
                  grantedAt: customerMarketingConsents.grantedAt,
                  locale: customerMarketingConsents.locale,
                  withdrawnAt: customerMarketingConsents.withdrawnAt,
                })
                .from(customerMarketingConsents)
                .where(
                  eq(customerMarketingConsents.dotyposCustomerId, customerId)
                )
                .limit(1),
            },
            { concurrency: 3 }
          );
        const marketingConsent = toCustomerMarketingConsent(
          marketingConsentRows[0]
        );

        // A family filter can hide every reservation while payments and totals
        // still belong in the customer's activity.
        if (recentRows.length === 0 && options?.excludedType === undefined) {
          return {
            reservations: [],
            reservationHistoryTruncated: false,
            transactions: [],
            transactionHistoryTruncated: false,
            stats: {
              reservationCount: 0,
              favoriteProduct: null,
              favoriteReservationProduct: null,
              revenue: [],
              discountSavings: [],
            },
            marketingConsent,
          } satisfies AdministrationCustomerActivity;
        }

        const rows = recentRows.slice(0, customerActivityReservationLimit);
        const productKind = StoredReservationDetails.kind;
        const productTier = sql<
          string | null
        >`${StoredReservationDetails.property("cowork", "tier")}`;
        const productCount = count();
        const {
          applicationRows,
          productRows,
          reservationCountRows,
          reservations,
          revenueRows,
        } = yield* Effect.all(
          {
            reservations: enrichRows(rows, undefined, policy),
            reservationCountRows: db
              .select({ value: count() })
              .from(workspaceReservations)
              .where(
                and(
                  eq(workspaceReservations.dotyposCustomerId, customerId),
                  successfulReservationCondition
                )
              ),
            revenueRows: db
              .select({
                // Revenue is what Deskohub keeps: a recorded Nexi refund,
                // full or partial, comes off the paid amount.
                value: sum(
                  sql`${paymentAttempts.amountValue} - coalesce(${paymentAttempts.refundedAmountValue}, 0)`
                ),
                exponent: paymentAttempts.amountExponent,
                currency: paymentAttempts.currency,
              })
              .from(paymentAttempts)
              .innerJoin(
                workspaceReservations,
                eq(
                  paymentAttempts.workspaceReservationId,
                  workspaceReservations.id
                )
              )
              .where(
                and(
                  eq(workspaceReservations.dotyposCustomerId, customerId),
                  eq(paymentAttempts.state, "paid")
                )
              )
              .groupBy(
                paymentAttempts.amountExponent,
                paymentAttempts.currency
              ),
            applicationRows: db
              .select({
                value: sum(discountApplications.appliedAmountValue),
                exponent: discountApplications.appliedAmountExponent,
                currency: discountApplications.appliedAmountCurrency,
              })
              .from(discountApplications)
              .innerJoin(
                paymentAttempts,
                eq(discountApplications.paymentAttemptId, paymentAttempts.id)
              )
              .innerJoin(
                workspaceReservations,
                eq(
                  discountApplications.workspaceReservationId,
                  workspaceReservations.id
                )
              )
              .where(
                and(
                  eq(workspaceReservations.dotyposCustomerId, customerId),
                  eq(paymentAttempts.state, "paid")
                )
              )
              .groupBy(
                discountApplications.appliedAmountExponent,
                discountApplications.appliedAmountCurrency
              ),
            productRows: db
              .select({
                count: productCount,
                kind: productKind,
                tier: productTier,
              })
              .from(workspaceReservations)
              .where(
                and(
                  eq(workspaceReservations.dotyposCustomerId, customerId),
                  notInArray(workspaceReservations.reservationState, [
                    "cancelled",
                    "hold_expired",
                  ])
                )
              )
              .groupBy(productKind, productTier)
              .orderBy(desc(productCount), productKind, productTier)
              .limit(1),
          },
          { concurrency: 7 }
        );
        const attemptRows = attemptRowsWithSentinel.slice(
          0,
          customerActivityTransactionLimit
        );
        const favoriteProduct = productRows[0];

        return {
          reservations,
          reservationHistoryTruncated:
            recentRows.length > customerActivityReservationLimit,
          transactions: attemptRows.map(({ attempt, reservation }) => ({
            attempt: toAdministrationPaymentAttempt(attempt),
            reservation: {
              id: reservation.id,
              typeLabel: getReservationTypeLabel(reservation),
              product: getAdministrationReservationProduct(
                reservation.reservationDetails
              ),
            },
          })),
          transactionHistoryTruncated:
            attemptRowsWithSentinel.length > customerActivityTransactionLimit,
          stats: {
            reservationCount: Number(reservationCountRows[0]?.value ?? 0),
            favoriteProduct: getFavoriteProductLabel(favoriteProduct),
            favoriteReservationProduct:
              getFavoriteReservationProduct(favoriteProduct),
            revenue: toMoneyTotals(revenueRows),
            discountSavings: toMoneyTotals(applicationRows),
          },
          marketingConsent,
        } satisfies AdministrationCustomerActivity;
      });

      const loadCustomerReservationActivity = Effect.fn(
        "AdministrationService.loadCustomerReservationActivity"
      )(function* (customerId: DotyposCustomerId) {
        const { from, to } = getReservationActivityRange();
        const range = { from: from.toString(), to: to.toString() };
        const reservations = yield* dotypos
          .listReservations({
            customerId,
            ...getAdministrationReservationHeldRangeBounds(range),
            order: "startDateAscending",
          })
          .pipe(
            Effect.catch(
              passControlFlowThrough((cause) => {
                return Effect.logWarning(
                  "Customer reservation activity unavailable",
                  { cause, customerId }
                ).pipe(Effect.as(null));
              })
            )
          );

        if (!reservations) {
          return {
            from: from.toString(),
            to: to.toString(),
            dates: null,
          } satisfies AdministrationCustomerReservationActivity;
        }

        const reservationIds = reservations.map(
          (reservation) => reservation.id
        );
        const linkedRows =
          reservationIds.length === 0
            ? []
            : yield* db
                .select({
                  id: workspaceReservations.id,
                  dotyposReservationId:
                    workspaceReservations.dotyposReservationId,
                  reservationDetails: workspaceReservations.reservationDetails,
                  fulfillmentState: workspaceReservations.fulfillmentState,
                  paymentState: workspaceReservations.paymentState,
                  reservationState: workspaceReservations.reservationState,
                })
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.dotyposCustomerId, customerId),
                    inArray(
                      workspaceReservations.dotyposReservationId,
                      reservationIds
                    )
                  )
                )
                .pipe(Effect.flatMap(StoredReservationDetails.decodeRows));
        const linkedReservations = new Map(
          linkedRows.flatMap(({ dotyposReservationId, ...row }) =>
            dotyposReservationId ? ([[dotyposReservationId, row]] as const) : []
          )
        );

        return {
          from: from.toString(),
          to: to.toString(),
          dates: summarizeCustomerReservationActivity({
            linkedReservations,
            range,
            reservations,
          }),
        } satisfies AdministrationCustomerReservationActivity;
      });

      /**
       * Counts every live booking in the activity range that a Workspace
       * reservation links, whatever its Dotypos status or Workspace lifecycle,
       * as the Overview reservation total does.
       */
      const loadReservationActivity = Effect.fn(
        "AdministrationService.loadReservationActivity"
      )(function* () {
        const { from, to } = getReservationActivityRange();
        const range = { from: from.toString(), to: to.toString() };
        const linkedRows = yield* db
          .select({ id: workspaceReservations.dotyposReservationId })
          .from(workspaceReservations)
          .where(isNotNull(workspaceReservations.dotyposReservationId))
          .pipe(
            Effect.tap((rows) =>
              Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
            ),
            Effect.withSpan(
              "AdministrationService.loadReservationActivity.databaseLinkage"
            )
          );
        const reservations = yield* listLinkedBookings(
          linkedRows.flatMap(({ id }) => (id ? [id] : [])),
          range
        ).pipe(
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Reservation activity unavailable", {
                cause,
                ...range,
              }).pipe(Effect.as(null));
            })
          ),
          Effect.tap((bookings) =>
            Effect.annotateCurrentSpan({
              reservationCount: bookings?.items.length ?? 0,
              unavailable: bookings === null,
            })
          ),
          Effect.withSpan(
            "AdministrationService.loadReservationActivity.reservationProvider"
          )
        );

        if (!reservations) {
          return {
            ...range,
            dates: null,
          } satisfies AdministrationReservationActivity;
        }

        const countByDate = new Map<string, number>();
        for (const reservation of reservations.items) {
          const date = getReservationDate(
            reservation,
            getEarlySetupDetails(reservation, reservations.earlySetupDetails)
          );
          countByDate.set(date, (countByDate.get(date) ?? 0) + 1);
        }

        return {
          ...range,
          dates: [...countByDate]
            .map(([date, count]) => ({ date, count }))
            .toSorted((left, right) => left.date.localeCompare(right.date)),
        } satisfies AdministrationReservationActivity;
      });

      const loadOverviewSource = Effect.fn(
        "AdministrationService.loadOverviewSource"
      )(function* () {
        const currentDate = getCurrentWorkspaceDate();
        const ranges = getAdministrationOverviewDateRanges(currentDate);
        const overviewRange = {
          from: ranges.lastSevenDays.from,
          to: ranges.upcoming.to,
        };
        const linkedRows: readonly AdministrationOverviewRow[] = yield* db
          .select({
            id: workspaceReservations.dotyposReservationId,
            customerId: workspaceReservations.dotyposCustomerId,
            failureCode: workspaceReservations.failureCode,
            fulfillmentState: workspaceReservations.fulfillmentState,
            paymentState: workspaceReservations.paymentState,
            reservationState: workspaceReservations.reservationState,
          })
          .from(workspaceReservations)
          .where(isNotNull(workspaceReservations.dotyposReservationId))
          .pipe(
            Effect.tap((rows) =>
              Effect.annotateCurrentSpan({ linkedRowCount: rows.length })
            ),
            Effect.withSpan(
              "AdministrationService.loadOverviewSource.databaseLinkage"
            )
          );
        const reservations = yield* listLinkedBookings(
          linkedRows.flatMap(({ id }) => (id ? [id] : [])),
          overviewRange
        ).pipe(
          Effect.map((bookings) => ({
            kind: "available" as const,
            ...bookings,
          })),
          Effect.catch(
            passControlFlowThrough((cause) => {
              return Effect.logWarning("Reservation overview unavailable", {
                cause,
                ...overviewRange,
              }).pipe(Effect.as({ kind: "unavailable" as const }));
            })
          ),
          Effect.tap((result) =>
            Effect.annotateCurrentSpan({
              reservationCount:
                result.kind === "available" ? result.items.length : 0,
              unavailable: result.kind === "unavailable",
            })
          ),
          Effect.withSpan(
            "AdministrationService.loadOverviewSource.reservationProvider"
          )
        );
        const listedIds = new Set(
          reservations.kind === "available"
            ? reservations.items.map(({ id }) => id)
            : []
        );
        const rows = linkedRows.filter(({ id }) => id && listedIds.has(id));
        return { currentDate, ranges, reservations, rows };
      });

      /**
       * Reads the linked bookings booked in the range, in id filter batches.
       * Listing every Dotypos booking in a range instead costs hundreds of
       * sequential pages on a busy cloud. Dotypos holds an early-setup
       * meeting room from before its booked start, so the read starts that
       * much earlier and the bookings' stored details decide what stays.
       * The Overview ranks customers by their latest booked start, so every
       * booking reads its details, in one query.
       */
      const listLinkedBookings = Effect.fn(
        "AdministrationService.listLinkedBookings"
      )(function* (
        ids: readonly DotyposReservationId[],
        range: AdministrationReservationDateRange
      ) {
        const bounds = getAdministrationReservationHeldRangeBounds(range);
        const held = [
          ...(yield* dotypos.getReservationsByIds(ids.toSorted(), {
            ...bounds,
            order: "startDateAscending",
            concurrency: 3,
          })).values(),
        ];
        const earlySetupDetails = yield* loadEarlySetupDetails(
          db,
          held.map((reservation) => reservation.id)
        );
        return {
          items: held.filter((reservation) =>
            isReservationInRange(reservation, range, earlySetupDetails)
          ),
          earlySetupDetails,
        } satisfies AdministrationLinkedBookings;
      });

      const loadOverview = Effect.fn("AdministrationService.loadOverview")(
        function* (source: AdministrationOverviewSource) {
          const { currentDate, ranges, reservations, rows } = source;
          const customerIdsByReservationId = new Map(
            rows.flatMap(({ customerId, id }) =>
              id ? ([[id, customerId]] as const) : []
            )
          );
          const customerActivityBounds = getDateRangeBounds(
            ranges.lastSevenDays.from,
            currentDate.add({ days: 1 }).toString()
          );
          const customerActivityStartsAt = Temporal.Instant.from(
            customerActivityBounds.startsAtOrAfter
          );
          const customerActivityEndsBefore = Temporal.Instant.from(
            customerActivityBounds.startsBefore
          );
          const qualifyingReservationIds = getCompletedReservationIds(rows);
          const uniqueCustomerIds =
            reservations.kind === "available"
              ? getUniqueCustomerIds({
                  customerIdsByReservationId,
                  qualifyingReservationIds,
                  range: ranges.lastSevenDays,
                  reservations: reservations.items,
                  earlySetupDetails: reservations.earlySetupDetails,
                })
              : [];
          const customersById =
            yield* customerDirectory.findMany(uniqueCustomerIds);
          const now = yield* DateTime.nowAsDate;
          const newCustomerIds =
            reservations.kind === "available"
              ? getNewCustomerIds({
                  candidateIds: uniqueCustomerIds,
                  customersById,
                  endsBefore: customerActivityEndsBefore,
                  startsAt: customerActivityStartsAt,
                })
              : { ids: [], unavailable: true, value: 0 };
          const toCustomerMetric = (
            metric: {
              readonly ids: readonly DotyposCustomerId[];
              readonly unavailable: boolean;
              readonly value: number;
            },
            customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>
          ): AdministrationCustomerOverviewMetric => ({
            customers: metric.ids.slice(0, 3).map((customerId) => {
              const customer = customersById.get(customerId);
              return {
                customer: customer
                  ? describeAdministrationCustomer(customer, now)
                  : null,
                customerId,
              };
            }),
            unavailable: metric.unavailable,
            value: metric.value,
          });
          const uniqueCustomers = toCustomerMetric(
            {
              ids: uniqueCustomerIds,
              unavailable: reservations.kind === "unavailable",
              value:
                reservations.kind === "available"
                  ? uniqueCustomerIds.length
                  : 0,
            },
            customersById
          );
          const newCustomers = toCustomerMetric(newCustomerIds, customersById);
          return {
            ...getAdministrationReservationOverview(source),
            uniqueCustomers,
            newCustomers,
          };
        }
      );

      return {
        loadOverviewSource,
        loadOverview,
        countReservationsNeedingRefund,
        listReservations,
        exportReservations,
        loadReservation,
        loadReservationProduct,
        findReservationId,
        listBookings,
        loadBooking,
        loadBookingBreadcrumb,
        listCustomers,
        exportCustomers,
        loadCustomerReservations,
        loadCustomerActivity,
        loadCustomerActivityStrict: Effect.fn(
          "AdministrationService.loadCustomerActivityStrict"
        )((customerId) =>
          loadCustomerActivity(customerId, undefined, failProviderRead)
        ),
        loadCustomerReservationActivity,
        loadReservationActivity,
        listOrders: paymentAdministration.listOrders,
        loadOrder: paymentAdministration.loadOrder,
        listOperations: paymentAdministration.listOperations,
        loadOperation: paymentAdministration.loadOperation,
      };
    })
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provide(AdministrationCustomerDirectory.Default)
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        PaymentAdministrationService.Live,
        PostHogReservationHistory.Live,
        ReservationAuthorDirectory.Live,
        ReservationInvoiceService.Live
      )
    )
  );
}

type CustomerActivityReservation = Pick<
  SafeReservationRow,
  | "id"
  | "reservationDetails"
  | "fulfillmentState"
  | "paymentState"
  | "reservationState"
>;

type CustomerReservationActivity = {
  readonly category: AdministrationCustomerReservationActivityCategory;
  readonly count: number;
};

const getCustomerReservationActivityCategory = (
  reservationDetails: SafeReservationRow["reservationDetails"]
): AdministrationCustomerReservationActivityCategory =>
  reservationDetails.kind === "cowork"
    ? (`cowork-${reservationDetails.entryTier}` as const)
    : reservationDetails.kind;

/**
 * The date and category of a confirmed booking whose Workspace reservation
 * completed, if its date falls in the range.
 */
const getCompletedCustomerBooking = ({
  linkedReservations,
  range,
  reservation,
}: {
  readonly linkedReservations: ReadonlyMap<
    DotyposReservationId,
    CustomerActivityReservation
  >;
  readonly range: AdministrationReservationDateRange;
  readonly reservation: DotyposReservation;
}) => {
  if (reservation.status !== "CONFIRMED") return undefined;
  const row = linkedReservations.get(reservation.id);
  if (!row || getAdministrationReservationStatus(row).group !== "complete") {
    return undefined;
  }
  const date = getReservationDate(reservation, row.reservationDetails);
  return isAdministrationDateInRange(date, range)
    ? {
        date,
        category: getCustomerReservationActivityCategory(
          row.reservationDetails
        ),
      }
    : undefined;
};

/** A date's activity with one more booking; the higher-priority category names it. */
const addCustomerReservationActivity = (
  current: CustomerReservationActivity | undefined,
  category: AdministrationCustomerReservationActivityCategory
): CustomerReservationActivity => ({
  count: (current?.count ?? 0) + 1,
  category:
    !current ||
    customerReservationActivityCategoryPriority[category] >
      customerReservationActivityCategoryPriority[current.category]
      ? category
      : current.category,
});

/** The completed bookings per date, in date order. */
const summarizeCustomerReservationActivity = ({
  linkedReservations,
  range,
  reservations,
}: {
  readonly linkedReservations: ReadonlyMap<
    DotyposReservationId,
    CustomerActivityReservation
  >;
  readonly range: AdministrationReservationDateRange;
  readonly reservations: readonly DotyposReservation[];
}) => {
  const activityByDate = new Map<string, CustomerReservationActivity>();
  for (const reservation of reservations) {
    const booking = getCompletedCustomerBooking({
      linkedReservations,
      range,
      reservation,
    });
    if (!booking) continue;
    activityByDate.set(
      booking.date,
      addCustomerReservationActivity(
        activityByDate.get(booking.date),
        booking.category
      )
    );
  }
  return [...activityByDate]
    .map(([date, activity]) => ({ date, ...activity }))
    .toSorted((left, right) => left.date.localeCompare(right.date));
};

const getCompletedReservationIds = (
  rows: readonly AdministrationOverviewRow[]
) =>
  new Set(
    rows.flatMap((row) =>
      row.id && getAdministrationReservationStatus(row).group === "complete"
        ? [row.id]
        : []
    )
  );

export function getAdministrationReservationOverview({
  ranges,
  reservations,
  rows,
}: AdministrationOverviewSource) {
  if (reservations.kind === "unavailable") {
    const unavailable = {
      completed: 0,
      unavailable: true,
      value: 0,
    } as const;
    return {
      ranges,
      today: unavailable,
      upcoming: unavailable,
      lastSevenDays: unavailable,
    } satisfies AdministrationReservationOverview;
  }

  const linkedReservationIds = new Set(
    rows.flatMap(({ id }) => (id ? [id] : []))
  );
  const completedReservationIds = getCompletedReservationIds(rows);
  const getMetric = (range: AdministrationReservationDateRange) => ({
    completed: countLinkedReservations({
      linkedReservationIds: completedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
      status: "CONFIRMED",
    }),
    unavailable: false,
    value: countLinkedReservations({
      linkedReservationIds,
      range,
      reservations: reservations.items,
      earlySetupDetails: reservations.earlySetupDetails,
    }),
  });
  return {
    ranges,
    today: getMetric(ranges.today),
    upcoming: getMetric(ranges.upcoming),
    lastSevenDays: getMetric(ranges.lastSevenDays),
  } satisfies AdministrationReservationOverview;
}

type CustomerBookingCandidates = {
  readonly customerIdsByReservationId: ReadonlyMap<
    DotyposReservationId,
    DotyposCustomerId
  >;
  readonly qualifyingReservationIds: ReadonlySet<DotyposReservationId>;
  readonly range: AdministrationReservationDateRange;
  readonly earlySetupDetails: EarlySetupDetailsById;
};

/**
 * The customer and booked start of a confirmed, qualifying booking in the
 * range. A booking without a Workspace customer doesn't count; one Dotypos
 * names no customer for keeps the Workspace customer.
 */
const getQualifyingCustomerBooking = (
  reservation: DotyposReservation,
  input: CustomerBookingCandidates
) => {
  const reservationId = reservation.id;
  const fallbackCustomerId =
    input.customerIdsByReservationId.get(reservationId);
  if (
    !fallbackCustomerId ||
    reservation.status !== "CONFIRMED" ||
    !input.qualifyingReservationIds.has(reservationId) ||
    !isReservationInRange(reservation, input.range, input.earlySetupDetails)
  )
    return undefined;

  return {
    customerId: reservation._customerId ?? fallbackCustomerId,
    startsAt: getBookedStart(
      reservation,
      input.earlySetupDetails.get(reservationId)
    ),
  };
};

/** Customer ids, latest instant first and then by id. */
const orderCustomerIdsByLatest = (
  entries: Iterable<readonly [DotyposCustomerId, Temporal.Instant]>
) =>
  [...entries]
    .toSorted(
      ([leftId, left], [rightId, right]) =>
        Temporal.Instant.compare(right, left) || leftId.localeCompare(rightId)
    )
    .map(([customerId]) => customerId);

function getUniqueCustomerIds(
  input: CustomerBookingCandidates & {
    readonly reservations: readonly DotyposReservation[];
  }
) {
  const latestBookingByCustomerId = new Map<
    DotyposCustomerId,
    Temporal.Instant
  >();
  for (const reservation of input.reservations) {
    const booking = getQualifyingCustomerBooking(reservation, input);
    if (!booking) continue;
    const latestBooking = latestBookingByCustomerId.get(booking.customerId);
    if (
      !latestBooking ||
      Temporal.Instant.compare(booking.startsAt, latestBooking) > 0
    )
      latestBookingByCustomerId.set(booking.customerId, booking.startsAt);
  }
  return orderCustomerIdsByLatest(latestBookingByCustomerId);
}

function getNewCustomerIds(input: {
  readonly candidateIds: readonly DotyposCustomerId[];
  readonly customersById: ReadonlyMap<DotyposCustomerId, DotyposCustomer>;
  readonly endsBefore: Temporal.Instant;
  readonly startsAt: Temporal.Instant;
}) {
  const newCustomers: [DotyposCustomerId, Temporal.Instant][] = [];
  for (const customerId of input.candidateIds) {
    const created = input.customersById.get(customerId)?.created;
    const createdAt = Option.getOrUndefined(
      decodeInstantString(created).pipe(
        Option.map((value) => Temporal.Instant.from(value))
      )
    );
    if (!createdAt) return { ids: [], unavailable: true, value: 0 } as const;
    if (
      Temporal.Instant.compare(createdAt, input.startsAt) >= 0 &&
      Temporal.Instant.compare(createdAt, input.endsBefore) < 0
    ) {
      newCustomers.push([customerId, createdAt]);
    }
  }
  const ids = orderCustomerIdsByLatest(newCustomers);
  return { ids, unavailable: false, value: ids.length } as const;
}
