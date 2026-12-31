import type { CustomerReservationProduct } from "@deskohub/workspace-domain/features/account/reservation-product-name";
import type { CheckoutStatusKind } from "@deskohub/workspace-domain/features/checkout/checkout-status-kind";
import type { CheckoutStatusSnapshot } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Match, Option } from "effect";
import type {
  FulfillmentState,
  PaymentState,
} from "../../../db/schema/workspace-reservations";
import {
  type CustomerReservationHistory,
  type CustomerReservationStatus,
  type CustomerReservationSummary,
  groupCustomerReservations,
} from "../../account/customer-reservation-history";
import type { CheckoutStatusReturnOutcome } from "../../checkout/backend/checkout/reservation-checkout-status.service";
import { getStoredRebookingSelection } from "../../reservation/backend/booking-selection";
import type { ReviewSandboxReservation } from "./review-sandbox-reservation";

type ReservationState = ReviewSandboxReservation["state"];

const historyStatuses = {
  open: "pending",
  cancelled: "cancelled",
  expired: "cancelled",
  completed: "confirmed",
} as const satisfies Record<ReservationState, CustomerReservationStatus>;

const toHistoryProduct = (
  details: ReviewSandboxReservation["details"]
): CustomerReservationProduct =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ entryTier }): CustomerReservationProduct => ({
        kind: "cowork",
        tier: entryTier,
      }),
      "meeting-room": (): CustomerReservationProduct => ({
        kind: "meeting-room",
      }),
      office: (): CustomerReservationProduct => ({ kind: "office" }),
      table: (): CustomerReservationProduct => ({ kind: "table" }),
    })
  );

/** What booking a sandbox reservation again sends, as for a real one. */
const getSandboxRebookingSelection = (reservation: ReviewSandboxReservation) =>
  getStoredRebookingSelection({
    details: reservation.details,
    booked: { seats: Option.some(reservation.seats) },
    timing: {
      reservedFrom: reservation.startsAt,
      reservedUntil: reservation.endsAt,
    },
  });

const toHistorySummary = (
  reservation: ReviewSandboxReservation
): CustomerReservationSummary => {
  const bookedSelection = getSandboxRebookingSelection(reservation);
  return {
    id: reservation.orderId,
    workspaceReservationId: reservation.orderId,
    reviewSandbox: true,
    product: toHistoryProduct(reservation.details),
    startsAt: reservation.startsAt.toString(),
    ...(reservation.setupStartsAt && {
      setupStartsAt: reservation.setupStartsAt.toString(),
    }),
    endsAt: reservation.endsAt.toString(),
    seats: reservation.seats,
    status: historyStatuses[reservation.state],
    ...(bookedSelection && { bookedSelection }),
  };
};

/** A review account's sandbox reservations as its history, newest start first. */
export const toReviewSandboxHistory = (
  reservations: readonly ReviewSandboxReservation[],
  now: Temporal.Instant
): CustomerReservationHistory => ({
  kind: "available",
  groups: groupCustomerReservations(
    reservations
      .toSorted((a, b) => Temporal.Instant.compare(b.startsAt, a.startsAt))
      .map(toHistorySummary),
    now
  ),
});

/**
 * How each sandbox state reads on the status page: an open hold awaits a
 * payment it never gets, and a sample is a confirmed booking.
 */
const statusStates = {
  open: {
    status: "created",
    paymentStatus: "not_started",
    fulfillmentStatus: "not_started",
  },
  cancelled: {
    status: "cancelled",
    paymentStatus: "cancelled",
    fulfillmentStatus: "not_started",
  },
  expired: {
    status: "expired",
    paymentStatus: "expired",
    fulfillmentStatus: "not_started",
  },
  completed: {
    status: "fulfilled",
    paymentStatus: "paid",
    fulfillmentStatus: "fulfilled",
  },
} as const satisfies Record<
  ReservationState,
  {
    readonly status: Exclude<CheckoutStatusKind, "not_found">;
    readonly paymentStatus: PaymentState;
    readonly fulfillmentStatus: FulfillmentState;
  }
>;

/** A sandbox reservation as its status page shows it, without access. */
export const toReviewSandboxSnapshot = (
  reservation: ReviewSandboxReservation,
  returnOutcome: CheckoutStatusReturnOutcome
): CheckoutStatusSnapshot => {
  const view = {
    orderId: reservation.orderId,
    returnOutcome,
    ...statusStates[reservation.state],
    bookedSelectionSource: {
      details: reservation.details,
      seats: reservation.seats,
      reservedFrom: reservation.startsAt,
      reservedUntil: reservation.endsAt,
    },
  };
  const summary = {
    price: reservation.total,
    reservedFrom: reservation.startsAt,
    reservedUntil: reservation.endsAt,
  };
  return Match.value(reservation.details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (details): CheckoutStatusSnapshot => ({
        ...view,
        kind: "cowork",
        summary: { ...summary, ...details },
      }),
      "meeting-room": (details): CheckoutStatusSnapshot => ({
        ...view,
        kind: "meeting-room",
        summary: {
          ...summary,
          ...details,
          ...(reservation.setupStartsAt && {
            setupFrom: reservation.setupStartsAt,
          }),
        },
      }),
      office: (details): CheckoutStatusSnapshot => ({
        ...view,
        kind: "office",
        summary: { ...summary, ...details, seats: reservation.seats },
      }),
      table: (details): CheckoutStatusSnapshot => ({
        ...view,
        kind: "table",
        summary: { ...summary, ...details, seats: reservation.seats },
      }),
    })
  );
};
