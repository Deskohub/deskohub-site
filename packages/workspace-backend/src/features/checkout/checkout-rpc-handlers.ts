import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import { payStateSubmissionSchema } from "@deskohub/workspace-domain/features/checkout/pay-state-submission";
import { preparePayStateAnalyticsSchema } from "@deskohub/workspace-domain/features/checkout/prepare-pay-state-analytics";
import type { ReservationHoldCleanupSchedule } from "@deskohub/workspace-domain/features/checkout/reservation-hold-cleanup-schedule";
import {
  earlierBookingReleaseOf,
  isSelectionTaken,
} from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import {
  Caller,
  CheckoutRpcs,
  PayStateRejected,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { EntryPackUnavailableError } from "../passes/backend/entry-pack-redemption";
import { prepareWorkspacePayState } from "../reservation/backend/reservation-booking.service";
import { PayState, signedPayStateSchema } from "./backend/checkout/pay-state";
import {
  applyDiscountCodeToPayState,
  clearDiscountCodeFromPayState,
} from "./backend/checkout/pay-state-discount-code";
import { PayableCheckout } from "./backend/checkout/payable-checkout.service";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { checkoutDiscountRuntime } from "./checkout-discount-runtime";
import { isCheckoutRefusal, orPayStateRejected } from "./checkout-refusal";
import {
  decideCheckoutRelease,
  decideDiscountRelease,
} from "./checkout-release-decision";
import {
  authorizeMockPaymentRpc,
  decideMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "./mock-payment-rpc";
import { processNexiWebhookRpc } from "./nexi-webhook-rpc";
import { paymentReturnDestinationRpc } from "./payment-return-destination-rpc";
import {
  enqueueCollectedHoldCleanup,
  preparePayStateRuntime,
} from "./prepare-pay-state-runtime";
import { preparePaymentRetryRpc } from "./prepare-payment-retry-rpc";
import { reopenPaymentPageRpc } from "./reopen-payment-page-rpc";
import {
  continueReservationPaymentRpc,
  submitReservationRpc,
} from "./reservation-payment-rpc";
import { refreshReservationStatusRpc } from "./reservation-status-rpc";

const payableCheckout = PayableCheckout.Default.pipe(
  Layer.provide(
    Layer.mergeAll(PaymentAttemptRepository.Default, ContainerDotypos)
  ),
  Layer.provideMerge(SealedStateKeys.Default)
);

const discountMutation = <A extends object, E, R>(
  effect: Effect.Effect<A, E, R>
) =>
  collectCacheInvalidation(
    effect.pipe(
      Effect.flatMap((result) =>
        Schema.decodeUnknownEffect(Schema.JsonObject)(
          Object.fromEntries(
            Object.entries(result).filter(([, value]) => value !== undefined)
          )
        )
      ),
      Effect.provide(
        Layer.unwrap(
          Effect.map(
            decideReleaseForCaller(decideDiscountRelease),
            checkoutDiscountRuntime
          )
        ).pipe(Layer.provideMerge(payableCheckout))
      ),
      orPayStateRejected
    )
  );

const customerAccountRejection = (
  reason: string,
  linkReason: string | undefined
): "deletion_pending" | "unavailable" =>
  reason === "link-required" && linkReason === "deletion-requested"
    ? "deletion_pending"
    : "unavailable";

/**
 * The checkout handlers. Queue messages a payment step collects are
 * published to Cloud Tasks once the step has finished, or during it for a
 * payment notification, so none return to the website.
 */
export const CheckoutRpcHandlers = CheckoutRpcs.toLayer(
  CheckoutRpcs.of({
    "Checkout.submitReservation": submitReservationRpc,
    "Checkout.continueReservationPayment": continueReservationPaymentRpc,
    "Checkout.preparePaymentRetry": preparePaymentRetryRpc,
    "Checkout.reopenPaymentPage": reopenPaymentPageRpc,
    "Checkout.refreshReservationStatus": refreshReservationStatusRpc,
    "Checkout.authorizeMockPayment": authorizeMockPaymentRpc,
    "Checkout.decideMockPayment": decideMockPaymentRpc,
    "Checkout.processMockPaymentWebhook": processMockPaymentWebhookRpc,
    "Checkout.processNexiWebhook": processNexiWebhookRpc,
    "Checkout.paymentReturnDestination": paymentReturnDestinationRpc,
    "Checkout.preparePayState": Effect.fnUntraced(function* (input) {
      const { locale } = yield* Caller;
      const submission = yield* Schema.decodeUnknownEffect(
        payStateSubmissionSchema
      )(input.submission, {
        onExcessProperty: "error",
      }).pipe(
        // The caller sent a submission that isn't one, which is no fault.
        answerFailure(
          () => new PayStateRejected(),
          () => true
        )
      );
      if (locale !== submission.locale) return yield* new PayStateRejected();
      const referralCookie = { value: input.referralCode };
      const schedules: ReservationHoldCleanupSchedule[] = [];
      const events: (typeof preparePayStateAnalyticsSchema.Type)[number][] = [];
      const release = yield* decideReleaseForCaller(decideCheckoutRelease);
      return yield* collectCacheInvalidation(
        (submission.entryPackId && !release.coworkPasses
          ? Effect.fail(new EntryPackUnavailableError({}))
          : prepareWorkspacePayState(submission)
        ).pipe(
          Effect.tapErrorTag("CustomerAccountAccessError", (error) =>
            isCustomerAccountRefusal(error)
              ? Effect.logWarning("Checkout account access failed", {
                  reason: error.reason,
                  linkReason: error.linkReason,
                  code: error.cause?.code,
                })
              : logUnavailableFailure("unavailable", error)
          ),
          Effect.catchTags({
            CheckoutAttemptBookedError: ({
              accountId,
              orderId,
              payment,
              noOtherPlace,
            }) =>
              Effect.succeed({
                status: "existing_booking" as const,
                accountId,
                orderId,
                payment,
                ...(noOtherPlace && { noOtherPlace }),
              }),
            EntryPackUnavailableError: (failure) =>
              Effect.succeed({
                status: "rejected" as const,
                reason: "entry_pack_unavailable" as const,
                ...earlierBookingReleaseOf(failure),
              }),
            UndeliverableContactEmailError: () =>
              Effect.succeed({
                status: "rejected" as const,
                reason: "undeliverable" as const,
              }),
            CustomerAccountAccessError: (failure) =>
              Effect.succeed({
                status: "rejected" as const,
                reason:
                  failure.reason === "unauthenticated"
                    ? ("unauthenticated" as const)
                    : customerAccountRejection(
                        failure.reason,
                        failure.linkReason
                      ),
                ...earlierBookingReleaseOf(failure),
              }),
          }),
          Effect.catch((cause) => {
            const release = earlierBookingReleaseOf(cause);
            return (
              isCheckoutRefusal(cause)
                ? Effect.logWarning("Reservation preparation was rejected", {
                    cause,
                  })
                : logUnavailableFailure("unavailable", cause)
            ).pipe(
              Effect.as({
                status: "rejected" as const,
                // A website from before this reason would call the selection
                // taken; it shows its usual message for a reason it can't read.
                reason:
                  release.earlierBookingReleased && !isSelectionTaken(cause)
                    ? ("not_booked" as const)
                    : ("unavailable" as const),
                ...release,
              })
            );
          }),
          Effect.flatMap((result) =>
            Schema.encodeEffect(preparePayStateAnalyticsSchema)(events).pipe(
              Effect.map((analytics) => ({
                ...result,
                ...(analytics.length > 0 && { analytics }),
                ...(input.referralCode !== undefined &&
                  referralCookie.value === undefined && {
                    forgetReferral: true,
                  }),
              }))
            )
          ),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
          Effect.provide(
            preparePayStateRuntime(
              input,
              release,
              referralCookie,
              events,
              schedules
            ).pipe(Layer.provideMerge(payableCheckout))
          ),
          Effect.tap(() => enqueueCollectedHoldCleanup(schedules)),
          orPayStateRejected
        )
      );
    }),
    "Checkout.openPayState": Effect.fnUntraced(function* ({
      payState,
      reservationKind,
    }) {
      const { locale } = yield* Caller;
      const state = yield* PayState.open(payState, {
        locale,
        reservationKind,
      }).pipe(Effect.provide(SealedStateKeys.Default), orPayStateRejected);
      return yield* Schema.encodeEffect(signedPayStateSchema)(state).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        Effect.orDie
      );
    }),
    "Checkout.reissuePayState": Effect.fnUntraced(
      function* ({ payState, reservationKind }) {
        const { locale } = yield* Caller;
        const checkout = yield* PayableCheckout;
        const { state } = yield* checkout.open({
          payStateToken: payState,
          page: { locale, reservationKind },
        });
        if (state.changedKeys === undefined)
          return yield* new PayStateRejected();
        const { payUrl } = yield* PayState.reissue(state, { kind: "reviewed" });
        return { payUrl };
      },
      (effect) =>
        collectCacheInvalidation(
          effect.pipe(Effect.provide(payableCheckout), orPayStateRejected)
        )
    ),
    "Checkout.applyDiscountCode": Effect.fnUntraced(function* ({
      payStateToken,
      submittedCode,
    }) {
      const { locale } = yield* Caller;
      return yield* discountMutation(
        applyDiscountCodeToPayState({ payStateToken, submittedCode, locale })
      );
    }),
    "Checkout.clearDiscountCode": Effect.fnUntraced(function* ({
      payStateToken,
    }) {
      const { locale } = yield* Caller;
      return yield* discountMutation(
        clearDiscountCodeFromPayState({ payStateToken, locale })
      );
    }),
  })
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));
