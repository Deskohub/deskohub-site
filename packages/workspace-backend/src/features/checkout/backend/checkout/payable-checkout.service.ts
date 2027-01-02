import {
  type DotyposReadFailure,
  type DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { PayStateBinding } from "@deskohub/workspace-domain/features/checkout/pay-state-binding";
import type { OrderKind } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../../db/database.service";
import { WorkspaceDotyposLayer } from "../../../../shared/backend/config/dotypos.config";
import type { SealedStateTokenError } from "../../../../shared/sealed-state";
import { SealedStateKeys } from "../../../../shared/sealed-state-keys.service";
import { findReservationEntryClaim } from "../../../passes/backend/reservation-entry-claim";
import { isPaidBooking } from "../../../reservation/backend/reservation-supersession";
import type { WorkspaceReservationDetailsMalformedError } from "../../../reservation/backend/stored-reservation-details";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import {
  decodeOptionalWorkspaceReservation,
  findWorkspaceReservationByIdWithDatabase,
  selectCurrentWorkspaceReservationBySessionKey,
  type WorkspaceReservation,
} from "../../../reservation/backend/workspace-reservation-lookup";
import { deriveCheckoutSessionKeys } from "../checkout-lookup-keys";
import type { RetriedPaymentAttempt } from "../payment/payment-provider";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import {
  CheckoutUnavailableError,
  type CheckoutUnavailableReason,
} from "./checkout-unavailable";
import {
  PayState,
  type PayStatePage,
  type PayStateTokenError,
  type PayStateWithHoldExpiry,
  type SignedPayState,
} from "./pay-state";
import {
  findPayStateAttemptRefusal,
  getPayStateBinding,
} from "./pay-state-contract";
import { withPayStateHoldExpiry } from "./pay-state-hold-deadline";
import { isUnopenedPaymentAttempt } from "./reusable-payment-attempt";

/**
 * A reservation that holds its booking until its stored deadline, under the
 * Dotypos reservation that books it.
 */
export type PayableReservation = WorkspaceReservation & {
  readonly reservationHoldExpiresAt: Temporal.Instant;
  readonly dotyposReservationId: DotyposReservationId;
};

/**
 * An opened Pay state whose order was payable when it was confirmed: the
 * state with its hold deadline, and the reservation it pays for. The
 * reservation's `dotyposCustomerId` is the customer it prices for.
 */
export type OpenCheckout = {
  /**
   * The kind of order the state pays for. Each kind carries what it pays
   * for; only reservation orders are payable here so far.
   */
  readonly kind: Extract<OrderKind, "reservation">;
  readonly state: PayStateWithHoldExpiry;
  readonly reservation: PayableReservation;
  /** The newest attempt bound by this signed retry state. */
  readonly retriedAttempt?: RetriedPaymentAttempt;
};

/** What reading the order's reservation, locally or in Dotypos, can fail with. */
export type PayableCheckoutReadError =
  | SealedStateTokenError
  | EffectDrizzleQueryError
  | WorkspaceReservationDetailsMalformedError
  | DotyposReadFailure;

type PaymentRetryGuard = (
  reservationId: WorkspaceReservationId
) => Effect.Effect<boolean, EffectDrizzleQueryError>;

export interface IPayableCheckout {
  /**
   * Opens a Pay state and confirms its order is payable, as `reconfirm` does.
   * Given a page, the state must also continue on it (`PayState.open`). A
   * token that doesn't open fails as a `PayStateTokenError` and reads no
   * reservation.
   */
  readonly open: (input: {
    readonly payStateToken: string;
    readonly page?: PayStatePage;
    readonly blockPaymentRetry?: PaymentRetryGuard | undefined;
  }) => Effect.Effect<
    OpenCheckout,
    PayStateTokenError | CheckoutUnavailableError | PayableCheckoutReadError
  >;
  /**
   * Confirms, now, that an opened Pay state's order is payable: it is the
   * current reservation of the state's checkout session, held before its
   * deadline both before and after Dotypos reports its reservation still
   * NEW.
   *
   * The answer holds only for the moment it was read. A caller that signs a
   * price or starts a payment on it calls this again immediately before
   * doing so, after its own slow steps; nothing here can enforce that order.
   */
  readonly reconfirm: (
    state: SignedPayState
  ) => Effect.Effect<
    OpenCheckout,
    CheckoutUnavailableError | PayableCheckoutReadError
  >;
  /**
   * The place the state's own order still has, or undefined once it has none:
   * its hold was released, or a newer order of its checkout session replaced
   * it. A place stays the customer's own while they pay and once they have
   * paid, so the state may be an expired one (`PayState.inspect`).
   */
  readonly findOwnBooking: (
    state: SignedPayState
  ) => Effect.Effect<OwnBooking | undefined, PayableCheckoutReadError>;
}

/** The Dotypos booking that holds a customer's own place. */
export type OwnBooking = {
  readonly dotyposReservationId: DotyposReservationId;
  readonly isPaid: boolean;
};

const payableReservationReads = (db: WorkspaceDatabaseClient) => ({
  findById: (id: WorkspaceReservationId) =>
    findWorkspaceReservationByIdWithDatabase(id, db),
  findCurrentByCheckoutSessionKey: (
    checkoutSessionKey: Parameters<
      typeof selectCurrentWorkspaceReservationBySessionKey
    >[1]
  ) =>
    selectCurrentWorkspaceReservationBySessionKey(db, checkoutSessionKey).pipe(
      Effect.flatMap(([reservation]) =>
        decodeOptionalWorkspaceReservation(reservation)
      )
    ),
  findEntryPackClaim: (id: WorkspaceReservationId) =>
    findReservationEntryClaim(db, id),
});

export class PayableCheckout extends Context.Service<
  PayableCheckout,
  IPayableCheckout
>()("PayableCheckout") {
  static fromReservationReads = <R>(
    reads: Effect.Effect<ReturnType<typeof payableReservationReads>, never, R>
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const reservations = yield* reads;
        const paymentAttempts = yield* PaymentAttemptRepository;
        const dotypos = yield* DotyposService;
        const provideSealedStateKeys = Effect.provideService(
          SealedStateKeys,
          yield* SealedStateKeys
        );

        /**
         * Whether the order is the current reservation of its checkout
         * session, and that session is the one the state names. An
         * order-bound state carries no raw session id: only the order's
         * stored session key is known.
         */
        const isCurrentReservation = Effect.fnUntraced(function* (
          binding: PayStateBinding,
          reservation: WorkspaceReservation
        ) {
          if (binding.kind === "session") {
            const checkoutSessionKeys = yield* deriveCheckoutSessionKeys(
              binding.checkoutSessionId
            ).pipe(provideSealedStateKeys);
            if (
              !checkoutSessionKeys.accepted.includes(
                reservation.checkoutSessionKey
              )
            ) {
              return false;
            }
          }
          const current = yield* reservations.findCurrentByCheckoutSessionKey(
            reservation.checkoutSessionKey
          );
          return current?.id === reservation.id;
        });

        /**
         * The order, when it is the current reservation of its checkout
         * session: the state's own session, or for an order-bound (payment
         * retry) state the session the order was booked in, and while the
         * state may still start a payment (`findPayStateAttemptRefusal`).
         */
        const findSessionReservation = Effect.fnUntraced(function* (
          state: SignedPayState,
          blockPaymentRetry?: PaymentRetryGuard
        ) {
          const reservation = yield* reservations.findById(state.orderId);
          if (!reservation) {
            return yield* unavailable(state, "missing_reservation");
          }
          const refuse = (reason: CheckoutUnavailableReason) =>
            unavailable(state, reason, reservation);
          const binding = getPayStateBinding(state);
          if (!binding) {
            return yield* refuse("missing_checkout_session");
          }

          if (
            binding.kind === "order" &&
            blockPaymentRetry &&
            (yield* blockPaymentRetry(reservation.id))
          ) {
            return yield* refuse("payment_ended");
          }

          const newestAttempt =
            binding.kind === "order"
              ? yield* paymentAttempts.findNewestForReservation(reservation.id)
              : null;
          // The retry this state paid has no page yet, so the state may still
          // open it; it starts no other payment.
          const opensUnopenedAttempt =
            newestAttempt !== null &&
            newestAttempt.id === reservation.activePaymentAttemptId &&
            isUnopenedPaymentAttempt(newestAttempt, yield* currentInstant);
          const attemptRefusal = opensUnopenedAttempt
            ? undefined
            : findPayStateAttemptRefusal(
                binding,
                reservation,
                newestAttempt?.id ?? null
              );
          if (attemptRefusal) return yield* refuse(attemptRefusal);
          const retriedAttempt = opensUnopenedAttempt ? null : newestAttempt;
          if (!(yield* isCurrentReservation(binding, reservation))) {
            return yield* refuse("not_current");
          }
          return { reservation, retriedAttempt };
        });

        const reconfirm = Effect.fn("payableCheckout.reconfirm")(function* (
          state: SignedPayState,
          blockPaymentRetry?: PaymentRetryGuard
        ) {
          const { reservation, retriedAttempt } = yield* findSessionReservation(
            state,
            blockPaymentRetry
          );
          const refuse = (reason: CheckoutUnavailableReason) =>
            unavailable(state, reason, reservation);

          const { reservationHoldExpiresAt, dotyposReservationId } =
            reservation;
          // Payment never starts on a hold without a deadline, so it holds
          // nothing.
          if (
            reservation.reservationState !== "held" ||
            reservationHoldExpiresAt === null
          ) {
            return yield* refuse("not_held");
          }
          if (yield* hasPassed(reservationHoldExpiresAt)) {
            return yield* refuse("expired");
          }
          if (!dotyposReservationId) {
            return yield* refuse("missing_dotypos_reservation");
          }
          if (
            state.reservation.kind === "cowork" &&
            "entryPack" in state.quote &&
            state.quote.entryPack
          ) {
            const claim = yield* reservations.findEntryPackClaim(
              reservation.id
            );
            if (
              claim?.status !== "reserved" ||
              claim.passId !== state.quote.entryPack.passId ||
              claim.date !== state.reservation.date
            ) {
              return yield* refuse("not_held");
            }
          }

          const status =
            yield* dotypos.getReservationStatus(dotyposReservationId);
          // The remote read takes time: payment may have completed and the hold
          // may have run out meanwhile, so a refusal from here on names a paid
          // order from the row as it is now.
          const refuseAfterRead = (reason: CheckoutUnavailableReason) =>
            reservations
              .findById(state.orderId)
              .pipe(
                Effect.flatMap((latest) =>
                  Effect.fail(unavailable(state, reason, latest ?? reservation))
                )
              );
          if (status !== "NEW") {
            return yield* refuseAfterRead("dotypos_not_pending");
          }
          if (yield* hasPassed(reservationHoldExpiresAt)) {
            return yield* refuseAfterRead("expired");
          }

          const payable: PayableReservation = {
            ...reservation,
            reservationHoldExpiresAt,
            dotyposReservationId,
          };
          const checkout: OpenCheckout = {
            kind: "reservation",
            state: withPayStateHoldExpiry(state, payable),
            reservation: payable,
            ...(retriedAttempt && {
              retriedAttempt: {
                id: retriedAttempt.id,
                provider: retriedAttempt.provider,
                state: retriedAttempt.state,
                unpaidOutcome: retriedAttempt.unpaidOutcome,
              },
            }),
          };
          return checkout;
        });

        return PayableCheckout.of({
          open: Effect.fn("payableCheckout.open")(function* (input) {
            const state = yield* PayState.open(
              input.payStateToken,
              input.page
            ).pipe(provideSealedStateKeys);
            return yield* reconfirm(state, input.blockPaymentRetry);
          }),
          reconfirm,
          findOwnBooking: Effect.fn("payableCheckout.findOwnBooking")(
            function* (state) {
              const reservation = yield* reservations.findById(state.orderId);
              const binding = getPayStateBinding(state);
              if (!reservation?.dotyposReservationId || !binding) return;
              const isPaid = isPaidBooking(reservation);
              if (!isPaid && reservation.reservationState !== "held") return;
              if (!(yield* isCurrentReservation(binding, reservation))) return;
              return {
                dotyposReservationId: reservation.dotyposReservationId,
                isPaid,
              };
            }
          ),
        });
      })
    );

  static Default = this.fromReservationReads(
    Effect.map(WorkspaceDatabase, ({ db }) => payableReservationReads(db))
  );
}

export const payableCheckoutFromReservations =
  PayableCheckout.fromReservationReads(WorkspaceReservationRepository);

export const localPayableCheckout = payableCheckoutFromReservations.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Live,
      PaymentAttemptRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      ),
      WorkspaceDotyposLayer,
      SealedStateKeys.Default
    )
  )
);

/** Whether `deadline` is at or before the current instant. */
const hasPassed = (deadline: Temporal.Instant) =>
  currentInstant.pipe(
    Effect.map((now) => Temporal.Instant.compare(deadline, now) <= 0)
  );

const unavailable = (
  state: SignedPayState,
  reason: CheckoutUnavailableReason,
  reservation?: Pick<WorkspaceReservation, "id" | "paymentState">
) =>
  new CheckoutUnavailableError({
    orderId: state.orderId,
    reason,
    restartKind: state.reservation.kind,
    ...(reservation?.paymentState === "paid" && {
      paidOrderId: reservation.id,
    }),
  });
