import type { CheckoutAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  ReservationAvailabilityResult,
  ReservationPrePaymentOutcome,
} from "@deskohub/workspace-domain/features/reservation/reservation-analytics";
import { Context, type Effect } from "effect";
import type { WorkspaceReservationRow } from "../../../../db/schema";
import type { ProviderPaymentFailureCode } from "../payment/payment-provider";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";

type CheckoutEventTimestamp = WorkspaceReservationRow["createdAt"];

type LifecycleReservation = Pick<WorkspaceReservationRow, "id">;

type PaymentLifecycleAttempt = Pick<
  PaymentAttempt,
  "amount" | "id" | "provider" | "workspaceReservationId"
>;

interface ReservationEventInput {
  readonly reservation: LifecycleReservation;
  readonly timestamp: CheckoutEventTimestamp;
}

interface PaymentEventInput {
  readonly attempt: PaymentLifecycleAttempt;
  readonly timestamp: CheckoutEventTimestamp;
}

/**
 * The checkout's analytics. Reservation and payment lifecycle events go out
 * regardless of consent: under the author's account person while the
 * author's current analytics consent decision is a grant, otherwise under
 * the reservation's ID with no person. The inputs take only the reservation
 * ID and the payment attempt fields they send. Request events go out only for
 * the request's consented visitor. Every operation is best effort and never
 * fails.
 */
export interface ICheckoutAnalytics {
  readonly reservationStarted: (
    input: ReservationEventInput
  ) => Effect.Effect<void>;
  readonly reservationAbandoned: (
    input: ReservationEventInput
  ) => Effect.Effect<void>;
  readonly reservationCompleted: (
    input: ReservationEventInput
  ) => Effect.Effect<void>;
  readonly reservationFulfilled: (
    input: ReservationEventInput
  ) => Effect.Effect<void>;
  readonly paymentStarted: (input: PaymentEventInput) => Effect.Effect<void>;
  readonly paymentCompleted: (input: PaymentEventInput) => Effect.Effect<void>;
  readonly paymentAbandoned: (input: PaymentEventInput) => Effect.Effect<void>;
  readonly paymentFailed: (
    input: PaymentEventInput & {
      readonly failureReason: ProviderPaymentFailureCode;
    }
  ) => Effect.Effect<void>;
  readonly availabilityResult: (input: {
    readonly checkoutAttemptId: CheckoutAttemptId;
    readonly result: ReservationAvailabilityResult;
    readonly timestamp: CheckoutEventTimestamp;
  }) => Effect.Effect<void>;
  readonly prePaymentOutcome: (input: {
    readonly checkoutAttemptId: CheckoutAttemptId;
    readonly outcome: ReservationPrePaymentOutcome;
    readonly timestamp: CheckoutEventTimestamp;
  }) => Effect.Effect<void>;
}

export class CheckoutAnalytics extends Context.Service<
  CheckoutAnalytics,
  ICheckoutAnalytics
>()("@deskohub-workspace/checkout/CheckoutAnalytics") {}
