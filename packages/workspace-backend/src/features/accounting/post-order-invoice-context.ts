import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option } from "effect";
import { openHeldReservationLink } from "../reservation/backend/held-reservation-link";
import { openReservationAccessCookie } from "../reservation/backend/reservation-access-cookie";
import type { WorkspaceReservation } from "../reservation/backend/workspace-reservation-lookup";
import { isFulfilledReservation } from "../reservation/fulfilled-reservation";
import type { AccountingDocumentSnapshot } from "./accounting-document-snapshot-schema";
import type { ReservationInvoice } from "./invoice-record";

type InvoiceReservation = Pick<
  WorkspaceReservation,
  | "id"
  | "locale"
  | "paymentState"
  | "reservationState"
  | "fulfilledAt"
  | "activePaymentAttemptId"
  | "dotyposCustomerId"
  | "reservationPurpose"
>;

interface PostOrderInvoiceReads<
  ReservationError,
  SnapshotError,
  InvoiceError,
  R,
> {
  readonly findReservation: (
    id: WorkspaceReservationId
  ) => Effect.Effect<InvoiceReservation | null, ReservationError, R>;
  readonly isBookingRunning: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, ReservationError, R>;
  readonly isWithdrawn?: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, ReservationError, R>;
  readonly findSnapshot: (
    id: PaymentAttemptId
  ) => Effect.Effect<AccountingDocumentSnapshot | null, SnapshotError, R>;
  readonly findLiveInvoice: (
    id: PaymentAttemptId
  ) => Effect.Effect<ReservationInvoice | null, InvoiceError, R>;
  readonly findLatestInvoice: (
    id: WorkspaceReservationId
  ) => Effect.Effect<ReservationInvoice | null, InvoiceError, R>;
}

/**
 * What the post-order page offers: creating the invoice, resending the live
 * one, nothing because the reservation's latest invoice was cancelled and no
 * new one can be created here, or nothing at all.
 */
export type PostOrderInvoiceState =
  | "create"
  | "issued"
  | "cancelled"
  | "unavailable";

export interface PostOrderInvoiceAccess {
  readonly orderId: WorkspaceReservationId;
  readonly locale: Locale;
  readonly accessCookie?: string;
}

export const getPostOrderContext = Effect.fn(
  "ReservationInvoiceService.getPostOrderContext"
)(function* <ReservationError, SnapshotError, InvoiceError, R>(
  input: PostOrderInvoiceAccess,
  reads: PostOrderInvoiceReads<ReservationError, SnapshotError, InvoiceError, R>
) {
  const { accessCookie, orderId } = input;
  if (!accessCookie) return { state: "unavailable" as const };
  const authorized = yield* openHeldReservationLink({
    open: (options) =>
      openReservationAccessCookie({ value: accessCookie, orderId }, options),
    isBookingRunning: reads.isBookingRunning(orderId),
  });
  if (Option.isNone(authorized) || authorized.value.locale !== input.locale) {
    return { state: "unavailable" as const };
  }

  const hasCancelledLatestInvoice = (reservationId: WorkspaceReservationId) =>
    reads
      .findLatestInvoice(reservationId)
      .pipe(Effect.map((latest) => Boolean(latest?.cancellation)));

  const reservation = yield* reads.findReservation(input.orderId);
  const withdrawn =
    reservation !== null && reads.isWithdrawn
      ? yield* reads.isWithdrawn(reservation.id)
      : false;
  if (
    !isPostOrderInvoiceableReservation(reservation, input.locale) ||
    withdrawn
  ) {
    // Cancelling or withdrawing a reservation's invoice cancels the reservation
    // too, so its link still says what happened to the invoice.
    return reservation?.locale === input.locale &&
      (yield* hasCancelledLatestInvoice(reservation.id))
      ? { state: "cancelled" as const }
      : { state: "unavailable" as const };
  }

  const paymentAttemptId = reservation.activePaymentAttemptId;
  const source = yield* reads.findSnapshot(paymentAttemptId);
  if (!isDeliverableReservationSnapshot(source, reservation)) {
    return { state: "unavailable" as const };
  }

  const invoice = yield* reads.findLiveInvoice(paymentAttemptId);
  if (invoice) {
    return { state: "issued" as const, paymentAttemptId };
  }
  // Only a reservation that asked for no invoice creates one here, a
  // replacement of a cancelled one included; issuance refuses it for a
  // reservation that is being cancelled.
  if (!isUnrequestedPersonalInvoice(reservation, source)) {
    return (yield* hasCancelledLatestInvoice(reservation.id))
      ? { state: "cancelled" as const }
      : { state: "unavailable" as const };
  }

  return { state: "create" as const, paymentAttemptId, source };
});

type PostOrderInvoiceableReservation = InvoiceReservation & {
  readonly fulfilledAt: Temporal.Instant;
  readonly activePaymentAttemptId: PaymentAttemptId;
};

/** A paid, confirmed reservation in the page's locale whose access code was delivered. */
const isPostOrderInvoiceableReservation = (
  reservation: InvoiceReservation | null,
  locale: Locale
): reservation is PostOrderInvoiceableReservation =>
  reservation !== null &&
  reservation.locale === locale &&
  reservation.paymentState === "paid" &&
  reservation.reservationState === "confirmed" &&
  isFulfilledReservation(reservation) &&
  Boolean(reservation.activePaymentAttemptId);

/** The reservation's own snapshot, with a frozen recipient to deliver to. */
const isDeliverableReservationSnapshot = (
  source: AccountingDocumentSnapshot | null,
  reservation: InvoiceReservation
): source is AccountingDocumentSnapshot =>
  source !== null &&
  Boolean(source.delivery) &&
  source.workspaceReservationId === reservation.id &&
  source.dotyposCustomerId === reservation.dotyposCustomerId;

/** A personal reservation that asked for no invoice when it was paid. */
const isUnrequestedPersonalInvoice = (
  reservation: InvoiceReservation,
  source: AccountingDocumentSnapshot
) =>
  reservation.reservationPurpose === "personal" &&
  source.billing?.purpose === "personal" &&
  source.billing.invoice === "none" &&
  source.buyer.kind === "person";
