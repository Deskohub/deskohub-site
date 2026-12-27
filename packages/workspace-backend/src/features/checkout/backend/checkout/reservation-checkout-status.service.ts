import type { DotyposCustomer } from "@deskohub/dotypos";
import {
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
  getCustomerDisplayName,
} from "@deskohub/dotypos";
import { getOrderAccessUpdate } from "@deskohub/workspace-domain/features/checkout/access-update";
import { checkoutStatusTraits } from "@deskohub/workspace-domain/features/checkout/checkout-status-kind";
import type { PaymentPageProviderObservation } from "@deskohub/workspace-domain/features/checkout/payment-page-provider-observation";
import { getPaymentAttemptAbandonmentCutoff } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import { canAddOfficePerson } from "@deskohub/workspace-domain/features/office/office-people";
import { isEndedUnpaidPaymentState } from "@deskohub/workspace-domain/features/order/order";
import type { StoredCoworkReservationDetails } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
import type { StoredMeetingRoomReservationDetails } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation";
import type { StoredOfficeReservationDetails } from "@deskohub/workspace-domain/features/reservation/office-reservation";
import {
  findReservationOrderId,
  reservationIdForOrder,
  type StoredWorkspaceReservationDetails,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { StoredTableReservationDetails } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import {
  type ReservationPeopleView,
  toReservationPeopleView,
} from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people-view";
import {
  type Money,
  moneyEquals,
} from "@deskohub/workspace-domain/shared/money/money";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Clock, Context, Duration, Effect, Layer, Match, Option } from "effect";
import { workspaceStatementConcurrency } from "../../../../db/database.service";
import type {
  FulfillmentState,
  PaymentState,
  reservationPaymentWindows,
} from "../../../../db/schema/index";
import { AdvisoryAvailabilityInventory } from "../../../reservation/backend/availability-inventory";
import {
  type BookedReservation,
  decodeBookedReservation,
} from "../../../reservation/backend/booked-reservation";
import type { CustomerReservationPlacement } from "../../../reservation/backend/customer-reservation-placement";
import { getCustomerReservationPlacement } from "../../../reservation/backend/customer-reservation-placement";
import { loadOpenSpaceTableExclusions } from "../../../reservation/backend/open-space-table-exclusions";
import type { ReservationRecord } from "../../../reservation/backend/reservation-record";
import { ReservationRecords } from "../../../reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "../../../reservation/backend/seating-map-release-gate";
import type { WorkspaceReservationDetailsMalformedError } from "../../../reservation/backend/stored-reservation-details";
import {
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";
import { getDotyposReservationTiming } from "../../../reservation/backend/workspace-reservation.service";
import {
  getBookedPeopleQuery,
  ReservationInvitees,
} from "../../../reservation-invitees/backend/reservation-invitees.service";
import { LatePaymentVerificationService } from "../payment/late-payment-verification.service";
import {
  type ProviderPaymentFinalizationResult,
  ProviderPaymentFinalizationService,
  providerPaymentFinalizationLogFields,
} from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import {
  type PaymentAttempt,
  PaymentAttemptRepository,
} from "../repositories/payment-attempt.repository";
import type { PaymentLifecycleRepositoryError } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  type CheckoutReservationStatusKind,
  getLatePaymentStatusKind,
  toCheckoutStatusKind,
} from "./checkout-reservation-status-kind";
import { PaymentPageProviderStatus } from "./payment-page-provider-status";
import {
  decidePaymentPageReopening,
  getPaymentPageToReopen,
  isReusableAttemptState,
} from "./reusable-payment-attempt";

export type CheckoutStatusReturnOutcome = "success" | "cancelled" | "unknown";

/**
 * What a booked selection is read from: the stored product and options, the
 * seats Dotypos booked, and the booked interval, which excludes a meeting
 * room's early setup. Vercel turns it into the reservation-page link.
 */
export type BookedSelectionSource = {
  readonly details: StoredWorkspaceReservationDetails;
  readonly seats?: number;
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
};

const toBookedSelectionSource = ({
  details,
  booked,
  timing,
}: {
  readonly details: StoredWorkspaceReservationDetails;
  readonly booked: Pick<BookedReservation, "seats">;
  readonly timing: {
    readonly reservedFrom: Temporal.Instant;
    readonly reservedUntil: Temporal.Instant;
  };
}): BookedSelectionSource => {
  const seats = Option.getOrUndefined(booked.seats);
  return {
    details,
    ...(seats !== undefined && { seats }),
    reservedFrom: timing.reservedFrom,
    reservedUntil: timing.reservedUntil,
  };
};

type CheckoutStatusSummaryBase = {
  readonly price: Money;
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
};

export type CheckoutCoworkStatusSummary = CheckoutStatusSummaryBase &
  StoredCoworkReservationDetails;

export type CheckoutMeetingRoomStatusSummary = CheckoutStatusSummaryBase &
  StoredMeetingRoomReservationDetails & {
    /**
     * When an early-setup meeting room is held from, before `reservedFrom`.
     * The customer may arrive then.
     */
    readonly setupFrom?: Temporal.Instant;
  };

export type CheckoutOfficeStatusSummary = CheckoutStatusSummaryBase &
  StoredOfficeReservationDetails & { readonly seats: number };

type CheckoutTableStatusSummary = CheckoutStatusSummaryBase &
  StoredTableReservationDetails;

type CheckoutStatusContactPrefill = {
  readonly name?: string;
  readonly email?: string;
  readonly phone?: string;
};

type CheckoutStatusViewModelBase = {
  readonly orderId: WorkspaceReservationId;
  readonly returnOutcome: CheckoutStatusReturnOutcome;
};

type CheckoutReservationStatusViewModelBase = CheckoutStatusViewModelBase &
  CustomerReservationPlacement & {
    readonly status: CheckoutReservationStatusKind;
    readonly paymentStatus: PaymentState;
    readonly fulfillmentStatus: FulfillmentState;
    readonly supportContactPrefill?: CheckoutStatusContactPrefill;
    /** What the booked selection a retry status reopens is read from. */
    readonly retrySelectionSource?: BookedSelectionSource;
    /**
     * Marks a pending payment whose stored payment page may still be opened
     * again: inside its reopening window, which ends before the provider
     * cancels an abandoned page.
     */
    readonly paymentPageReopenable?: true;
    /** A verified decline of the card only, while the order remains pending. */
    readonly cardDeclined?: true;
    /**
     * Marks an unpaid order whose payment can never be retried in place, so
     * only booking again is left. With `paymentUnfinishedAtBankStep` it was
     * released at the bank step; otherwise it could also be paid by QR, and a
     * bank transfer sent for it may still arrive.
     */
    readonly paymentRetryUnavailable?: true;
    /**
     * Marks an unpaid order released while its payment was unfinished at the
     * bank step. Money that still arrives on it is refunded.
     */
    readonly paymentUnfinishedAtBankStep?: true;
    /**
     * What booking the order's reservation again sends, read from the same
     * stored details and Dotypos reservation as the summary.
     */
    readonly bookedSelectionSource?: BookedSelectionSource;
  };

type CheckoutCoworkStatusViewModel = CheckoutReservationStatusViewModelBase & {
  readonly kind: "cowork";
  readonly summary?: CheckoutCoworkStatusSummary;
};

type CheckoutMeetingRoomStatusViewModel =
  CheckoutReservationStatusViewModelBase & {
    readonly kind: "meeting-room";
    readonly summary?: CheckoutMeetingRoomStatusSummary;
  };

type CheckoutOfficeStatusViewModel = CheckoutReservationStatusViewModelBase & {
  readonly kind: "office";
  readonly summary?: CheckoutOfficeStatusSummary;
  /**
   * Who is coming, for an office booked with a people list; absent for one
   * booked by seats alone and once the retention purge removed an invitee.
   */
  readonly people?: ReservationPeopleView;
};

type CheckoutTableStatusViewModel = CheckoutReservationStatusViewModelBase & {
  readonly kind: "table";
  readonly summary?: CheckoutTableStatusSummary;
  readonly people?: ReservationPeopleView;
  /** The exclusive end of the booking while the booker can add an invitee. */
  readonly inviteeAdditionEndsAt?: Temporal.Instant;
};

type CheckoutStatusNotFoundViewModel = CheckoutStatusViewModelBase & {
  readonly status: "not_found";
  readonly summary?: undefined;
};

type CheckoutReservationStatusViewModel =
  | CheckoutCoworkStatusViewModel
  | CheckoutMeetingRoomStatusViewModel
  | CheckoutOfficeStatusViewModel
  | CheckoutTableStatusViewModel;

export type CheckoutStatusViewModel =
  | CheckoutReservationStatusViewModel
  | CheckoutStatusNotFoundViewModel;

type CheckoutStatusReservationReconstruction =
  | {
      readonly kind: "cowork";
      readonly summary?: CheckoutCoworkStatusSummary;
    }
  | {
      readonly kind: "meeting-room";
      readonly summary?: CheckoutMeetingRoomStatusSummary;
    }
  | {
      readonly kind: "office";
      readonly summary?: CheckoutOfficeStatusSummary;
    }
  | {
      readonly kind: "table";
      readonly summary?: CheckoutTableStatusSummary;
    };

type CheckoutStatusReconstruction = {
  readonly reservation: CheckoutStatusReservationReconstruction;
  readonly placement?: {
    readonly dotyposReservation: ReservationRecord;
    readonly tables: readonly DotyposTable[];
    readonly seatingMap: boolean;
    readonly occupiedInterval: BookedReservation["occupiedInterval"];
  };
  readonly bookedSelectionSource?: BookedSelectionSource;
};

type CheckoutStatusError =
  | EffectDrizzleQueryError
  | PaymentLifecycleRepositoryError
  | WorkspaceReservationDetailsMalformedError;

type StatusPayment = {
  readonly attempt: PaymentAttempt | null;
  readonly sharedWindow: boolean;
  readonly windowCard: PaymentAttempt | null;
};

type ReadStatusPayment = Effect.Effect<StatusPayment, EffectDrizzleQueryError>;

type PaymentWindow = typeof reservationPaymentWindows.$inferSelect;

type CheckoutStatusLookup = {
  readonly orderId: WorkspaceReservationId;
  readonly returnOutcome: CheckoutStatusReturnOutcome;
  /**
   * Whether to read the customer's contact details from Dotypos for the
   * statuses that show them. Defaults to true; a caller that never shows them
   * passes false to skip the read.
   */
  readonly includeSupportContact?: boolean;
};

export interface ICheckoutStatusService {
  readonly getStatus: (
    input: CheckoutStatusLookup
  ) => Effect.Effect<CheckoutStatusViewModel, CheckoutStatusError>;
  readonly refreshStatus: (
    input: CheckoutStatusLookup
  ) => Effect.Effect<CheckoutStatusViewModel, CheckoutStatusError>;
}

const canUseAttemptForSummary = (
  attempt: PaymentAttempt,
  reservation: WorkspaceReservation
) => {
  if (
    attempt.id === reservation.activePaymentAttemptId &&
    ["created", "pending", "paid"].includes(attempt.state)
  ) {
    return true;
  }

  return reservation.paymentState === "paid" && attempt.state === "paid";
};

const isDeclinedCard = (card: PaymentAttempt | null) =>
  card?.state === "failed" && card.lastProviderStatus === "DECLINED";

const isWindowCard = (
  card: PaymentAttempt | null,
  window: PaymentWindow,
  active: PaymentAttempt
): card is PaymentAttempt =>
  card !== null &&
  card.id === window.cardAttemptId &&
  card.provider === "nexi" &&
  card.orderId === window.orderId &&
  card.workspaceReservationId === active.workspaceReservationId &&
  moneyEquals(card.amount, active.amount);

/** Releasing an unpaid hold keeps its payment outcome for an eligible retry. */
const isReservationCancelled = (
  reservation: WorkspaceReservation,
  loadDotyposReservation: Effect.Effect<ReservationRecord | undefined>
) => {
  const cancelled = reservation.reservationState === "cancelled";
  if (cancelled && reservation.cancellationCause === "operator")
    return Effect.succeed(true);
  if (isEndedUnpaidPaymentState(reservation.paymentState))
    return Effect.succeed(
      reservation.cancellationCause === "checkout_superseded"
    );
  if (cancelled || reservation.reservationState === "hold_expired")
    return Effect.succeed(true);
  return Effect.map(
    loadDotyposReservation,
    (record) => record?.status === "CANCELLED"
  );
};

/** The Dotypos reservation a retry reopens, for a payment that ended unpaid. */
const getRetryDotyposReservationId = (reservation: WorkspaceReservation) =>
  Option.fromNullishOr(reservation.dotyposReservationId).pipe(
    Option.filter(
      () =>
        isEndedUnpaidPaymentState(reservation.paymentState) &&
        reservation.cancellationCause !== "operator" &&
        reservation.cancellationCause !== "checkout_superseded"
    )
  );

/**
 * Payment states whose displayable attempt is normally usable, so the Dotypos
 * reservation can load alongside the attempt instead of after it.
 */
const isSummaryLikelyDisplayable = (reservation: WorkspaceReservation) =>
  !isEndedUnpaidPaymentState(reservation.paymentState);

const toOptionalString = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed || undefined;
};

const getSupportContactPrefill = (
  customer: DotyposCustomer
): CheckoutStatusContactPrefill | undefined => {
  const name = getCustomerDisplayName(customer);
  const email = toOptionalString(customer.email);
  const phone = toOptionalString(customer.phone);
  if (!name && !email && !phone) return undefined;

  return {
    ...(name && { name }),
    ...(email && { email }),
    ...(phone && { phone }),
  };
};

const getEmptyCheckoutStatusReservation = (
  details: WorkspaceReservation["reservationDetails"]
): CheckoutStatusReservationReconstruction =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => ({ kind: "cowork" as const }),
      "meeting-room": () => ({ kind: "meeting-room" as const }),
      office: () => ({ kind: "office" as const }),
      table: () => ({ kind: "table" as const }),
    })
  );

/** The family's summary of the booked time and the paid attempt's amount. */
const toStatusReservation = ({
  reservation,
  booked,
  timing,
  attempt,
}: {
  readonly reservation: WorkspaceReservation;
  readonly booked: Pick<BookedReservation, "seats" | "setupStart">;
  readonly timing: Effect.Success<
    ReturnType<typeof getDotyposReservationTiming>
  >;
  readonly attempt: Pick<PaymentAttempt, "amount">;
}): CheckoutStatusReservationReconstruction =>
  Match.value(reservation.reservationDetails).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (details) => ({
        kind: "cowork" as const,
        summary: {
          ...details,
          ...timing,
          price: attempt.amount,
        },
      }),
      "meeting-room": (details) => ({
        kind: "meeting-room" as const,
        summary: {
          ...details,
          ...timing,
          ...Option.match(booked.setupStart, {
            onNone: () => ({}),
            onSome: (setupFrom) => ({ setupFrom }),
          }),
          price: attempt.amount,
        },
      }),
      office: (details) => {
        // Unreadable Dotypos seats leave the office summary out.
        if (Option.isNone(booked.seats)) return { kind: "office" as const };
        const seats = booked.seats.value;

        return {
          kind: "office" as const,
          summary: {
            ...details,
            ...timing,
            price: attempt.amount,
            seats,
          },
        };
      },
      table: (details) => {
        const seats = Option.getOrUndefined(booked.seats) ?? details.seats;
        return {
          kind: "table" as const,
          summary: {
            ...details,
            ...timing,
            price: attempt.amount,
            ...(seats !== undefined && { seats }),
          },
        };
      },
    })
  );

const summaryTimeout = "8 seconds";

/**
 * Bounds all payment verification in one status refresh, retries included.
 * It fits the longest single provider request and leaves time, with
 * the 8-second summary cap, to render the stored status within the status
 * page's 60-second `maxDuration`. Production lookups (5 seconds each) keep
 * their usual retries.
 */
const refreshVerificationBudget = Duration.seconds(40);

/**
 * What a refresh's verification read of the active attempt's provider order,
 * for its payment page; nothing when it didn't read a pending order.
 */
const refreshedPaymentPageObservation = (
  result: ProviderPaymentFinalizationResult
): PaymentPageProviderObservation | undefined => {
  if (result === "awaiting_payment") return "no_activity";
  if (result === "pending") return "activity";
  if (result === "provider_verification_failed") return "unknown";
  return undefined;
};

const makeReservationCheckoutStatus = Effect.fnUntraced(function* (
  paymentVerificationRequestTimeout: Duration.Duration
) {
  const reservations = yield* WorkspaceReservationRepository;
  const latePaymentRecoveries = yield* LatePaymentRecoveryRepository;
  const latePaymentVerification = yield* LatePaymentVerificationService;
  const paymentAttempts = yield* PaymentAttemptRepository;
  const qrPayments = yield* QrPaymentRepository;
  const paymentPageProviderStatus = yield* PaymentPageProviderStatus;
  const dotypos = yield* DotyposService;
  const records = yield* ReservationRecords;
  const inventory = yield* AdvisoryAvailabilityInventory;
  const finalization = yield* ProviderPaymentFinalizationService;
  const seatingMap = yield* SeatingMapReleaseGate;
  const invitees = yield* ReservationInvitees;

  // Who is coming is extra detail: a status still answers without it.
  const loadReservationPeople = Effect.fnUntraced(function* (
    reservation: WorkspaceReservation,
    loadDotyposReservation: Effect.Effect<ReservationRecord | undefined>
  ) {
    const booked = yield* invitees
      .findBookedPeople(getBookedPeopleQuery(reservation))
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Checkout status people unavailable", {
            cause,
          }).pipe(Effect.as(Option.none()))
        )
      );
    if (Option.isNone(booked)) return undefined;
    const confirmed =
      reservation.paymentState === "paid" &&
      reservation.reservationState === "confirmed";
    const record = confirmed ? yield* loadDotyposReservation : undefined;
    const resendable = record?.status === "CONFIRMED";
    const now = yield* currentInstant;
    const people = toReservationPeopleView(booked.value, { now, resendable });

    if (reservation.reservationDetails.kind === "table" && resendable) {
      const { interval, seats } = decodeBookedReservation(record);
      if (
        Option.isSome(interval) &&
        Option.isSome(seats) &&
        canAddOfficePerson(people, seats.value) &&
        Temporal.Instant.compare(now, interval.value.endsAt) < 0
      ) {
        return { people, inviteeAdditionEndsAt: interval.value.endsAt };
      }
    }

    return { people };
  });

  /** Shares the live reservation read between the status and its summary. */
  const loadReservationRecord = (id: DotyposReservationId | null) =>
    id === null
      ? Effect.undefined
      : Effect.suspend(() => records.get(id)).pipe(
          Effect.timeoutOrElse({
            duration: summaryTimeout,
            orElse: () =>
              Effect.logWarning(
                "Checkout status reservation load timed out"
              ).pipe(Effect.as(undefined)),
          }),
          Effect.tapError((cause) =>
            Effect.logWarning("Checkout status reservation load failed", {
              cause,
            })
          ),
          Effect.orElseSucceed(() => undefined)
        );

  const readWindowCard = Effect.fnUntraced(function* (
    window: PaymentWindow,
    attempt: PaymentAttempt
  ) {
    if (
      !window.cardAttemptId ||
      attempt.orderId !== window.orderId ||
      attempt.workspaceReservationId !== reservationIdForOrder(window.orderId)
    )
      return null;
    if (
      attempt.id !== window.cardAttemptId &&
      !(attempt.id === window.qrAttemptId && attempt.provider === "fio")
    )
      return null;
    const card =
      attempt.id === window.cardAttemptId
        ? attempt
        : yield* paymentAttempts.findById(window.cardAttemptId);
    return isWindowCard(card, window, attempt) ? card : null;
  });

  const readPendingAttempt = Effect.fnUntraced(function* (
    reservation: WorkspaceReservation
  ) {
    const active = reservation.activePaymentAttemptId;
    if (!active) return null;
    const attempt = yield* paymentAttempts.findById(active);
    if (
      attempt?.id !== active ||
      attempt.workspaceReservationId !== reservation.id
    )
      return null;
    return attempt;
  });

  /**
   * Switching methods keeps the first attempt as the accepted price of the
   * pending order. Its card can end separately, even when QR came first.
   * Only a card linked to this same window may supply that outcome.
   */
  const readStatusPayment = Effect.fnUntraced(function* (
    reservation: WorkspaceReservation,
    knownWindow?: PaymentWindow
  ) {
    if (reservation.paymentState !== "pending") {
      const attempt = yield* paymentAttempts.findDisplayableForReservation({
        workspaceReservationId: reservation.id,
        activePaymentAttemptId: reservation.activePaymentAttemptId ?? undefined,
        paymentState: reservation.paymentState,
      });
      return { attempt, sharedWindow: false, windowCard: null };
    }

    const attempt = yield* readPendingAttempt(reservation);
    if (!attempt) return { attempt, sharedWindow: false, windowCard: null };
    const window =
      knownWindow ?? (yield* qrPayments.findPaymentWindow(reservation.id));
    if (!window) return { attempt, sharedWindow: false, windowCard: null };
    const windowCard =
      reservation.reservationState === "held"
        ? yield* readWindowCard(window, attempt)
        : null;
    return { attempt, sharedWindow: true, windowCard };
  });

  /**
   * Loads what the summary needs at once: the status payment, the
   * Dotypos reservation when the attempt is likely usable, the table
   * inventory, and the seating-map release.
   */
  const loadSummarySources = (input: {
    readonly payment: ReadStatusPayment;
    readonly loadDotyposReservation: Effect.Effect<
      ReservationRecord | undefined
    >;
    readonly prefetchDotyposReservation: boolean;
  }) =>
    Effect.flatMap(workspaceStatementConcurrency, (concurrency) =>
      Effect.all(
        [
          input.payment,
          input.prefetchDotyposReservation
            ? input.loadDotyposReservation
            : Effect.void,
          inventory.tables.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Checkout status tables load failed", {
                cause,
              })
            ),
            Effect.orElseSucceed(() => [])
          ),
          seatingMap.isOpen,
        ],
        { concurrency }
      )
    );

  const reconstructSummary = Effect.fn(
    "CheckoutStatusService.reconstructSummary"
  )(
    function* (
      reservation: WorkspaceReservation,
      loadDotyposReservation: Effect.Effect<ReservationRecord | undefined>,
      payment: ReadStatusPayment
    ) {
      yield* Effect.logDebug("Checkout status summary reconstruction started");
      const emptyReconstruction: CheckoutStatusReconstruction = {
        reservation: getEmptyCheckoutStatusReservation(
          reservation.reservationDetails
        ),
      };

      if (!reservation.dotyposReservationId) {
        yield* Effect.logWarning(
          "Checkout status summary missing Dotypos reservation id"
        );
        return emptyReconstruction;
      }

      const prefetchDotyposReservation =
        isSummaryLikelyDisplayable(reservation);

      const [
        { attempt, windowCard },
        prefetchedDotyposReservation,
        tables,
        seatingMapEnabled,
      ] = yield* loadSummarySources({
        payment,
        loadDotyposReservation,
        prefetchDotyposReservation,
      });
      yield* Effect.logDebug(
        "Checkout status summary attempt lookup completed"
      );

      if (!attempt) {
        // A payment that ended unpaid has no attempt to show.
        yield* Effect.logWithLevel(
          isEndedUnpaidPaymentState(reservation.paymentState) ? "Debug" : "Warn"
        )("Checkout status summary missing payment attempt");
        return emptyReconstruction;
      }
      yield* Effect.annotateLogsScoped({
        paymentAttemptId: attempt.id,
        paymentAttemptState: attempt.state,
      });

      if (
        windowCard?.id !== attempt.id &&
        !canUseAttemptForSummary(attempt, reservation)
      ) {
        yield* Effect.logWarning(
          "Checkout status summary unusable payment attempt"
        );
        return emptyReconstruction;
      }

      const dotyposReservation = prefetchDotyposReservation
        ? prefetchedDotyposReservation
        : yield* loadDotyposReservation;

      if (!dotyposReservation) {
        yield* Effect.logWarning(
          "Checkout status summary missing Dotypos reservation"
        );
        return emptyReconstruction;
      }
      yield* Effect.logDebug(
        "Checkout status summary Dotypos reservation loaded"
      );

      const booked = decodeBookedReservation(
        dotyposReservation,
        reservation.reservationDetails
      );
      const placement = {
        dotyposReservation,
        tables,
        seatingMap: seatingMapEnabled,
        occupiedInterval: booked.occupiedInterval,
      };
      const timing = yield* getDotyposReservationTiming({
        reservationId: reservation.id,
        reservation: booked,
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(
            "Checkout status summary reservation timing invalid",
            { cause }
          )
        ),
        Effect.orElseSucceed(() => undefined)
      );

      if (!timing) {
        const reconstruction: CheckoutStatusReconstruction = {
          reservation: emptyReconstruction.reservation,
          placement,
        };

        return reconstruction;
      }

      const statusReservation = toStatusReservation({
        reservation,
        booked,
        timing,
        attempt,
      });
      const bookedSelectionSource = toBookedSelectionSource({
        details: reservation.reservationDetails,
        booked,
        timing,
      });

      yield* Effect.logDebug("Checkout status summary reconstructed");

      const reconstruction: CheckoutStatusReconstruction = {
        reservation: statusReservation,
        placement,
        bookedSelectionSource,
      };

      return reconstruction;
    },
    (effect, reservation) =>
      effect.pipe(
        Effect.scoped,
        Effect.annotateLogs({
          reservationId: reservation.id,
          dotyposReservationId: reservation.dotyposReservationId,
          reservationKind: reservation.reservationDetails.kind,
        })
      )
  );

  /**
   * Loads the support contact prefill for statuses that show it. Best
   * effort: the status renders without a prefill when Dotypos is slow.
   */
  const loadSupportContactPrefill = Effect.fn(
    "CheckoutStatusService.loadSupportContactPrefill"
  )(function* (reservation: WorkspaceReservation) {
    return yield* dotypos.getCustomer(reservation.dotyposCustomerId).pipe(
      Effect.map(
        Option.match({
          onNone: () => undefined,
          onSome: getSupportContactPrefill,
        })
      ),
      Effect.timeoutOrElse({
        duration: summaryTimeout,
        orElse: () => Effect.undefined,
      }),
      Effect.tapError((cause) =>
        Effect.logWarning("Checkout status support contact load failed", {
          cause,
        })
      ),
      Effect.orElseSucceed(() => undefined)
    );
  });

  /**
   * The booked selection of a payment that ended without settling, which a
   * retry's reservation-page link reopens. The interval comes from
   * the Dotypos reservation, which stays readable after hold cleanup cancels
   * it. Best effort: without it the page starts a plain new reservation.
   */
  const loadRetrySelection = Effect.fn(
    "CheckoutStatusService.loadRetrySelection"
  )(
    (input: {
      readonly reservation: WorkspaceReservation;
      readonly dotyposReservationId: DotyposReservationId;
    }) =>
      Effect.succeed(input).pipe(
        Effect.bind("booked", ({ dotyposReservationId, reservation }) =>
          records
            .get(dotyposReservationId)
            .pipe(
              Effect.map((record) =>
                decodeBookedReservation(record, reservation.reservationDetails)
              )
            )
        ),
        Effect.bind("timing", ({ reservation, booked }) =>
          getDotyposReservationTiming({
            reservationId: reservation.id,
            reservation: booked,
          })
        ),
        Effect.map(({ reservation, booked, timing }) =>
          toBookedSelectionSource({
            details: reservation.reservationDetails,
            booked,
            timing,
          })
        ),
        Effect.timeoutOrElse({
          duration: summaryTimeout,
          orElse: () =>
            Effect.logWarning(
              "Checkout status retry selection load timed out"
            ).pipe(Effect.as(undefined)),
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Checkout status retry selection load failed", {
            cause,
          })
        ),
        Effect.orElseSucceed(() => undefined)
      ),
    (effect, { reservation }) =>
      effect.pipe(
        Effect.annotateLogs({
          reservationId: reservation.id,
          dotyposReservationId: reservation.dotyposReservationId,
          reservationKind: reservation.reservationDetails.kind,
        })
      )
  );

  /** Loads the retry selection only for a payment the customer may retry. */
  const loadOfferedRetrySelection = (reservation: WorkspaceReservation) =>
    Option.match(getRetryDotyposReservationId(reservation), {
      onNone: () => Effect.undefined,
      onSome: (dotyposReservationId) =>
        loadRetrySelection({ reservation, dotyposReservationId }),
    });

  /**
   * A provider payment unsettled past the abandonment cutoff may never settle,
   * so the page stops promising confirmation and offers support. Hold
   * cleanup later expires an empty order, which then allows a new booking.
   * Its stored payment page is offered again while the provider's order
   * shows no activity (`refreshed` when the refresh just read it, else one
   * bounded lookup), and within the provisional reopening window when the
   * provider can't be asked.
   */
  const getPendingPaymentTiming = Effect.fn(
    "CheckoutStatusService.getPendingPaymentTiming"
  )(function* (
    reservation: WorkspaceReservation,
    now: Temporal.Instant,
    refreshed: PaymentPageProviderObservation | undefined,
    payment: ReadStatusPayment
  ) {
    const { attempt, sharedWindow, windowCard } = yield* payment;
    if (!attempt) return undefined;

    const overdue =
      Temporal.Instant.compare(
        now,
        getPaymentAttemptAbandonmentCutoff(attempt)
      ) >= 0;
    const reopenable =
      !sharedWindow &&
      !overdue &&
      (yield* isPaymentPageReopenable(reservation, attempt, now, refreshed));
    return {
      overdue,
      details: {
        ...(isDeclinedCard(windowCard) && { cardDeclined: true as const }),
        ...(reopenable && { paymentPageReopenable: true as const }),
      },
    };
  });

  const isPaymentPageReopenable = Effect.fnUntraced(function* (
    reservation: WorkspaceReservation,
    attempt: PaymentAttempt,
    now: Temporal.Instant,
    refreshed: PaymentPageProviderObservation | undefined
  ) {
    if ("closed" in getPaymentPageToReopen(attempt, now)) return false;
    const observation =
      refreshed ??
      (yield* paymentPageProviderStatus.observe({ attempt, reservation }));
    // The provider may answer after the abandonment cutoff passed.
    const answeredAt = refreshed ? now : yield* currentInstant;
    return (
      decidePaymentPageReopening(attempt, answeredAt, observation) === "open"
    );
  });

  /**
   * The delivery status the customer reads. A finished booking's new access
   * details report `failed` once they are not getting through, whatever step
   * they wait in, so every client warns instead of showing progress.
   */
  const resolveFulfillmentStatus = Effect.fn(
    "CheckoutStatusService.resolveFulfillmentStatus"
  )(function* (
    reservation: WorkspaceReservation,
    status: CheckoutReservationStatusKind
  ) {
    const fulfillmentStatus = reservation.fulfillmentState;
    if (getOrderAccessUpdate({ status, fulfillmentStatus }) !== "pending") {
      return fulfillmentStatus;
    }
    return (yield* reservations.isAccessUpdateFailed(reservation.id))
      ? "failed"
      : fulfillmentStatus;
  });

  /** The retry itself refuses both kinds of unpaid order. */
  const paymentRetryRestrictions = Effect.fnUntraced(function* (
    reservation: WorkspaceReservation
  ) {
    const newest = yield* paymentAttempts.findNewestForReservation(
      reservation.id
    );
    if (newest?.unpaidOutcome === "bank_step_unfinished") {
      return {
        paymentRetryUnavailable: true as const,
        paymentUnfinishedAtBankStep: true as const,
      };
    }
    if (yield* qrPayments.findPaymentWindow(reservation.id)) {
      return { paymentRetryUnavailable: true as const };
    }
    return {};
  });

  /** Derives the customer status from the local and provider states. */
  const resolveStatusKind = Effect.fn(
    "CheckoutStatusService.resolveStatusKind"
  )(function* (
    reservation: WorkspaceReservation,
    refreshed: PaymentPageProviderObservation | undefined,
    loadDotyposReservation: Effect.Effect<ReservationRecord | undefined>,
    payment: ReadStatusPayment
  ) {
    const latePaymentRecovery =
      yield* latePaymentRecoveries.findLatestByWorkspaceReservationId(
        reservation.id
      );
    const latePaymentStatusKind = getLatePaymentStatusKind(
      reservation,
      latePaymentRecovery
    );
    if (latePaymentStatusKind) {
      return {
        showPlacement: false,
        statusKind: latePaymentStatusKind,
        paymentDetails: {},
      };
    }
    // A recorded withdrawal ends the booking before its cancellation finishes.
    const cancelled =
      (yield* isReservationCancelled(reservation, loadDotyposReservation)) ||
      reservation.cancellationCause === "customer_withdrawal" ||
      (yield* reservations.isWithdrawn(reservation.id));
    const now = yield* currentInstant;
    const statusKind = cancelled
      ? ("reservation_cancelled" as const)
      : toCheckoutStatusKind(reservation, now);
    const timing =
      statusKind === "pending"
        ? yield* getPendingPaymentTiming(reservation, now, refreshed, payment)
        : undefined;
    return {
      showPlacement: !cancelled,
      statusKind: timing?.overdue
        ? ("payment_pending_delayed" as const)
        : statusKind,
      paymentDetails: checkoutStatusTraits[statusKind].offersPaymentRetryInPlace
        ? yield* paymentRetryRestrictions(reservation)
        : timing?.details,
    };
  });

  /**
   * Looks the status up; `refreshed` is what a refresh's verification just
   * read from the provider's order, so the page isn't read twice.
   */
  const lookUpStatus = Effect.fn("CheckoutStatusService.getStatus")(
    function* (
      input: CheckoutStatusLookup,
      refreshed: PaymentPageProviderObservation | undefined,
      knownWindow?: PaymentWindow
    ) {
      yield* Effect.logInfo("Checkout status lookup started");

      const reservation = yield* reservations.findById(input.orderId);
      yield* Effect.logDebug("Checkout status reservation lookup completed");

      if (!reservation) {
        // Vercel reads a review account's sandbox order, which has no row.
        const result: CheckoutStatusViewModel = {
          orderId: input.orderId,
          returnOutcome: input.returnOutcome,
          status: "not_found",
        };

        yield* Effect.annotateLogsScoped({ status: result.status });
        yield* Effect.logInfo("Checkout status lookup completed");

        return result;
      }

      const timeoutReconstruction: CheckoutStatusReconstruction = {
        reservation: getEmptyCheckoutStatusReservation(
          reservation.reservationDetails
        ),
      };
      const loadDotyposReservation = yield* Effect.cached(
        loadReservationRecord(reservation.dotyposReservationId)
      );
      const payment = yield* Effect.cached(
        readStatusPayment(reservation, knownWindow)
      );
      const [
        {
          showPlacement,
          statusKind,
          fulfillmentStatus,
          paymentDetails,
          supportContactPrefill,
          reservationPeople,
        },
        reconstruction,
        retrySelectionSource,
      ] = yield* Effect.flatMap(workspaceStatementConcurrency, (concurrency) =>
        Effect.all(
          [
            Effect.gen(function* () {
              const [status, reservationPeople] = yield* Effect.all(
                [
                  resolveStatusKind(
                    reservation,
                    refreshed,
                    loadDotyposReservation,
                    payment
                  ),
                  reservation.reservationDetails.kind === "office" ||
                  reservation.reservationDetails.kind === "table"
                    ? loadReservationPeople(reservation, loadDotyposReservation)
                    : Effect.undefined,
                ],
                { concurrency }
              );
              const fulfillmentStatus = yield* resolveFulfillmentStatus(
                reservation,
                status.statusKind
              );
              const supportContactPrefill =
                (input.includeSupportContact ?? true) &&
                (checkoutStatusTraits[status.statusKind].showsCustomerContact ||
                  getOrderAccessUpdate({
                    status: status.statusKind,
                    fulfillmentStatus,
                  }) !== undefined ||
                  reservationPeople !== undefined)
                  ? yield* loadSupportContactPrefill(reservation)
                  : undefined;
              return {
                ...status,
                fulfillmentStatus,
                reservationPeople,
                supportContactPrefill,
              };
            }),
            reconstructSummary(
              reservation,
              loadDotyposReservation,
              payment
            ).pipe(
              Effect.timeoutOrElse({
                duration: summaryTimeout,
                orElse: () =>
                  Effect.logWarning(
                    "Checkout status summary reconstruction timed out",
                    { reservationId: reservation.id }
                  ).pipe(Effect.as(timeoutReconstruction)),
              })
            ),
            loadOfferedRetrySelection(reservation),
          ],
          { concurrency }
        )
      );

      // A cancelled reservation or one still in late-payment recovery has no
      // place to show. A slow overlap read should leave the summary intact.
      const source = showPlacement ? reconstruction.placement : undefined;
      const openSpaceExcludedTableIds = source?.tables.length
        ? yield* loadOpenSpaceTableExclusions(
            [
              {
                id: reservation.id,
                reservationDetails: reservation.reservationDetails,
                occupiedInterval: source.occupiedInterval,
              },
            ],
            { dotypos, reservations }
          ).pipe(
            Effect.timeout(summaryTimeout),
            Effect.map((exclusions) => exclusions.get(reservation.id)),
            Effect.tapError((cause) =>
              Effect.logWarning(
                "Checkout status Open Space table exclusions load failed",
                {
                  cause,
                }
              )
            ),
            Effect.orElseSucceed(() => undefined)
          )
        : undefined;
      const placement =
        source &&
        getCustomerReservationPlacement({
          ...source,
          reservationDetails: reservation.reservationDetails,
          openSpaceExcludedTableIds,
        });

      const resultBase: CheckoutReservationStatusViewModelBase = {
        orderId: reservation.id,
        returnOutcome: input.returnOutcome,
        status: statusKind,
        paymentStatus: reservation.paymentState,
        fulfillmentStatus,
        ...placement,
        ...(supportContactPrefill && { supportContactPrefill }),
        ...paymentDetails,
        // A late payment that settled takes over the status, and with it the
        // retry of the payment it replaced.
        ...(checkoutStatusTraits[statusKind].offersReservationRetry &&
          retrySelectionSource && { retrySelectionSource }),
        ...(reconstruction.bookedSelectionSource && {
          bookedSelectionSource: reconstruction.bookedSelectionSource,
        }),
      };
      const result: CheckoutReservationStatusViewModel = {
        ...resultBase,
        ...reconstruction.reservation,
        ...reservationPeople,
      };

      yield* Effect.annotateLogsScoped({
        status: result.status,
        reservationKind: result.kind,
      });
      yield* Effect.logInfo("Checkout status lookup completed");

      return result;
    },
    (effect, input) =>
      effect.pipe(
        Effect.scoped,
        Effect.tapError((cause) =>
          Effect.logError("Checkout status lookup failed", { cause })
        ),
        Effect.annotateLogs({ ...input })
      )
  );

  return {
    getStatus: (input: CheckoutStatusLookup) => lookUpStatus(input, undefined),
    refreshStatus: Effect.fn("CheckoutStatusService.refreshStatus")(
      function* (input) {
        yield* Effect.logInfo("Checkout status refresh started");
        // Pass days and review samples have no order of their own, so no
        // provider payment to refresh.
        const ownOrderId = findReservationOrderId(input.orderId);
        if (Option.isNone(ownOrderId)) {
          return yield* lookUpStatus(input, undefined);
        }
        const orderId = ownOrderId.value;
        // The QR payment settles through the Fio worker, so a refresh asks the
        // provider only about the card payment. Once that ended, the
        // late-payment job follows it up.
        const window = yield* qrPayments.findPaymentWindow(input.orderId);
        if (window) {
          const card = yield* qrPayments.findCardAttempt(input.orderId);
          if (!card || !isReusableAttemptState(card.state)) {
            return yield* lookUpStatus(input, undefined, window);
          }
          const result = yield* finalization.finalizePendingProviderPayment({
            orderId,
            paymentAttemptId: card.id,
            verificationDeadline: refreshVerificationBudget,
          });
          yield* Effect.annotateLogsScoped(
            providerPaymentFinalizationLogFields(result)
          );
          return yield* lookUpStatus(input, undefined, window);
        }
        const verificationStartedAt = yield* Clock.currentTimeMillis;
        const remainingVerificationBudget = Clock.currentTimeMillis.pipe(
          Effect.map((now) =>
            Duration.max(
              Duration.subtract(
                refreshVerificationBudget,
                Duration.millis(now - verificationStartedAt)
              ),
              Duration.zero
            )
          )
        );

        // Finalization resolves the order's handler and active attempt.
        // an order without one returns not_found and renders as stored.
        const result = yield* finalization.finalizePendingProviderPayment({
          orderId,
          verificationDeadline: refreshVerificationBudget,
        });
        yield* Effect.annotateLogsScoped(
          providerPaymentFinalizationLogFields(result)
        );
        yield* Effect.logInfo("Checkout status refresh finalization completed");

        if (result === "not_pending") {
          // A slow finalization lookup can lose a race with a concurrent
          // terminal transition. Start the late-payment lookup only when one
          // full provider request still fits the shared budget; otherwise the
          // success notification or a later refresh verifies it.
          const remaining = yield* remainingVerificationBudget;
          if (
            Duration.isLessThan(remaining, paymentVerificationRequestTimeout)
          ) {
            yield* Effect.logWarning(
              "Checkout status refresh deferred late-payment verification",
              { remainingMilliseconds: Duration.toMillis(remaining) }
            );
          } else {
            const latePayment =
              yield* latePaymentVerification.startRecoveryIfSettled({
                orderId,
                verificationDeadline: remaining,
              });
            yield* Effect.annotateLogsScoped({ latePayment });
          }
        }

        if (result !== "terminal") {
          const level =
            result === "not_verifiable" || result === "verification_mismatch"
              ? "Warn"
              : "Info";
          yield* Effect.logWithLevel(level)(
            "Checkout status refresh finalization returned non-terminal",
            { result }
          );
        }

        const status = yield* lookUpStatus(
          input,
          refreshedPaymentPageObservation(result)
        );
        yield* Effect.annotateLogsScoped(
          Match.value(status).pipe(
            Match.when({ status: "not_found" }, ({ status }) => ({ status })),
            Match.orElse(({ kind, status }) => ({
              status,
              reservationKind: kind,
            }))
          )
        );
        yield* Effect.logInfo("Checkout status refresh completed");

        return status;
      },
      (effect, input) =>
        effect.pipe(
          Effect.scoped,
          Effect.tapError((cause) =>
            Effect.logError("Checkout status refresh failed", { cause })
          ),
          Effect.annotateLogs({ ...input })
        )
    ),
  };
});

/**
 * A reservation order's checkout status, refreshed against its payment
 * provider when asked. Booked selections come as their sources, which
 * Vercel turns into reservation-page links.
 */
export class ReservationCheckoutStatus extends Context.Service<
  ReservationCheckoutStatus,
  ICheckoutStatusService
>()("@deskohub-workspace/checkout/ReservationCheckoutStatus") {
  /** Defers late-payment verification when less than `timeout` remains. */
  static withVerificationTimeout = (timeout: Duration.Duration) =>
    Layer.effect(this, makeReservationCheckoutStatus(timeout));
}
