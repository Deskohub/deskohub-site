import { type DotyposCustomerId, DotyposService } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { isEndedUnpaidPaymentState } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  hasReservationIntervalEnded,
  type ReservationInterval,
} from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import {
  currentInstant,
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer, Match, Option } from "effect";
import { SealedStateKeys } from "../../../../shared/sealed-state-keys.service";
import { readStoredBookingContact } from "../../../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../../../account/backend/customer-account-link.repository";
import type { AccountingDocumentSnapshot } from "../../../accounting/accounting-document-snapshot-schema";
import { AccountingDocumentSnapshots } from "../../../accounting/accounting-document-snapshots";
import type { ReservationAuthorizationUnavailableError } from "../../../reservation/backend/reservation-authorization-error";
import type { WorkspaceReservationDetailsMalformedError } from "../../../reservation/backend/stored-reservation-details";
import {
  isRetryReacquirableCancellation,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";
import {
  getBookedPeopleQuery,
  ReservationInvitees,
} from "../../../reservation-invitees/backend/reservation-invitees.service";
import { PaymentRetryHoldService } from "../holds/payment-retry-hold.service";
import { AttemptPromotionCodesRepository } from "../repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import {
  type PaymentAttempt,
  PaymentAttemptRepository,
} from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  findOrderCoworkStay,
  type RecreatedReservation,
  rebuildAcceptedReservation,
} from "../reservation/order-dotypos-reservation";
import { getWorkspaceReservationInterval } from "../reservation/workspace-table-assignment.service";
import { CheckoutPricingService } from "./checkout-pricing.service";
import { getOrderPaymentMethods } from "./order-payment-methods";
import {
  type BuildSignedPayStateInput,
  buildSignedPayState,
  decodeSignedPayStatePricing,
  type FreshPayState,
  PayState,
  toFreshPayState,
} from "./pay-state";
import {
  getPayStateCheckoutView,
  type PayStateCheckoutView,
} from "./pay-state-checkout-view";
import { getSubmittedCodeMetadata } from "./pay-state-contract";
import {
  toPayStateHoldExpiresAt,
  withPayStateHoldExpiry,
} from "./pay-state-hold-deadline";
import { PaymentRetryProviderCheck } from "./payment-retry-provider-check";
import { PaymentRetryUnavailableError } from "./payment-retry-unavailable";

export { PaymentRetryUnavailableError } from "./payment-retry-unavailable";

/**
 * Why an order's payment can't be tried again in place; booking the same
 * selection again is the way on. The order is `paid`; its payment is still
 * open or under way (`payment_in_progress`); a `late_payment` of it is being
 * checked; another booking in its checkout `superseded` it; its reservation
 * was cancelled for another reason than its unpaid hold
 * (`reservation_cancelled`) or has ended (`reservation_ended`); its details
 * can't be rebuilt from the records that own them, it was payable by QR too,
 * whose one payment window admits no retry, its hold was given up after an
 * unfinished bank step, or its Entry pack can't cover it again
 * (`details_unavailable`);
 * or its records disagree in a way a person must look at (`needs_review`).
 */
type PaymentRetryRefusalReason =
  | "paid"
  | "payment_in_progress"
  | "late_payment"
  | "superseded"
  | "reservation_cancelled"
  | "reservation_ended"
  | "details_unavailable"
  | "needs_review";

/**
 * Who the retried order is for and the invoice it needs, kept as booked:
 * `self` when its customer is the author account's own linked profile.
 */
export interface PaymentRetryDetails {
  readonly bookingFor: "self" | "someone-else";
  readonly contact: { readonly name: string; readonly email: string };
  readonly billing: NonNullable<AccountingDocumentSnapshot["billing"]>;
  /** The order takes only a card entered on the card page. */
  readonly savedCardsUnavailable?: true;
}

export type PaymentRetryPreparation =
  /**
   * A Pay state for the same order, bound to it rather than to a checkout
   * session, priced now, and the checkout built from exactly that state. A
   * view with `changedKeys` asks the customer to accept the changed price
   * first; otherwise the terms are confirmed again.
   */
  | {
      readonly state: "ready";
      readonly payState: FreshPayState;
      readonly checkout: PayStateCheckoutView;
      readonly details: PaymentRetryDetails;
    }
  /** The order doesn't exist or the visitor may not see it. */
  | { readonly state: "not_found" }
  | {
      readonly state: "not_retryable";
      readonly reason: PaymentRetryRefusalReason;
    }
  /** The reserved spot was taken after the order's hold was released. */
  | { readonly state: "spot_unavailable" }
  /** The provider shows the earlier payment may still settle. */
  | { readonly state: "payment_settling" };

type PaymentRetryInput = {
  readonly orderId: WorkspaceReservationId;
  /** The locale the retry's Pay page or app checkout continues in. */
  readonly locale: Locale;
  readonly accessCookie?: string;
};

type PaymentRetryError =
  | EffectDrizzleQueryError
  | WorkspaceReservationDetailsMalformedError
  | ReservationAuthorizationUnavailableError
  | PaymentRetryUnavailableError;

export interface ICheckoutPaymentRetryService {
  /**
   * Prepares paying the same order again after its payment failed, was
   * cancelled or expired. It asks the provider that the ended payment moved
   * no money, keeps the order's hold or books the same reservation again,
   * rebuilds the order from the records that own its facts, and issues an
   * order-bound Pay state priced now. It never starts a payment: submitting
   * the state does, through the ordinary checkout, after the terms are
   * confirmed again. Preparing again returns another state on the same hold.
   */
  readonly prepare: (
    input: PaymentRetryInput
  ) => Effect.Effect<PaymentRetryPreparation, PaymentRetryError>;
}

type PaymentRetryStart =
  | { readonly state: "ready"; readonly payUrl: string }
  | { readonly state: "spot_unavailable" | "payment_settling" }
  | {
      readonly state: "refused";
      readonly reason?: PaymentRetryRefusalReason;
    };

/**
 * What the status page does next: open the Pay page of the same order, say
 * its spot was taken, say a payment may still settle, or say why the order
 * can't be paid again and offer booking the selection again. An order that
 * isn't found is refused without a reason.
 */
export const toPaymentRetryStart = (
  preparation: PaymentRetryPreparation
): PaymentRetryStart =>
  Match.value(preparation).pipe(
    Match.discriminatorsExhaustive("state")({
      ready: ({ payState }) => ({
        state: "ready" as const,
        payUrl: payState.freshPayUrl,
      }),
      spot_unavailable: () => ({ state: "spot_unavailable" as const }),
      payment_settling: () => ({ state: "payment_settling" as const }),
      not_retryable: ({ reason }) => ({ state: "refused" as const, reason }),
      not_found: () => ({ state: "refused" as const }),
    })
  );

const notFound: PaymentRetryPreparation = { state: "not_found" };
const refused = (
  reason: PaymentRetryRefusalReason
): PaymentRetryPreparation => ({
  state: "not_retryable",
  reason,
});

const unavailable = (message: string) => (cause: unknown) =>
  new PaymentRetryUnavailableError({ message, cause });

const sameEmail = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

export type AuthorizePaymentRetry = (
  input: PaymentRetryInput
) => Effect.Effect<boolean, ReservationAuthorizationUnavailableError>;

export const makeCheckoutPaymentRetry = <R>(
  authorize: Effect.Effect<AuthorizePaymentRetry, never, R>
) =>
  Layer.effect(
    CheckoutPaymentRetryService,
    Effect.gen(function* () {
      const authorizePaymentRetry = yield* authorize;
      const reservations = yield* WorkspaceReservationRepository;
      const invitees = yield* ReservationInvitees;
      const paymentAttempts = yield* PaymentAttemptRepository;
      const latePaymentRecoveries = yield* LatePaymentRecoveryRepository;
      const qrPayments = yield* QrPaymentRepository;
      const snapshots = yield* AccountingDocumentSnapshots;
      const promotionCodes = yield* AttemptPromotionCodesRepository;
      const accountLinks = yield* CustomerAccountLinkRepository;
      const dotypos = yield* DotyposService;
      const providerCheck = yield* PaymentRetryProviderCheck;
      const holds = yield* PaymentRetryHoldService;
      const pricing = yield* CheckoutPricingService;
      const provideSealedStateKeys = Effect.provideService(
        SealedStateKeys,
        yield* SealedStateKeys
      );

      /**
       * The order's contact as the records that own it hold it now: for an order
       * booked as the author's own account (`self`), the account's login email
       * with its linked Dotypos profile; for anyone else, the order's Dotypos
       * customer. It must name the email the order's documents go to, or
       * nothing is rebuilt.
       */
      const rebuildContact = Effect.fnUntraced(function* (input: {
        readonly order: WorkspaceReservation;
        readonly snapshot: AccountingDocumentSnapshot;
      }) {
        const { order, snapshot } = input;
        const deliveryEmail = snapshot.delivery?.email;
        if (!deliveryEmail) return undefined;
        const customer = yield* dotypos
          .getCustomer(order.dotyposCustomerId)
          .pipe(
            Effect.mapError(unavailable("The customer could not be read."))
          );
        if (Option.isNone(customer)) return undefined;
        const stored = readStoredBookingContact(customer.value);
        if (!stored?.phone) return undefined;

        const linkedCustomer = yield* accountLinks
          .find(order.authorAccountId)
          .pipe(Effect.mapError(unavailable("The account could not be read.")));
        let email = customer.value.email ?? undefined;
        const self = linkedCustomer === order.dotyposCustomerId;
        if (self) {
          const account = yield* accountLinks
            .findActivityState(order.authorAccountId)
            .pipe(
              Effect.mapError(unavailable("The account could not be read."))
            );
          if (account.kind !== "active" || account.deletionRequestedAt) {
            return undefined;
          }
          email = account.email;
        }
        if (!email || !sameEmail(email, deliveryEmail)) return undefined;
        return {
          bookingFor: self ? "self" : "someone-else",
          contact: {
            name: stored.name,
            email: deliveryEmail,
            phone: stored.phone,
          },
        } as const;
      });

      /** Affirms the failed attempt's price with the discounts it had applied. */
      const issuePayState = Effect.fnUntraced(function* (input: {
        readonly fresh: BuildSignedPayStateInput;
        readonly dotyposCustomerId: DotyposCustomerId;
      }) {
        const { fresh } = input;
        const candidate = yield* buildSignedPayState(fresh);
        const pricingInput = {
          ...candidate,
          bookedAt: PayState.bookedAt(candidate),
          dotyposCustomerId: input.dotyposCustomerId,
          locale: fresh.locale,
        };
        const verdict = yield* pricing.affirmForPayment(pricingInput);
        return verdict.status === "affirmed"
          ? yield* PayState.issue(fresh)
          : yield* PayState.reissue(candidate, { kind: "repriced", verdict });
      });

      /**
       * Why the order can't be paid again, read from its records as they are
       * now; undefined while it still can be. A released hold is no reason: the
       * retry books it again unless another booking of its checkout took over.
       */
      const findOrderRefusal = Effect.fnUntraced(function* (
        order: WorkspaceReservation
      ): Effect.fn.Return<
        PaymentRetryRefusalReason | undefined,
        PaymentRetryError
      > {
        if (order.paymentState === "paid") return "paid";
        const latePaymentRecovery =
          yield* latePaymentRecoveries.findLatestByWorkspaceReservationId(
            order.id
          );
        if (latePaymentRecovery) return "late_payment";
        if (!isEndedUnpaidPaymentState(order.paymentState)) {
          return "payment_in_progress";
        }
        const current = yield* reservations.findCurrentByCheckoutSessionKey(
          order.checkoutSessionKey
        );
        if (current && current.id !== order.id) return "superseded";
        const cancelled =
          order.reservationState === "cancelled" ||
          order.reservationState === "cancelling";
        if (
          !cancelled ||
          isRetryReacquirableCancellation(order.cancellationCause)
        ) {
          return undefined;
        }
        return order.cancellationCause === "checkout_superseded"
          ? "superseded"
          : "reservation_cancelled";
      });

      /**
       * What to tell the customer when the hold service refused the order: it
       * may have changed since it was first read (paid in another tab, a late
       * payment, a cancellation), so its records are read again.
       */
      const explainHoldRefusal = Effect.fnUntraced(function* (input: {
        readonly orderId: WorkspaceReservationId;
        readonly retriedAttemptId: PaymentAttempt["id"];
        readonly interval: Pick<ReservationInterval, "endsAt">;
      }): Effect.fn.Return<PaymentRetryPreparation, PaymentRetryError> {
        const order = yield* reservations.findById(input.orderId);
        if (!order) return notFound;
        const refusal = yield* findOrderRefusal(order);
        if (refusal) return refused(refusal);
        if (
          hasReservationIntervalEnded(input.interval, yield* currentInstant)
        ) {
          return refused("reservation_ended");
        }
        const newest = yield* paymentAttempts.findNewestForReservation(
          order.id
        );
        if (
          newest?.id !== input.retriedAttemptId ||
          order.reservationState === "cancelling"
        ) {
          return yield* new PaymentRetryUnavailableError({
            message: "The order changed while its retry was prepared.",
          });
        }
        return refused("needs_review");
      });

      /**
       * Everything a retry reads before it touches the hold: the attempt it
       * retries, and the order rebuilt from the records that own its facts.
       */
      const findRetry = Effect.fnUntraced(function* (input: {
        readonly order: WorkspaceReservation;
        readonly attempt: PaymentAttempt;
      }): Effect.fn.Return<
        | PaymentRetryPreparation
        | {
            readonly recreated: RecreatedReservation;
            readonly snapshot: AccountingDocumentSnapshot;
            readonly interval: ReservationInterval;
          },
        PaymentRetryError
      > {
        const { order, attempt } = input;
        // The Pay page refuses it, so its hold is never booked again.
        if (yield* qrPayments.findPaymentWindow(order.id)) {
          return refused("details_unavailable");
        }
        // Money that still arrives on it is only refunded, and the provider
        // may show it open for good, so it is never asked.
        if (attempt.unpaidOutcome === "bank_step_unfinished") {
          return refused("details_unavailable");
        }
        const snapshot = yield* snapshots
          .find(attempt.id)
          .pipe(
            Effect.mapError(
              unavailable("The order's records could not be read.")
            )
          );
        if (!snapshot) return refused("details_unavailable");
        // Workspace stores no stay: an overnight Reserved Desk is booked again
        // from the bounds of the order's Dotypos reservation.
        const coworkStay = order.dotyposReservationId
          ? yield* findOrderCoworkStay({
              order,
              dotyposReservationId: order.dotyposReservationId,
            }).pipe(
              Effect.provideService(DotyposService, dotypos),
              Effect.mapError(
                unavailable(
                  "The order's Dotypos reservation could not be read."
                )
              )
            )
          : undefined;
        const recreated = rebuildAcceptedReservation(
          order,
          snapshot,
          coworkStay
        );
        if (!recreated) return refused("details_unavailable");
        const interval = yield* getWorkspaceReservationInterval(
          recreated.reservation
        ).pipe(Effect.option);
        if (Option.isNone(interval)) return refused("details_unavailable");
        if (
          hasReservationIntervalEnded(interval.value, yield* currentInstant)
        ) {
          return refused("reservation_ended");
        }
        return { recreated, snapshot, interval: interval.value };
      });

      const prepare = Effect.fn("CheckoutPaymentRetryService.prepare")(
        function* (input: PaymentRetryInput) {
          // A failed read fails rather than denies, so the visitor can retry.
          const authorized = yield* authorizePaymentRetry(input);
          if (!authorized) return notFound;

          const order = yield* reservations.findById(input.orderId);
          if (!order) return notFound;
          const orderRefusal = yield* findOrderRefusal(order);
          if (orderRefusal) return refused(orderRefusal);

          // The retry pays the order again after its newest attempt, the active
          // one or, once a retry was prepared, the one that retry cleared.
          const attempt = yield* paymentAttempts.findNewestForReservation(
            order.id
          );
          if (
            !attempt ||
            !isEndedUnpaidPaymentState(attempt.state) ||
            (order.activePaymentAttemptId !== null &&
              order.activePaymentAttemptId !== attempt.id)
          ) {
            return refused("needs_review");
          }

          const retry = yield* findRetry({ order, attempt });
          if ("state" in retry) return retry;

          const people = yield* invitees
            .findBookedPeople(getBookedPeopleQuery(order))
            .pipe(
              Effect.mapError(unavailable("Who is coming could not be read."))
            );
          if (order.officeContactAttends !== null && Option.isNone(people)) {
            return refused("details_unavailable");
          }

          const provider = yield* providerCheck.check({
            attempt,
            reservation: order,
          });
          if (provider === "may_settle") {
            return { state: "payment_settling" } as const;
          }
          if (provider === "no_provider_order") return refused("needs_review");

          const booked = yield* rebuildContact({
            order,
            snapshot: retry.snapshot,
          });
          const billing = retry.snapshot.billing;
          if (!booked || !billing) return refused("details_unavailable");
          const { contact } = booked;
          const codes = yield* promotionCodes.find(attempt.id);

          const hold = yield* holds
            .secure({
              orderId: order.id,
              retriedAttemptId: attempt.id,
              recreated: retry.recreated,
            })
            .pipe(
              Effect.mapError(
                unavailable("The order's hold could not be secured.")
              )
            );
          if (hold.kind === "spot_unavailable") {
            return { state: "spot_unavailable" } as const;
          }
          if (hold.kind === "refused") {
            if (hold.reason === "release_in_progress") {
              return yield* new PaymentRetryUnavailableError({
                message: "The order's hold is being released right now.",
              });
            }
            if (hold.reason === "entry_pack_unavailable") {
              return refused("details_unavailable");
            }
            return yield* explainHoldRefusal({
              orderId: order.id,
              retriedAttemptId: attempt.id,
              interval: retry.interval,
            });
          }
          const holdExpiresAt = hold.reservation.reservationHoldExpiresAt;
          if (!holdExpiresAt) return refused("needs_review");

          // A rebuilt order or quote that no longer decodes as a family's Pay
          // state pricing is refused, as one that doesn't build a Pay state is.
          const pricing = yield* decodeSignedPayStatePricing({
            reservation: {
              ...retry.recreated.reservation,
              ...contact,
              billing,
            },
            quote: retry.snapshot.quote,
          }).pipe(Effect.option);
          if (Option.isNone(pricing)) return refused("details_unavailable");

          const now = yield* currentInstant;
          const fresh: BuildSignedPayStateInput = {
            locale: input.locale,
            orderId: order.id,
            bookedAt: instantStringSchema.make(temporalInstantToIsoString(now)),
            holdExpiresAt: toPayStateHoldExpiresAt(holdExpiresAt),
            binding: "order",
            retriedAttemptId: attempt.id,
            ...pricing.value,
            ...getSubmittedCodeMetadata({
              submittedCode: codes.enteredCode?.code,
              submittedCodeDiscountId: codes.enteredCode?.discountId,
            }),
            ...(codes.referralCode !== undefined && {
              referralCode: codes.referralCode,
            }),
          };
          const issued = yield* issuePayState({
            fresh,
            dotyposCustomerId: order.dotyposCustomerId,
          }).pipe(
            provideSealedStateKeys,
            Effect.catchTags({
              // The rebuilt order doesn't decode as a Pay state, such as a
              // stored phone today's rules refuse.
              PayStateTokenError: (cause) =>
                cause.code === "invalid-token"
                  ? Effect.succeed(undefined)
                  : Effect.fail(
                      unavailable("The Pay state could not be sealed.")(cause)
                    ),
              PayStateIssueError: unavailable(
                "The Pay state could not be sealed."
              ),
            }),
            Effect.mapError((cause) =>
              cause instanceof PaymentRetryUnavailableError
                ? cause
                : unavailable("The order could not be priced.")(cause)
            )
          );
          if (!issued) return refused("details_unavailable");
          const signed = yield* PayState.open(issued.payStateToken).pipe(
            provideSealedStateKeys,
            Effect.mapError(unavailable("The Pay state could not be opened."))
          );
          return {
            state: "ready",
            payState: toFreshPayState(issued),
            checkout: {
              ...getPayStateCheckoutView(
                withPayStateHoldExpiry(signed, {
                  reservationHoldExpiresAt: holdExpiresAt,
                }),
                yield* currentInstant
              ),
              ...Option.match(people, {
                onNone: () => ({}),
                onSome: (booked) => ({
                  people: {
                    contactAttends: booked.contactAttends,
                    invitees: booked.invitees.map(({ email }) => email),
                  },
                }),
              }),
            },
            details: {
              bookingFor: booked.bookingFor,
              contact: { name: contact.name, email: contact.email },
              billing,
              ...(!getOrderPaymentMethods({
                reservation: order,
                state: signed,
                total: signed.acceptedTotal,
              }).savedCard && { savedCardsUnavailable: true }),
            },
          } satisfies PaymentRetryPreparation;
        },
        (effect, input) =>
          effect.pipe(
            Effect.tap((result) =>
              Effect.logInfo("Payment retry prepared", {
                state: result.state,
                ...(result.state === "not_retryable" && {
                  reason: result.reason,
                }),
              })
            ),
            Effect.annotateLogs({ orderId: input.orderId })
          )
      );

      return CheckoutPaymentRetryService.of({ prepare });
    })
  );

export class CheckoutPaymentRetryService extends Context.Service<
  CheckoutPaymentRetryService,
  ICheckoutPaymentRetryService
>()("@deskohub-workspace/checkout/CheckoutPaymentRetryService") {}
