import {
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
  type DotyposTableId,
} from "@deskohub/dotypos";
import { type NexiOrderId, NexiOrderIdSchema } from "@deskohub/nexi";
import type { AdministrationReservationFamily } from "@deskohub/workspace-admin-api";
import {
  getRefundAmountDue,
  needsNexiRefund,
} from "@deskohub/workspace-domain/features/administration/payment-presentation";
import {
  degradeProviderRead,
  type ProviderReadPolicy,
  recoverProviderRead,
} from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import type { AdministrationReservationDateRange } from "@deskohub/workspace-domain/features/administration/reservation-date-range";
import {
  type AdministrationReservationProduct,
  getAdministrationReservationProduct,
  getAdministrationReservationProductTitle,
} from "@deskohub/workspace-domain/features/administration/reservation-product";
import type { AdministrationReservationStatusNote } from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { MarketingConsentStatus } from "@deskohub/workspace-domain/features/legal/marketing-consent-status";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { passControlFlowThrough } from "@deskohub/workspace-domain/shared/backend/control-flow-passthrough";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { temporalInstantToIsoString } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { DateTime, Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { equalsAny } from "../../db/equals-any";
import {
  contractWithdrawals,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  type PaymentAttemptState,
  type PaymentRefundState,
  paymentAttempts,
  type WorkspaceReservationRow,
  webhookEvents,
  workspaceReservations,
} from "../../db/schema";
import { accessUpdateFailedCondition } from "../reservation/backend/access-update-failure";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import { loadEarlySetupDetails } from "../reservation/backend/early-setup-details";
import {
  StoredReservationDetails,
  type WithStoredReservationDetails,
} from "../reservation/backend/stored-reservation-details";
import {
  type ContractWithdrawal,
  toContractWithdrawal,
} from "../withdrawal/backend/withdrawal.repository";
import {
  getWithdrawalSettlementStatus,
  type WithdrawalSettlementStatus,
} from "../withdrawal/backend/withdrawal-settlement-status";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import {
  type AdministrationCustomer,
  describeAdministrationCustomer,
} from "./customer-identity";
import {
  getAdministrationReservationHeldRangeBounds,
  getBookedStartsAt,
  getReservationDate,
  isAdministrationDateInRange,
  isHeldFromPreviousDateWithEarlySetup,
} from "./reservation-booked-date";
import { getReservationStatusNote } from "./reservation-notices";
import {
  getAdministrationReservationStatus,
  getAdministrationReservationStatusNoteFields,
} from "./reservation-status";

const paymentAttemptStateLabels = {
  created: "Started",
  pending: "Pending",
  paid: "Paid",
  failed: "Unsuccessful",
  cancelled: "Unsuccessful",
  expired: "Unsuccessful",
} as const;

export type AdministrationSortDirection = "asc" | "desc";

export type ReservationFamilyExclusion = {
  readonly excludedType?: AdministrationReservationFamily;
};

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

export type AdministrationCustomerSummary = {
  readonly customer: AdministrationCustomer | null;
  readonly customerId: DotyposCustomerId;
  readonly marketingConsent: MarketingConsentStatus;
  readonly reservationCount: number;
  readonly lastActivityAt: string;
};

export type SafeReservationRow = WithStoredReservationDetails<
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
  > & { readonly accessUpdateFailed: boolean }
>;

export const safeReservationSelection = {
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
  accessUpdateFailed: sql<boolean>`${accessUpdateFailedCondition}`,
  failureCode: workspaceReservations.failureCode,
  createdAt: workspaceReservations.createdAt,
  updatedAt: workspaceReservations.updatedAt,
} as const;

export const toIsoString = (instant: Temporal.Instant) => instant.toString();

export type SafePaymentAttemptRow = {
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

export const safePaymentAttemptSelection = {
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

export const toAdministrationPaymentAttempt = (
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

/**
 * A product's catalog name in English, the language the administration API and
 * `dhw` answer in. The Admin UI names the product itself, in the page's locale.
 */
export const getReservationProductLabel = (
  product: AdministrationReservationProduct
) => getAdministrationReservationProductTitle(product, "en-US");

export const getReservationTypeLabel = (
  row: Pick<SafeReservationRow, "reservationDetails">
) =>
  getReservationProductLabel(
    getAdministrationReservationProduct(row.reservationDetails)
  );

/** The 365 Workspace calendar dates ending today. */
export const getReservationActivityRange = () => {
  const to = getCurrentWorkspaceDate();
  return { from: to.subtract({ days: 364 }), to };
};

export type LiveReservationDetails = {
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

export const isReservationRefunded = (
  attempts: readonly Pick<SafePaymentAttemptRow, "provider" | "refundState">[]
) =>
  attempts.some(
    ({ provider, refundState }) =>
      provider === "nexi" && refundState === "refunded"
  ) && !attempts.some(needsNexiRefund);

export const toReservationSummary = ({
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
      fulfilledAt: row.fulfilledAt,
      accessUpdateFailed: row.accessUpdateFailed,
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
export const findBookingTable = (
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

export const toBookingSummary = ({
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

export const excludeReservationFamily = (
  family: AdministrationReservationFamily | undefined
) =>
  family === undefined
    ? undefined
    : sql`${StoredReservationDetails.kind} is distinct from ${family}`;

// These timeline and operator notices refer to Nexi refunds. Fio
// reconciliation is projected from the movement evidence instead.
export const nexiLatePaymentAttempt = and(
  eq(latePaymentRecoveries.paymentAttemptId, paymentAttempts.id),
  eq(paymentAttempts.provider, "nexi")
);

export const latePaymentRecoverySelection = {
  paymentAttemptId: latePaymentRecoveries.paymentAttemptId,
  reservationId: latePaymentRecoveries.workspaceReservationId,
  state: latePaymentRecoveries.state,
  failureCode: latePaymentRecoveries.failureCode,
  verifiedPaidAt: latePaymentRecoveries.verifiedPaidAt,
  completedAt: latePaymentRecoveries.completedAt,
} as const;

export const latePaymentSelection = {
  eventId: webhookEvents.eventId,
  receivedAt: webhookEvents.receivedAt,
  reservationId: workspaceReservations.id,
} as const;

export const latePaymentCondition = (
  reservationIds: readonly WorkspaceReservationId[]
) =>
  and(
    equalsAny(workspaceReservations.id, reservationIds),
    eq(webhookEvents.errorCode, "nexi_webhook_late_payment")
  );

/**
 * Read helpers that the reservation, booking and customer read models share.
 */
export const makeAdministrationReadCore = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const dotypos = yield* DotyposService;
  const customerDirectory = yield* AdministrationCustomerDirectory;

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

  const enrichRows = Effect.fn("AdministrationService.enrichRows")(function* <
    E = never,
  >(
    rows: readonly SafeReservationRow[],
    knownReservations?: ReadonlyMap<DotyposReservationId, DotyposReservation>,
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
            eq(workspaceReservations.id, paymentAttempts.workspaceReservationId)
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
      if (!latestPaymentByReservation.has(attempt.workspaceReservationId)) {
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
  });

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
        Effect.timeout("15 seconds"),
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

  return { enrichRows, loadBookingTables, loadReservationRangeMap };
});

export type AdministrationReadCore = Effect.Success<
  typeof makeAdministrationReadCore
>;
